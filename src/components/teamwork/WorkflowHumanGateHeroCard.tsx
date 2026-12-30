import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Edit3,
  FileCode2,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Shield,
  Terminal,
  XCircle,
} from "lucide-react";
import { resolveWorkflowGate } from "../../api";
import { cn } from "../../lib/utils";
import type {
  ResolveWorkflowGateResult,
  TeamworkNote,
  TeamworkRun,
  TeamworkTask,
  WorkflowGateArtifactPreview,
  WorkflowGateDecision,
  WorkflowGateSummaryPill,
} from "../../types";
import { formatStatDuration } from "../../utils/sessionStats";
import {
  getTaskNodeKind,
  parseGatePayload,
  parseLoopExecutionSummary,
  parseShellCheckSummary,
} from "../../utils/workflowTaskMeta";
import MarkdownMessage from "../MarkdownMessage";
import { Button } from "../ui/button";

export interface WorkflowHumanGateHeroCardProps {
  run: TeamworkRun;
  gateTask: TeamworkTask;
  tasks: TeamworkTask[];
  notes?: TeamworkNote[];
  variant?: "hero" | "compact";
  onOpenWorkspaceFile?: (path: string) => void;
  onGateResolved?: (result: ResolveWorkflowGateResult) => void;
  onInspectTask?: (taskId: string) => void;
  className?: string;
}

function getUpstreamPrBadge(
  upstreamOutputs: Record<string, unknown>,
  tasks: TeamworkTask[],
): string | null {
  for (const val of Object.values(upstreamOutputs)) {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      const prNum = rec.pr_number ?? rec.prNumber;
      if (typeof prNum === "number" || (typeof prNum === "string" && prNum.trim())) {
        return `PR #${String(prNum).trim()}`;
      }
    }
  }
  for (const t of tasks) {
    if (!t.outputs_json) continue;
    try {
      const parsed = JSON.parse(t.outputs_json) as Record<string, unknown>;
      const prNum = parsed.pr_number ?? parsed.prNumber;
      if (typeof prNum === "number" || (typeof prNum === "string" && prNum.trim())) {
        return `PR #${String(prNum).trim()}`;
      }
    } catch {
      // ignore invalid JSON
    }
  }
  return null;
}

function pillToneClasses(tone: string): {
  badge: string;
  value: string;
} {
  switch (tone) {
    case "passed":
    case "emerald":
      return {
        badge:
          "text-emerald-700 dark:text-emerald-300 bg-emerald-500/15 border-emerald-500/35",
        value: "text-emerald-700 dark:text-emerald-300",
      };
    case "violet":
      return {
        badge:
          "text-violet-700 dark:text-violet-300 bg-violet-500/15 border-violet-500/35",
        value: "text-violet-700 dark:text-violet-300",
      };
    case "warning":
    case "amber":
      return {
        badge:
          "text-amber-800 dark:text-amber-300 bg-amber-500/15 border-amber-500/40",
        value: "text-amber-800 dark:text-amber-300",
      };
    case "failed":
    case "red":
      return {
        badge: "text-red-700 dark:text-red-300 bg-red-500/15 border-red-500/35",
        value: "text-red-700 dark:text-red-300",
      };
    case "info":
    case "cyan":
      return {
        badge:
          "text-sky-700 dark:text-sky-300 bg-sky-500/15 border-sky-500/35",
        value: "text-sky-700 dark:text-sky-300",
      };
    default:
      return {
        badge: "text-muted-foreground bg-muted/60 border-border/80",
        value: "text-foreground",
      };
  }
}

