import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  CheckCircle2,
  ChevronUp,
  Cpu,
  Loader2,
  RotateCcw,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  GeneratedWorkflowResult,
  WorkflowFormat,
} from "../../types";
import { generateWorkflowWithAi } from "../../api";
import { cn } from "../../lib/utils";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";

export interface WorkflowAiBuilderBarProps {
  open: boolean;
  onCollapse: () => void;
  projectId?: string | null;
  currentYaml: string;
  workflowFormat: WorkflowFormat;
  /** True when refining an existing or modified workflow draft rather than creating from scratch. */
  isRefineMode: boolean;
  agentConnections?: AgentConnection[];
  defaultAgentConnectionId?: string | null;
  /** Incrementing token that requests focus on the prompt textarea when opened. */
  focusToken?: number;
  /** Applies AI output to the editor without auto-saving and snapshots pre-generation YAML. */
  onApplyGenerated: (result: GeneratedWorkflowResult) => void;
  /** Whether a pre-generation snapshot exists for 1-click Undo / Revert. */
  canUndo: boolean;
  /** Restores the exact pre-generation YAML and editor state. */
  onUndo: () => void;
  /** Latest applied AI generation result metadata (summary, stackSignals, repairAttempts, valid). */
  lastResult: GeneratedWorkflowResult | null;
  onDismissLastResult: () => void;
  /** Optional status notice shown right after Undo / Revert. */
  revertedNotice?: string | null;
  onDismissRevertedNotice?: () => void;
}

const EMPTY_AGENTS: AgentConnection[] = [];

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim()) return err.trim();
  return "Unknown error";
}

