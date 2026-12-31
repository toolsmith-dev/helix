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
import { formatRoleLabel } from "../../utils/roleLabels";
import { formatStatDuration } from "../../utils/sessionStats";
import {
  getTaskNodeKind,
  parseGatePayload,
  parseLoopExecutionSummary,
  parseShellCheckSummary,
  resolveTaskDescription,
  resolveTaskTitle,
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
        badge: "text-success bg-success/15 border-success/35",
        value: "text-success",
      };
    case "violet":
      return {
        badge: "text-loop bg-loop/15 border-loop/35",
        value: "text-loop",
      };
    case "warning":
    case "amber":
      return {
        badge: "text-warning bg-warning/15 border-warning/40",
        value: "text-warning",
      };
    case "failed":
    case "red":
      return {
        badge: "text-danger bg-danger/15 border-danger/35",
        value: "text-danger",
      };
    case "info":
    case "cyan":
      return {
        badge: "text-info bg-info/15 border-info/35",
        value: "text-info",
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

  const title = payload?.title?.trim() || resolveTaskTitle(gateTask);
  const summary = payload?.summary?.trim() || "";
  const prompt =
    payload?.prompt?.trim() ||
    resolveTaskDescription(gateTask).trim() ||
    "";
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
      label:
        pill?.label ||
        (upstreamCheckTask ? resolveTaskTitle(upstreamCheckTask) : "") ||
        t("workflows:liveRun.check.badge"),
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

    const evaluatorSpec = loopSummary?.evaluatorSpec ?? null;
    const roleLabel = loopSummary?.evaluatorRole
      ? formatRoleLabel(loopSummary.evaluatorRole)
      : t("workflows:liveRun.loop.phaseEvaluator");
    const actorLabel =
      [
        latestIter?.evaluatorAgentConnectionId
          ? null
          : (latestIter?.evaluatorAgentName ?? evaluatorSpec?.agentName),
        latestIter?.evaluatorModel ?? evaluatorSpec?.model,
      ]
        .filter((part): part is string => Boolean(part && part.trim()))
        .join(" · ") || null;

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
      roleLabel,
      actorLabel,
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
        "rounded-2xl border transition-colors min-w-0 max-w-full overflow-hidden",
        isResolved
          ? "border-success/55 bg-card shadow-sm"
          : "border-warning/60 bg-card shadow-sm",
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
                  ? "border-success/45 bg-success/15 text-success"
                  : "border-warning/55 bg-warning/15 text-warning",
              )}
            >
              <Shield className="h-3 w-3 shrink-0" />
              <span>{t("workflows:liveRun.gate.heroBadge")}</span>
            </span>

            <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-info/35 bg-info/10 text-info text-[10px] font-medium shrink-0">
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
          <span className="inline-flex items-center px-2.5 py-1 rounded-full border border-success/40 bg-success/15 text-success font-mono text-[11px] font-semibold shrink-0">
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
                    ? "border-success/35 bg-success/12 text-success"
                    : "border-danger/35 bg-danger/12 text-danger",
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
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-loop/35 bg-loop/12 text-loop text-[10px] font-medium">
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
                  <ImageIcon className="h-2.5 w-2.5 text-info shrink-0" />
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
                  "rounded-xl border border-border/80 bg-background/75 p-3 flex flex-col gap-1.5 min-w-0",
                  checkCard.taskId &&
                    onInspectTask &&
                    "cursor-pointer hover:border-success/45 transition-colors",
                )}
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  <span className="inline-flex items-center gap-1 truncate">
                    <Terminal className="h-3 w-3 text-success shrink-0" />
                    {t("workflows:liveRun.gate.checkSummaryTitle")}
                  </span>
                  {checkCard.badge && (
                    <span
                      className={cn(
                        "font-mono font-bold shrink-0",
                        checkCard.passed
                          ? "text-success"
                          : "text-danger",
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
                      ? "text-success"
                      : "text-danger",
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
                  "rounded-xl border border-border/80 bg-background/75 p-3 flex flex-col gap-1.5 min-w-0",
                  loopCard.taskId &&
                    onInspectTask &&
                    "cursor-pointer hover:border-loop/45 transition-colors",
                )}
              >
                <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                  <span className="inline-flex items-center gap-1 truncate">
                    <RefreshCw className="h-3 w-3 text-loop shrink-0" />
                    {t("workflows:liveRun.gate.reviewVerdictTitle")}
                  </span>
                  {loopCard.passBadge && (
                    <span className="font-mono font-bold text-loop shrink-0">
                      {loopCard.passBadge}
                    </span>
                  )}
                </div>
                <div
                  className={cn(
                    "text-xs font-bold truncate",
                    loopCard.passed
                      ? "text-success"
                      : "text-warning",
                  )}
                >
                  {loopCard.passed && !/^[✕✗]/.test(loopCard.verdictText) && !/^✓/.test(loopCard.verdictText)
                    ? "✓ "
                    : ""}
                  {loopCard.verdictText}
                </div>
                <div
                  data-testid="gate-hero-loop-role"
                  className="font-mono text-[10px] text-muted-foreground truncate"
                >
                  {loopCard.roleLabel}
                  {loopCard.actorLabel ? ` · ${loopCard.actorLabel}` : ""}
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
                className="rounded-xl border border-border/80 bg-background/75 p-3 flex flex-col gap-2 min-w-0"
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
                      className="inline-flex items-center gap-0.5 font-mono text-[10px] text-info hover:underline shrink-0"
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
                            "rounded-lg border p-2 flex flex-col gap-1.5 text-left transition-transform hover:-translate-y-0.5 min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            isLightPreview
                              ? "border-border bg-background"
                              : "border-info/35 bg-secondary",
                          )}
                        >
                          <div className="space-y-1">
                            <div
                              className={cn(
                                "h-1 rounded-full w-3/4",
                                isLightPreview ? "bg-info/70" : "bg-info/60",
                              )}
                            />
                            <div
                              className={cn(
                                "h-1 rounded-full w-full opacity-45",
                                isLightPreview ? "bg-muted-foreground/50" : "bg-info/40",
                              )}
                            />
                            <div
                              className={cn(
                                "h-1 rounded-full w-3/5",
                                isLightPreview ? "bg-loop/70" : "bg-loop/75",
                              )}
                            />
                          </div>
                          <span
                            className={cn(
                              "font-mono text-[9.5px] font-semibold truncate block",
                              isLightPreview ? "text-muted-foreground" : "text-info",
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
                  className="rounded-xl border border-border/80 bg-background/75 p-3 flex flex-col gap-1 min-w-0"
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
                  className="text-[11px] text-info hover:underline inline-flex items-center gap-0.5"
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
          className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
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
          className="flex items-center gap-2 rounded-lg border border-success/35 bg-success/10 px-3 py-2 text-xs font-medium text-success"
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
            rows={2}
            aria-label={t("workflows:liveRun.gate.steeringNoteLabel")}
            placeholder={t("workflows:liveRun.gate.steeringNotePlaceholder")}
            value={steeringNote}
            disabled={busyDecision !== null}
            onChange={(e) => setSteeringNote(e.target.value)}
            className={cn(
              "w-full rounded-lg border border-border/80 bg-background/85 px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground resize-none focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-60",
              isCompact ? "min-h-[64px]" : "min-h-[52px]",
            )}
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
                  className="h-8 px-3.5 text-xs font-semibold bg-success text-success-foreground hover:bg-success/90 border border-success/40 shadow-sm"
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
                  className="h-8 px-3 text-xs font-medium border-warning/50 bg-warning/10 text-warning hover:bg-warning/20"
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
                  className="h-8 px-3 text-xs font-medium border-danger/40 bg-danger/10 text-danger hover:bg-danger/20"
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