export default function WorkflowHumanGateHeroCard({
  run,
  gateTask,
  tasks,
  notes = [],
  variant = "hero",
  onOpenWorkspaceFile,
  onGateResolved,
  onInspectTask,
  className,
}: WorkflowHumanGateHeroCardProps) {
  const { t } = useTranslation(["workflows", "common"]);
  const [steeringNote, setSteeringNote] = useState("");
  const [busyDecision, setBusyDecision] = useState<WorkflowGateDecision | null>(
    null,
  );
  const [resolvedDecision, setResolvedDecision] =
    useState<WorkflowGateDecision | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [expandedArtifactPath, setExpandedArtifactPath] = useState<
    string | null
  >(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    setSteeringNote("");
    setBusyDecision(null);
    setResolvedDecision(null);
    setErrorMsg(null);
    setExpandedArtifactPath(null);
    inFlightRef.current = false;
  }, [gateTask.id]);

  const payload = useMemo(() => parseGatePayload(gateTask), [gateTask]);

  const title = payload?.title?.trim() || gateTask.title;
  const summary = payload?.summary?.trim() || "";
  const prompt = payload?.prompt?.trim() || gateTask.description?.trim() || "";
  const showPrompt =
    Boolean(prompt) &&
    prompt.toLowerCase() !== title.toLowerCase() &&
    prompt.toLowerCase() !== summary.toLowerCase();

  const prBadge = useMemo(
    () => getUpstreamPrBadge(payload?.upstreamOutputs ?? {}, tasks),
    [payload?.upstreamOutputs, tasks],
  );

  // Derive Shell Check & Loop summaries from payload pills or upstream tasks
  const checkCard = useMemo(() => {
    const pill = payload?.summaryPills?.find((p) => p.kind === "check");
    const upstreamCheckTask = [...tasks]
      .reverse()
      .find((item) => getTaskNodeKind(item) === "check");
    const checkSummary = upstreamCheckTask
      ? parseShellCheckSummary(upstreamCheckTask, notes)
      : null;

    if (!pill && !checkSummary) return null;

    const effectiveExitCode =
      checkSummary?.exitCode ??
      (typeof pill?.exitCode === "number" ? pill.exitCode : null);

    const exitLabel = checkSummary?.timedOut
      ? t("workflows:liveRun.check.timedOut")
      : effectiveExitCode !== null
        ? checkSummary?.expectedFailure
          ? t("workflows:liveRun.check.exitCodeExpected", {
              code: effectiveExitCode,
            })
          : t("workflows:liveRun.check.exitCode", {
              code: effectiveExitCode,
            })
        : null;

    const passed =
      checkSummary?.passed ??
      (pill ? pill.tone === "passed" || pill.tone === "emerald" : true);

    return {
      label: pill?.label || upstreamCheckTask?.title || t("workflows:liveRun.check.badge"),
      badge: exitLabel,
      passed,
      detail:
        pill?.detail ||
        checkSummary?.detail ||
        (checkSummary?.durationMs
          ? `${t("workflows:liveRun.check.deterministicCheck")} · ${formatStatDuration(checkSummary.durationMs)}`
          : checkSummary?.command || ""),
      command: checkSummary?.command || "",
      durationMs: checkSummary?.durationMs ?? null,
      taskId: upstreamCheckTask?.id ?? null,
    };
  }, [payload?.summaryPills, tasks, notes, t]);

  const loopCard = useMemo(() => {
    const pill = payload?.summaryPills?.find(
      (p) => p.kind === "review" || p.kind === "loop",
    );
    const upstreamLoopTask = [...tasks]
      .reverse()
      .find((item) => getTaskNodeKind(item) === "loop");
    const loopSummary = upstreamLoopTask
      ? parseLoopExecutionSummary(upstreamLoopTask, notes)
      : null;

    if (!pill && !loopSummary) return null;

    const pillIter =
      typeof pill?.iteration === "number" ? pill.iteration : null;
    const pillMaxIter =
      typeof pill?.maxIterations === "number" ? pill.maxIterations : null;

    const passBadge =
      pillIter !== null && pillMaxIter !== null && pillMaxIter > 0
        ? t("workflows:liveRun.loop.passBadge", {
            current: Math.max(1, pillIter),
            max: pillMaxIter,
          })
        : loopSummary && loopSummary.maxIterations > 0
          ? t("workflows:liveRun.loop.passBadge", {
              current: Math.max(1, loopSummary.currentIteration),
              max: loopSummary.maxIterations,
            })
          : null;

    const verdictText =
      pill?.verdict?.trim().toUpperCase() ||
      pill?.label ||
      (loopSummary?.verdict
        ? loopSummary.verdict.toUpperCase()
        : loopSummary?.passed
          ? t("workflows:liveRun.loop.verdictApprove")
          : t("workflows:liveRun.loop.verdictNeedsRework"));

    const latestIter =
      loopSummary && loopSummary.history.length > 0
        ? loopSummary.history[loopSummary.history.length - 1]
        : null;

    const detail =
      pill?.detail ||
      latestIter?.evaluatorSummary ||
      (loopSummary && loopSummary.findings.length === 0
        ? t("workflows:liveRun.loop.noFindings")
        : loopSummary
          ? t("workflows:liveRun.loop.findingsTitle", {
              count: loopSummary.findings.length,
            })
          : "");

    return {
      verdictText,
      passBadge,
      passed:
        loopSummary?.passed ??
        (pill
          ? pill.tone === "passed" ||
            pill.tone === "emerald" ||
            pill.tone === "violet"
          : true),
      detail,
      taskId: upstreamLoopTask?.id ?? null,
    };
  }, [payload?.summaryPills, tasks, notes, t]);

  const extraPills = useMemo<WorkflowGateSummaryPill[]>(() => {
    const pills = payload?.summaryPills ?? [];
    return pills.filter(
      (p) => p.kind !== "check" && p.kind !== "review" && p.kind !== "loop",
    );
  }, [payload?.summaryPills]);

  const previewArtifacts = useMemo<WorkflowGateArtifactPreview[]>(
    () => payload?.previewArtifacts ?? [],
    [payload?.previewArtifacts],
  );
  const imageArtifacts = useMemo(
    () => previewArtifacts.filter((a) => a.kind === "image"),
    [previewArtifacts],
  );
  const docArtifacts = useMemo(
    () => previewArtifacts.filter((a) => a.kind !== "image"),
    [previewArtifacts],
  );
  const activeArtifact = useMemo(
    () =>
      expandedArtifactPath
        ? (previewArtifacts.find((a) => a.path === expandedArtifactPath) ?? null)
        : null,
    [expandedArtifactPath, previewArtifacts],
  );

  const actions = payload?.availableActions;
  const approveEnabled = actions?.approve?.enabled !== false;
  const approveLabel =
    actions?.approve?.label?.trim() ||
    (prBadge
      ? t("workflows:liveRun.gate.approveAndMerge")
      : t("workflows:liveRun.gate.approve"));
  const requestChangesEnabled = actions?.requestChanges?.enabled !== false;
  const requestChangesLabel =
    actions?.requestChanges?.label?.trim() ||
    t("workflows:liveRun.gate.requestChanges");
  const requestChangesRouteTo = actions?.requestChanges?.routeTo ?? undefined;
  const abortEnabled = actions?.abort?.enabled !== false;
  const abortLabel =
    actions?.abort?.label?.trim() || t("workflows:liveRun.gate.abort");

  const handleDecision = async (decision: WorkflowGateDecision) => {
    if (inFlightRef.current || busyDecision !== null) return;
    inFlightRef.current = true;
    setBusyDecision(decision);
    setErrorMsg(null);
    const note = steeringNote.trim() || undefined;
    try {
      const result = await resolveWorkflowGate({
        runId: payload?.runId || run.id,
        taskId: payload?.taskId || gateTask.id,
        decision,
        note,
        routeTo:
          decision === "request_changes" ? requestChangesRouteTo : undefined,
      });
      setResolvedDecision(decision);
      setSteeringNote("");
      onGateResolved?.(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setErrorMsg(
        t("workflows:liveRun.gate.errorResolveFailed", { error: message }),
      );
    } finally {
      inFlightRef.current = false;
      setBusyDecision(null);
    }
  };

  const isCompact = variant === "compact";
  const isResolved = resolvedDecision !== null;

  return (
    <section
      data-testid={
        isCompact
          ? "workflow-human-gate-compact-card"
          : "workflow-human-gate-hero-card"
      }
      data-gate-task-id={gateTask.id}
      data-gate-resolved={isResolved ? resolvedDecision : undefined}
      aria-label={t("workflows:liveRun.gate.heroBadge")}
      className={cn(
        "rounded-2xl border-[1.5px] transition-colors min-w-0 max-w-full overflow-hidden",
        isResolved
          ? "border-emerald-500/55 bg-gradient-to-br from-emerald-500/[0.10] via-card to-card shadow-[0_12px_32px_-20px_rgba(16,185,129,0.45)]"
          : "border-amber-500/60 dark:border-amber-400/55 bg-gradient-to-br from-amber-500/[0.10] via-card to-card dark:from-amber-500/[0.13] dark:via-card/95 dark:to-card shadow-[0_16px_38px_-22px_rgba(245,158,11,0.42)]",
        isCompact ? "p-3 space-y-2" : "p-3.5 sm:p-4 space-y-2.5",
        className,
      )}
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-2 min-w-0">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase tracking-wide shrink-0",
                isResolved
                  ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  : "border-amber-500/55 bg-amber-500/15 text-amber-800 dark:text-amber-300",
              )}
            >
              <Shield className="h-3 w-3 shrink-0" />
              <span>{t("workflows:liveRun.gate.heroBadge")}</span>
            </span>

            <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300 text-[10px] font-medium shrink-0">
              {t("workflows:liveRun.gate.syncedToInbox")}
            </span>

            {!isCompact && (
              <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-border/80 bg-muted/60 text-muted-foreground text-[10px] font-mono shrink-0">
                {t("workflows:liveRun.gate.durablePause")}
              </span>
            )}
          </div>

          <h3
            className={cn(
              "font-bold tracking-tight text-foreground leading-snug break-words",
              isCompact ? "text-sm" : "text-base sm:text-[17px]",
            )}
          >
            {title}
          </h3>

          {summary && (
            <div className="text-xs text-foreground/85 leading-relaxed break-words">
              <MarkdownMessage content={summary} variant="compact" />
            </div>
          )}

          {showPrompt && (
            <div
              className={cn(
                "text-xs text-muted-foreground leading-relaxed break-words",
                isCompact && "line-clamp-3",
              )}
            >
              <MarkdownMessage content={prompt} variant="compact" />
            </div>
          )}
        </div>

        {prBadge && (
          <span className="inline-flex items-center px-2.5 py-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-mono text-[11px] font-semibold shrink-0">
            {prBadge}
          </span>
        )}
      </div>

      {/* Summary Metric Cards (Hero) or Compact Pills (Compact) */}
      {isCompact ? (
        (checkCard || loopCard || extraPills.length > 0 || previewArtifacts.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {checkCard && (
              <span
                className={cn(
                  "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-medium",
                  checkCard.passed
                    ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                    : "border-red-500/35 bg-red-500/12 text-red-700 dark:text-red-300",
                )}
              >
                <Terminal className="h-2.5 w-2.5 shrink-0" />
                <span className="truncate max-w-[180px]">{checkCard.label}</span>
                {checkCard.badge && (
                  <span className="font-mono font-bold">{checkCard.badge}</span>
                )}
              </span>
            )}
            {loopCard && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300 text-[10px] font-medium">
                <RefreshCw className="h-2.5 w-2.5 shrink-0" />
                <span>{loopCard.verdictText}</span>
                {loopCard.passBadge && (
                  <span className="font-mono font-bold">({loopCard.passBadge})</span>
                )}
              </span>
            )}
            {extraPills.map((pill, idx) => {
              const tone = pillToneClasses(pill.tone);
              return (
                <span
                  key={`${pill.stepId}-${idx}`}
                  className={cn(
                    "inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-medium",
                    tone.badge,
                  )}
                >
                  <span>{pill.label}</span>
                </span>
              );
            })}
            {previewArtifacts.slice(0, 3).map((art) => (
              <button
                key={art.path}
                type="button"
                onClick={() => onOpenWorkspaceFile?.(art.path)}
                disabled={!onOpenWorkspaceFile}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-border/80 bg-background/70 hover:bg-accent text-[10px] font-mono text-foreground transition-colors disabled:opacity-75"
              >
                {art.kind === "image" ? (
                  <ImageIcon className="h-2.5 w-2.5 text-sky-500 shrink-0" />
                ) : (
                  <FileCode2 className="h-2.5 w-2.5 text-muted-foreground shrink-0" />
                )}
                <span className="truncate max-w-[130px]">{art.name}</span>
              </button>
            ))}
          </div>
        )
      ) : (
        (checkCard || loopCard || previewArtifacts.length > 0 || extraPills.length > 0) && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 min-w-0">
            {checkCard && (
              <div
                data-testid="gate-hero-check-summary"
                onClick={() => {
                  if (checkCard.taskId) onInspectTask?.(checkCard.taskId);
                }}
                className={cn(
                  "rounded-xl border border-border/80 bg-background/75 dark:bg-slate-950/60 p-3 flex flex-col gap-1.5 min-w-0",
                  checkCard.taskId &&
                    onInspectTask &&
                    "cursor-pointer hover:border-emerald-500/45 transition-colors",
                )}
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  <span className="inline-flex items-center gap-1 truncate">
                    <Terminal className="h-3 w-3 text-emerald-500 shrink-0" />
                    {t("workflows:liveRun.gate.checkSummaryTitle")}
                  </span>
                  {checkCard.badge && (
                    <span
                      className={cn(
                        "font-mono font-bold shrink-0",
                        checkCard.passed
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-red-600 dark:text-red-400",
                      )}
                    >
                      {checkCard.badge}
                    </span>
                  )}
                </div>
                <div
                  className={cn(
                    "text-xs font-bold truncate",
                    checkCard.passed
                      ? "text-emerald-700 dark:text-emerald-300"
                      : "text-red-700 dark:text-red-300",
                  )}
                >
                  {/^[✓✕✗]/.test(checkCard.label)
                    ? ""
                    : checkCard.passed
                      ? "✓ "
                      : "✕ "}
                  {checkCard.label}
                </div>
                {checkCard.detail && (
                  <p className="text-[11px] text-muted-foreground leading-snug line-clamp-2 break-words">
                    {checkCard.detail}
                  </p>
                )}
              </div>
            )}

            {loopCard && (
              <div
                data-testid="gate-hero-loop-summary"
                onClick={() => {
                  if (loopCard.taskId) onInspectTask?.(loopCard.taskId);
                }}
                className={cn(
                  "rounded-xl border border-border/80 bg-background/75 dark:bg-slate-950/60 p-3 flex flex-col gap-1.5 min-w-0",
                  loopCard.taskId &&
                    onInspectTask &&
                    "cursor-pointer hover:border-violet-500/45 transition-colors",
                )}
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  <span className="inline-flex items-center gap-1 truncate">
                    <RefreshCw className="h-3 w-3 text-violet-500 shrink-0" />
                    {t("workflows:liveRun.gate.reviewVerdictTitle")}
                  </span>
                  {loopCard.passBadge && (
                    <span className="font-mono font-bold text-violet-600 dark:text-violet-300 shrink-0">
                      {loopCard.passBadge}
                    </span>
                  )}
                </div>
                <div
                  className={cn(
                    "text-xs font-bold truncate",
                    loopCard.passed
                      ? "text-emerald-700 dark:text-emerald-300"
                      : "text-amber-700 dark:text-amber-300",
                  )}
                >
                  {loopCard.passed && !/^[✓✕✗]/.test(loopCard.verdictText)
                    ? "✓ "
                    : ""}
                  {loopCard.verdictText}
                </div>
                {loopCard.detail && (
                  <p className="text-[11px] text-muted-foreground leading-snug line-clamp-2 break-words">
                    {loopCard.detail}
                  </p>
                )}
              </div>
            )}

            {previewArtifacts.length > 0 && (
              <div
                data-testid="gate-hero-artifacts"
                className="rounded-xl border border-border/80 bg-background/75 dark:bg-slate-950/60 p-3 flex flex-col gap-2 min-w-0"
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  <span className="truncate">
                    {imageArtifacts.length > 0
                      ? t("workflows:liveRun.gate.visualPreviewsTitle", {
                          count: imageArtifacts.length,
                        })
                      : t("workflows:liveRun.gate.artifactsTitle", {
                          count: previewArtifacts.length,
                        })}
                  </span>
                  {docArtifacts[0] && (
                    <button
                      type="button"
                      onClick={() => {
                        if (docArtifacts[0].snippet) {
                          setExpandedArtifactPath((prev) =>
                            prev === docArtifacts[0].path
                              ? null
                              : docArtifacts[0].path,
                          );
                        } else {
                          onOpenWorkspaceFile?.(docArtifacts[0].path);
                        }
                      }}
                      className="inline-flex items-center gap-0.5 font-mono text-[10px] text-sky-600 dark:text-sky-300 hover:underline shrink-0"
                    >
                      <span>{docArtifacts[0].name}</span>
                      <ArrowUpRight className="h-2.5 w-2.5" />
                    </button>
                  )}
                </div>

                {imageArtifacts.length > 0 ? (
                  <div className="grid grid-cols-2 gap-1.5 min-w-0">
                    {imageArtifacts.slice(0, 2).map((img, idx) => {
                      const isLightPreview = /light/i.test(img.name) || idx === 1;
                      return (
                        <button
                          key={img.path}
                          type="button"
                          onClick={() => onOpenWorkspaceFile?.(img.path)}
                          title={img.path}
                          className={cn(
                            "rounded-lg border p-2 flex flex-col gap-1.5 text-left transition-transform hover:-translate-y-0.5 min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/60",
                            isLightPreview
                              ? "border-slate-300 dark:border-slate-500/60 bg-gradient-to-br from-slate-100 to-white"
                              : "border-sky-500/35 bg-gradient-to-br from-slate-900 to-slate-800",
                          )}
                        >
                          <div className="space-y-1">
                            <div
                              className={cn(
                                "h-1 rounded-full w-3/4",
                                isLightPreview ? "bg-sky-600/65" : "bg-sky-400/65",
                              )}
                            />
                            <div
                              className={cn(
                                "h-1 rounded-full w-full opacity-45",
                                isLightPreview ? "bg-slate-400" : "bg-sky-300/50",
                              )}
                            />
                            <div
                              className={cn(
                                "h-1 rounded-full w-3/5",
                                isLightPreview ? "bg-violet-600/70" : "bg-violet-400/75",
                              )}
                            />
                          </div>
                          <span
                            className={cn(
                              "font-mono text-[9.5px] font-semibold truncate block",
                              isLightPreview ? "text-sky-800" : "text-sky-300",
                            )}
                          >
                            {img.name}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {previewArtifacts.map((art) => (
                      <button
                        key={art.path}
                        type="button"
                        onClick={() => {
                          if (art.snippet) {
                            setExpandedArtifactPath((prev) =>
                              prev === art.path ? null : art.path,
                            );
                          } else {
                            onOpenWorkspaceFile?.(art.path);
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border/80 bg-muted/40 hover:bg-accent font-mono text-[10.5px] text-foreground transition-colors max-w-full"
                      >
                        <FileCode2 className="h-3 w-3 text-muted-foreground shrink-0" />
                        <span className="truncate">{art.name}</span>
                        {art.snippet &&
                          (expandedArtifactPath === art.path ? (
                            <ChevronUp className="h-2.5 w-2.5 shrink-0" />
                          ) : (
                            <ChevronDown className="h-2.5 w-2.5 shrink-0" />
                          ))}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {extraPills.map((pill, idx) => {
              const tone = pillToneClasses(pill.tone);
              const badgeText =
                typeof pill.exitCode === "number"
                  ? t("workflows:liveRun.check.exitCode", {
                      code: pill.exitCode,
                    })
                  : pill.verdict
                    ? pill.verdict.toUpperCase()
                    : typeof pill.iteration === "number" &&
                        typeof pill.maxIterations === "number"
                      ? t("workflows:liveRun.loop.passBadge", {
                          current: pill.iteration,
                          max: pill.maxIterations,
                        })
                      : null;
              return (
                <div
                  key={`${pill.stepId}-${idx}`}
                  className="rounded-xl border border-border/80 bg-background/75 dark:bg-slate-950/60 p-3 flex flex-col gap-1 min-w-0"
                >
                  <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                    <span className="truncate">{pill.stepId}</span>
                    {badgeText && (
                      <span
                        className={cn(
                          "px-1.5 py-0.5 rounded border font-mono text-[9.5px]",
                          tone.badge,
                        )}
                      >
                        {badgeText}
                      </span>
                    )}
                  </div>
                  <div className={cn("text-xs font-bold truncate", tone.value)}>
                    {pill.label}
                  </div>
                  {pill.detail && (
                    <p className="text-[11px] text-muted-foreground line-clamp-2">
                      {pill.detail}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}

      {/* Expandable Artifact Snippet */}
      {activeArtifact && activeArtifact.snippet && (
        <div className="rounded-xl border border-border/80 bg-background/85 p-3 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-[11px] font-semibold text-foreground truncate">
              {activeArtifact.path}
            </span>
            <div className="flex items-center gap-2 shrink-0">
              {onOpenWorkspaceFile && (
                <button
                  type="button"
                  onClick={() => onOpenWorkspaceFile(activeArtifact.path)}
                  className="text-[11px] text-sky-600 dark:text-sky-300 hover:underline inline-flex items-center gap-0.5"
                >
                  {t("workflows:liveRun.outputs.openFile")}
                  <ArrowUpRight className="h-3 w-3" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setExpandedArtifactPath(null)}
                className="text-[11px] text-muted-foreground hover:text-foreground"
              >
                {t("workflows:liveRun.gate.collapsePreview")}
              </button>
            </div>
          </div>
          <div className="max-h-40 overflow-y-auto text-foreground/90">
            <MarkdownMessage content={activeArtifact.snippet} variant="compact" />
          </div>
        </div>
      )}

      {/* Error Banner */}
      {errorMsg && (
        <div
          role="alert"
          data-testid="workflow-gate-error"
          className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span className="min-w-0 flex-1 break-words">{errorMsg}</span>
        </div>
      )}

      {/* Resolved Confirmation Banner OR Interactive Controls */}
      {isResolved ? (
        <div
          role="status"
          data-testid="workflow-gate-resolved-banner"
          className="flex items-center gap-2 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-300"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>
            {resolvedDecision === "approve"
              ? t("workflows:liveRun.gate.resolvedApproved")
              : resolvedDecision === "request_changes"
                ? t("workflows:liveRun.gate.resolvedChangesRequested")
                : t("workflows:liveRun.gate.resolvedAborted")}
          </span>
        </div>
      ) : (
        <div className="space-y-2.5">
          <textarea
            rows={isCompact ? 1 : 2}
            aria-label={t("workflows:liveRun.gate.steeringNoteLabel")}
            placeholder={t("workflows:liveRun.gate.steeringNotePlaceholder")}
            value={steeringNote}
            disabled={busyDecision !== null}
            onChange={(e) => setSteeringNote(e.target.value)}
            className="w-full rounded-lg border border-border/80 bg-background/85 px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground resize-none focus:outline-none focus:ring-2 focus:ring-amber-500/50 disabled:opacity-60"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {approveEnabled && (
                <Button
                  type="button"
                  size="sm"
                  data-testid="gate-approve-btn"
                  disabled={busyDecision !== null}
                  onClick={() => void handleDecision("approve")}
                  className="h-8 px-3.5 text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white border border-emerald-500/40 shadow-sm"
                >
                  {busyDecision === "approve" ? (
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  ) : (
                    <Check className="h-3.5 w-3.5 mr-1.5" />
                  )}
                  {busyDecision === "approve"
                    ? t("workflows:liveRun.gate.resolving")
                    : approveLabel}
                </Button>
              )}

              {requestChangesEnabled && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="gate-request-changes-btn"
                  disabled={busyDecision !== null}
                  onClick={() => void handleDecision("request_changes")}
                  className="h-8 px-3 text-xs font-medium border-amber-500/50 bg-amber-500/10 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20"
                >
                  {busyDecision === "request_changes" ? (
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  ) : (
                    <Edit3 className="h-3.5 w-3.5 mr-1.5" />
                  )}
                  {busyDecision === "request_changes"
                    ? t("workflows:liveRun.gate.resolving")
                    : requestChangesLabel}
                </Button>
              )}

              {abortEnabled && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="gate-abort-btn"
                  disabled={busyDecision !== null}
                  onClick={() => void handleDecision("abort")}
                  className="h-8 px-3 text-xs font-medium border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300 hover:bg-red-500/20"
                >
                  {busyDecision === "abort" ? (
                    <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 mr-1.5" />
                  )}
                  {busyDecision === "abort"
                    ? t("workflows:liveRun.gate.resolving")
                    : abortLabel}
                </Button>
              )}
            </div>

            {!isCompact && (
              <span className="text-[11px] text-muted-foreground">
                {t("workflows:liveRun.gate.resumesImmediatelyHint")}
              </span>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