export function WorkflowAiBuilderBar({
  open,
  onCollapse,
  projectId = null,
  currentYaml,
  workflowFormat,
  isRefineMode,
  agentConnections = EMPTY_AGENTS,
  defaultAgentConnectionId = null,
  focusToken = 0,
  onApplyGenerated,
  canUndo,
  onUndo,
  lastResult,
  onDismissLastResult,
  revertedNotice = null,
  onDismissRevertedNotice,
}: WorkflowAiBuilderBarProps) {
  const { t } = useTranslation("workflows");

  const [prompt, setPrompt] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => {
    if (
      defaultAgentConnectionId &&
      agentConnections.some((a) => a.id === defaultAgentConnectionId)
    ) {
      return defaultAgentConnectionId;
    }
    return "";
  });
  const [isGenerating, setIsGenerating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const requestSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  // Sync default agent selection if the available connections change and current selection is invalid.
  useEffect(() => {
    if (
      selectedAgentId &&
      agentConnections.some((a) => a.id === selectedAgentId)
    ) {
      return;
    }
    if (
      defaultAgentConnectionId &&
      agentConnections.some((a) => a.id === defaultAgentConnectionId)
    ) {
      setSelectedAgentId(defaultAgentConnectionId);
      return;
    }
    setSelectedAgentId("");
  }, [agentConnections, defaultAgentConnectionId, selectedAgentId]);

  // Focus prompt textarea whenever explicitly requested and panel is open.
  useEffect(() => {
    if (!open || focusToken <= 0) return;
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, focusToken]);

  const agentChoices = useMemo<SelectChoice[]>(
    () =>
      agentConnections.map((agent) => ({
        value: agent.id,
        name: agent.name,
        description: agent.transport || undefined,
      })),
    [agentConnections],
  );

  const starterChips = useMemo(
    () => [
      {
        key: "ci-gate",
        label: t("editor.aiBuilder.starters.ciGateLabel"),
        prompt: t("editor.aiBuilder.starters.ciGatePrompt"),
      },
      {
        key: "parallel-pr",
        label: t("editor.aiBuilder.starters.parallelPrLabel"),
        prompt: t("editor.aiBuilder.starters.parallelPrPrompt"),
      },
      {
        key: "bugfix-verify",
        label: t("editor.aiBuilder.starters.bugfixVerifyLabel"),
        prompt: t("editor.aiBuilder.starters.bugfixVerifyPrompt"),
      },
    ],
    [t],
  );

  const handleCancelGeneration = useCallback(() => {
    requestSeqRef.current += 1;
    setIsGenerating(false);
  }, []);

  const handleGenerate = useCallback(async () => {
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt) {
      setErrorMessage(t("editor.aiBuilder.emptyPromptError"));
      textareaRef.current?.focus();
      return;
    }
    if (isGenerating) return;

    const seq = ++requestSeqRef.current;
    setIsGenerating(true);
    setErrorMessage(null);
    onDismissRevertedNotice?.();

    const effectiveAgentId =
      selectedAgentId.trim() || defaultAgentConnectionId?.trim() || null;

    try {
      const result = await generateWorkflowWithAi({
        projectId: projectId ?? null,
        prompt: trimmedPrompt,
        currentYaml: isRefineMode && currentYaml.trim() ? currentYaml : null,
        format: workflowFormat,
        agentConnectionId: effectiveAgentId,
      });

      if (!mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      onApplyGenerated(result);
    } catch (err) {
      if (!mountedRef.current || seq !== requestSeqRef.current) {
        return;
      }
      setErrorMessage(
        t("editor.aiBuilder.errorPrefix", {
          error: formatErrorMessage(err),
        }),
      );
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setIsGenerating(false);
      }
    }
  }, [
    currentYaml,
    defaultAgentConnectionId,
    isGenerating,
    isRefineMode,
    onApplyGenerated,
    onDismissRevertedNotice,
    projectId,
    prompt,
    selectedAgentId,
    t,
    workflowFormat,
  ]);

  const handleCollapse = useCallback(() => {
    if (isGenerating) {
      requestSeqRef.current += 1;
      setIsGenerating(false);
    }
    onCollapse();
  }, [isGenerating, onCollapse]);

  const showResultBanner = Boolean(lastResult);
  const showRevertedBanner = Boolean(revertedNotice && !lastResult);

  if (!open && !showResultBanner && !showRevertedBanner) {
    return null;
  }

  const summaryBanner = showResultBanner && lastResult && (
    <div
      role="status"
      data-testid="workflow-ai-result-banner"
      className={cn(
        "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs min-w-0",
        lastResult.valid
          ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-900 dark:border-emerald-400/35 dark:bg-emerald-500/12 dark:text-emerald-200"
          : "border-amber-500/40 bg-amber-500/10 text-amber-950 dark:border-amber-400/40 dark:bg-amber-500/14 dark:text-amber-200",
      )}
    >
      <div className="flex flex-col gap-1 min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {lastResult.valid ? (
            <CheckCircle2
              className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-300"
              aria-hidden="true"
            />
          ) : (
            <AlertCircle
              className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-300"
              aria-hidden="true"
            />
          )}
          <span
            data-testid="workflow-ai-result-summary"
            className="font-medium break-words min-w-0"
          >
            {lastResult.summary?.trim() ||
              (lastResult.valid
                ? t("editor.aiBuilder.summaryTitle")
                : t("editor.aiBuilder.summaryWithWarnings"))}
          </span>
          <span className="inline-flex items-center h-5 px-1.5 rounded-full border border-current/25 bg-background/50 text-[10px] font-semibold whitespace-nowrap">
            {t("editor.aiBuilder.notSavedBadge")}
          </span>
          {lastResult.repairAttempts > 0 && (
            <span
              data-testid="workflow-ai-repair-badge"
              className="inline-flex items-center gap-1 h-5 px-1.5 rounded-full border border-violet-500/35 bg-violet-500/12 text-violet-800 dark:border-violet-400/35 dark:text-violet-200 text-[10px] font-semibold whitespace-nowrap"
            >
              <Wrench className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span>
                {t("editor.aiBuilder.repairedBadge", {
                  count: lastResult.repairAttempts,
                })}
              </span>
            </span>
          )}
        </div>

        {Array.isArray(lastResult.stackSignals) &&
          lastResult.stackSignals.length > 0 && (
            <div
              data-testid="workflow-ai-stack-signals"
              className="flex flex-wrap items-center gap-1 min-w-0"
            >
              <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold opacity-85">
                <Cpu className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t("editor.aiBuilder.detectedStackLabel")}</span>
              </span>
              {lastResult.stackSignals.map((signal) => (
                <span
                  key={signal}
                  className="inline-flex items-center h-5 px-2 rounded-full border border-border/80 bg-background/80 dark:border-[#2a3f62] dark:bg-[#0f1a30] text-[10.5px] font-mono font-medium text-foreground max-w-full truncate"
                >
                  {signal}
                </span>
              ))}
            </div>
          )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {canUndo && (
          <button
            type="button"
            data-testid="workflow-ai-undo-btn"
            aria-label={t("editor.aiBuilder.undoRevertAria")}
            onClick={onUndo}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-current/30 bg-background/85 hover:bg-background text-[11px] font-semibold text-foreground transition-colors cursor-pointer whitespace-nowrap"
          >
            <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t("editor.aiBuilder.undoRevert")}</span>
          </button>
        )}
        <button
          type="button"
          data-testid="workflow-ai-dismiss-result-btn"
          aria-label={t("editor.aiBuilder.dismissResultAria")}
          onClick={onDismissLastResult}
          className="inline-flex items-center justify-center h-7 w-7 rounded-md opacity-75 hover:opacity-100 hover:bg-background/50 transition-colors cursor-pointer shrink-0"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );

  const revertedBanner = showRevertedBanner && (
    <div
      role="status"
      data-testid="workflow-ai-reverted-banner"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border dark:border-[#243858] bg-muted/60 dark:bg-[#101c34] px-2.5 py-1.5 text-xs text-foreground min-w-0"
    >
      <span className="inline-flex items-center gap-1.5 min-w-0 break-words">
        <RotateCcw
          className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <span>{revertedNotice}</span>
      </span>
      {onDismissRevertedNotice && (
        <button
          type="button"
          aria-label={t("editor.aiBuilder.dismissResultAria")}
          onClick={onDismissRevertedNotice}
          className="inline-flex items-center justify-center h-6 w-6 rounded text-muted-foreground hover:text-foreground cursor-pointer shrink-0"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );

  // When collapsed, keep only the post-generation Undo/summary or reverted strip visible.
  if (!open) {
    return (
      <div
        data-testid="workflow-ai-builder-collapsed-banner"
        className="px-3 sm:px-4 py-2 border-b border-border dark:border-[#1e2e4a] bg-muted/30 dark:bg-[#0b1324] shrink-0 min-w-0"
      >
        {summaryBanner}
        {revertedBanner}
      </div>
    );
  }

  return (
    <section
      data-testid="workflow-ai-builder-bar"
      aria-label={t("editor.aiBuilder.title")}
      className="px-3 sm:px-4 py-3 border-b border-violet-500/30 dark:border-violet-400/25 bg-violet-500/[0.06] dark:bg-[#0e1630] shrink-0 space-y-2.5 min-w-0 max-w-full"
    >
      {/* Header Row: Title, Mode Badge, Agent Select, Collapse */}
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <div className="inline-flex items-center gap-1.5 min-w-0">
            <Sparkles
              className="h-3.5 w-3.5 text-violet-600 dark:text-violet-300 shrink-0"
              aria-hidden="true"
            />
            <span className="text-xs font-bold text-foreground">
              {t("editor.aiBuilder.title")}
            </span>
          </div>

          <span
            data-testid="workflow-ai-mode-badge"
            className={cn(
              "inline-flex items-center h-5 px-2 rounded-full border text-[10.5px] font-semibold whitespace-nowrap",
              isRefineMode
                ? "border-cyan-500/40 bg-cyan-500/12 text-cyan-800 dark:border-cyan-400/40 dark:bg-cyan-500/15 dark:text-cyan-200"
                : "border-violet-500/40 bg-violet-500/12 text-violet-800 dark:border-violet-400/40 dark:bg-violet-500/16 dark:text-violet-200",
            )}
          >
            {isRefineMode
              ? t("editor.aiBuilder.modeRefine")
              : t("editor.aiBuilder.modeGenerate")}
          </span>

          <span className="text-[11px] text-muted-foreground hidden md:inline">
            {t("editor.aiBuilder.subtitle")}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
          {agentChoices.length > 0 && (
            <div className="w-[156px] sm:w-[172px] max-w-full min-w-0">
              <SearchableConfigSelect
                dataTestId="workflow-ai-agent-select"
                ariaLabel={t("editor.aiBuilder.agentAria")}
                optionName={t("editor.aiBuilder.agentOptionName")}
                choices={agentChoices}
                emptyOptionLabel={t("editor.aiBuilder.agentDefault")}
                value={selectedAgentId}
                onChange={setSelectedAgentId}
                variant="compact"
                disabled={isGenerating}
                triggerClassName="h-7 rounded-md border-border dark:border-[#2a3f62] bg-background dark:bg-[#111c33] text-[11px] font-medium"
              />
            </div>
          )}

          <button
            type="button"
            data-testid="workflow-ai-collapse-btn"
            aria-label={t("editor.aiBuilder.collapseAria")}
            title={t("editor.aiBuilder.collapseAria")}
            onClick={handleCollapse}
            className="inline-flex items-center justify-center h-7 w-7 rounded-md border border-border dark:border-[#243858] bg-background/80 dark:bg-[#111c33] hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer shrink-0"
          >
            <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Prompt Input & Action Buttons */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-end gap-2 min-w-0">
        <div className="flex-1 min-w-0">
          <textarea
            ref={textareaRef}
            rows={2}
            data-testid="workflow-ai-prompt-textarea"
            aria-label={t("editor.aiBuilder.promptAria")}
            placeholder={
              isRefineMode
                ? t("editor.aiBuilder.placeholderRefine")
                : t("editor.aiBuilder.placeholderGenerate")
            }
            value={prompt}
            disabled={isGenerating}
            onChange={(e) => {
              setPrompt(e.target.value);
              if (errorMessage) setErrorMessage(null);
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void handleGenerate();
                return;
              }
              if (e.key === "Escape") {
                if (
                  document.querySelector(
                    '[data-searchable-select-popover="true"]',
                  )
                ) {
                  return;
                }
                e.preventDefault();
                e.stopPropagation();
                handleCollapse();
              }
            }}
            className="w-full min-w-0 rounded-lg border border-input dark:border-[#2b4268] bg-background dark:bg-[#09101f] px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground/75 focus:outline-none focus:ring-2 focus:ring-violet-500/45 resize-y min-h-[56px] max-h-[140px] disabled:opacity-60"
          />
        </div>

        <div className="flex items-center justify-end gap-1.5 shrink-0">
          {isGenerating && (
            <button
              type="button"
              data-testid="workflow-ai-cancel-btn"
              onClick={handleCancelGeneration}
              className="inline-flex items-center justify-center h-9 px-3 rounded-lg border border-border dark:border-[#2a3f62] bg-background dark:bg-[#111c33] hover:bg-accent text-xs font-semibold text-foreground transition-colors cursor-pointer whitespace-nowrap"
            >
              {t("editor.aiBuilder.cancelAction")}
            </button>
          )}
          <button
            type="button"
            data-testid="workflow-ai-submit-btn"
            disabled={isGenerating || !prompt.trim()}
            onClick={() => void handleGenerate()}
            className="inline-flex items-center justify-center gap-1.5 h-9 px-3.5 rounded-lg bg-violet-600 hover:bg-violet-500 dark:bg-violet-500 dark:hover:bg-violet-400 text-white dark:text-slate-950 text-xs font-semibold shadow-sm transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
          >
            {isGenerating ? (
              <>
                <Loader2
                  className="h-3.5 w-3.5 animate-spin shrink-0"
                  aria-hidden="true"
                />
                <span>{t("editor.aiBuilder.generating")}</span>
              </>
            ) : (
              <>
                <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {isRefineMode
                    ? t("editor.aiBuilder.refineAction")
                    : t("editor.aiBuilder.generateAction")}
                </span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Quick Starter Chips & Keyboard Hint */}
      <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="text-[10.5px] font-medium text-muted-foreground">
            {t("editor.aiBuilder.tryLabel")}
          </span>
          {starterChips.map((chip) => (
            <button
              key={chip.key}
              type="button"
              data-testid={`workflow-ai-starter-${chip.key}`}
              disabled={isGenerating}
              onClick={() => {
                setPrompt(chip.prompt);
                if (errorMessage) setErrorMessage(null);
                textareaRef.current?.focus();
              }}
              className="inline-flex items-center max-w-full px-2.5 py-0.5 rounded-full border border-border/80 dark:border-[#2a3f62] bg-background/85 dark:bg-[#111c33] hover:bg-accent text-[10.5px] font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
            >
              <span className="truncate">{chip.label}</span>
            </button>
          ))}
        </div>

        <span className="hidden lg:inline text-[10.5px] text-muted-foreground/80 shrink-0">
          {t("editor.aiBuilder.keyboardHint")}
        </span>
      </div>

      {/* Inline Error Banner */}
      {errorMessage && (
        <div
          role="alert"
          data-testid="workflow-ai-error"
          className="flex items-start justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-800 dark:border-rose-400/40 dark:bg-rose-500/14 dark:text-rose-200 min-w-0"
        >
          <div className="flex items-start gap-1.5 min-w-0">
            <AlertCircle
              className="h-3.5 w-3.5 shrink-0 mt-0.5"
              aria-hidden="true"
            />
            <span className="break-words min-w-0">{errorMessage}</span>
          </div>
          <button
            type="button"
            aria-label={t("editor.aiBuilder.dismissResultAria")}
            onClick={() => setErrorMessage(null)}
            className="inline-flex items-center justify-center h-5 w-5 rounded opacity-75 hover:opacity-100 cursor-pointer shrink-0"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Post-Generation Summary + Stack Pills + Undo / Revert */}
      {summaryBanner}
      {revertedBanner}
    </section>
  );
}

export default WorkflowAiBuilderBar;
