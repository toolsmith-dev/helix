import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity,
  BarChart3,
  Clock,
  Database,
  Gauge,
  Layers,
  MessageSquare,
  Percent,
  RefreshCw,
  X,
} from "lucide-react";
import { getProviderQuotas, getUsageReport } from "../api";
import type {
  ProviderQuotaReport,
  UsageReport,
  UsageTimeframe,
} from "../types";
import { cn } from "../lib/utils";
import {
  computeCacheSharePercent,
  formatCompactTokens,
  formatStatDuration,
} from "../utils/sessionStats";
import { formatQuotaCountdown, getQuotaStatusTone } from "../utils/quotaFormat";
import { Button } from "./ui/button";

interface UsageReportModalProps {
  onClose: () => void;
  onOpenSessionById?: (sessionId: string) => void;
}

const TIMEFRAMES: Array<{ id: UsageTimeframe; label: string }> = [
  { id: "24h", label: "24h" },
  { id: "7d", label: "7d" },
  { id: "30d", label: "30d" },
  { id: "all", label: "All time" },
];

function resolveCacheShare(
  reported: number | null | undefined,
  inputTokens: number,
  cachedReadTokens: number,
): number | null {
  return reported ?? computeCacheSharePercent(inputTokens, cachedReadTokens);
}

export default function UsageReportModal({
  onClose,
  onOpenSessionById,
}: UsageReportModalProps) {
  const { t } = useTranslation(["navigation", "chat", "modals"]);
  const [timeframe, setTimeframe] = useState<UsageTimeframe>("7d");
  const [report, setReport] = useState<UsageReport | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [quotaReport, setQuotaReport] = useState<ProviderQuotaReport | null>(
    null,
  );
  const [isLoadingQuotas, setIsLoadingQuotas] = useState(true);
  const [quotaError, setQuotaError] = useState<string | null>(null);

  const loadQuotas = useCallback(async (forceRefresh = false) => {
    setIsLoadingQuotas(true);
    setQuotaError(null);
    try {
      const data = await getProviderQuotas(forceRefresh);
      setQuotaReport(data);
    } catch (err) {
      setQuotaError(String(err));
    } finally {
      setIsLoadingQuotas(false);
    }
  }, []);

  useEffect(() => {
    void loadQuotas(false);
  }, [loadQuotas]);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    getUsageReport(timeframe)
      .then((data) => {
        if (!cancelled) setReport(data);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [timeframe]);

  const maxDailyMetric = report?.daily.reduce((max, d) => {
    const val = report.totalTokens > 0 ? d.totalTokens : d.turns;
    return Math.max(max, val);
  }, 0) ?? 0;
  const cacheShare = report
    ? resolveCacheShare(
        report.cacheHitPercent,
        report.inputTokens,
        report.cachedReadTokens,
      )
    : null;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("navigation:sidebar.usageAndStatistics")}
    >
      <div className="w-full max-w-4xl max-h-[92dvh] sm:max-h-[88dvh] rounded-xl border border-border bg-card text-card-foreground shadow-2xl flex flex-col overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3 px-3.5 sm:px-5 py-3 border-b border-border">
          <div className="flex items-center gap-2">
            <BarChart3 className="h-4 w-4 text-primary" />
            <h2 className="text-sm font-semibold">
              {t("navigation:sidebar.usageAndStatistics")}
            </h2>
          </div>

          <div className="flex items-center gap-2">
            <div
              className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5"
              role="group"
              aria-label="Timeframe"
            >
              {TIMEFRAMES.map((tf) => (
                <button
                  key={tf.id}
                  type="button"
                  onClick={() => setTimeframe(tf.id)}
                  className={cn(
                    "px-2.5 py-1 rounded-md text-xs font-medium transition-colors",
                    timeframe === tf.id
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {tf.label}
                </button>
              ))}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Close usage report"
              onClick={onClose}
              className="h-9 w-9 sm:h-7 sm:w-7"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-3 sm:p-5 space-y-5">
          {error && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {error}
            </div>
          )}

          {isLoading && !report ? (
            <div className="py-16 text-center text-xs text-muted-foreground">
              Loading usage report…
            </div>
          ) : report && report.totalTurns === 0 ? (
            <div className="py-10 text-center space-y-1.5">
              <p className="text-sm font-medium">No recorded turns yet</p>
              <p className="text-xs text-muted-foreground">
                Send prompts in any session to start tracking turns, steps,
                timing, and token usage.
              </p>
            </div>
          ) : report ? (
            <>
              <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
                <div className="rounded-lg border border-border/70 bg-background/50 p-3 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <MessageSquare className="h-3.5 w-3.5" />
                    <span>Turns &amp; Steps</span>
                  </div>
                  <div className="text-lg font-semibold tabular-nums">
                    {report.totalTurns} turns · {report.totalSteps} steps
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    Across {report.totalSessions}{" "}
                    {report.totalSessions === 1 ? "session" : "sessions"}
                  </div>
                </div>

                <div
                  className="rounded-lg border border-border/70 bg-background/50 p-3 space-y-1"
                  data-testid="usage-kpi-reported-total"
                >
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Database className="h-3.5 w-3.5" />
                    <span>{t("modals:usageReport.reportedTotal")}</span>
                  </div>
                  <div className="text-lg font-semibold tabular-nums">
                    {t("chat:telemetry.tokensCompact", {
                      tokens: formatCompactTokens(report.totalTokens),
                    })}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {t("modals:usageReport.reportedTotalHint")}
                  </div>
                </div>

                <div
                  className="rounded-lg border border-border/70 bg-background/50 p-3 space-y-1"
                  data-testid="usage-kpi-cache-read"
                >
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Layers className="h-3.5 w-3.5" />
                    <span>{t("modals:usageReport.cacheRead")}</span>
                  </div>
                  <div className="text-lg font-semibold tabular-nums">
                    {t("chat:telemetry.tokensCompact", {
                      tokens: formatCompactTokens(report.cachedReadTokens),
                    })}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {t("modals:usageReport.cacheReadHint")}
                  </div>
                </div>

                <div
                  className="rounded-lg border border-border/70 bg-background/50 p-3 space-y-1"
                  data-testid="usage-kpi-cache-share"
                >
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Percent className="h-3.5 w-3.5" />
                    <span>{t("modals:usageReport.cacheShare")}</span>
                  </div>
                  <div className="text-lg font-semibold tabular-nums">
                    {cacheShare !== null ? `${cacheShare}%` : "-"}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {t("modals:usageReport.cacheShareHint")}
                  </div>
                </div>

                <div className="rounded-lg border border-border/70 bg-background/50 p-3 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Gauge className="h-3.5 w-3.5" />
                    <span>Speed</span>
                  </div>
                  <div className="text-lg font-semibold tabular-nums">
                    {report.avgTps !== null && report.avgTps !== undefined
                      ? `${Math.round(report.avgTps)} tok/s`
                      : "-"}
                  </div>
                  <div className="text-[11px] text-muted-foreground font-mono">
                    Avg TTFT:{" "}
                    {report.avgTtftMs !== null && report.avgTtftMs !== undefined
                      ? formatStatDuration(report.avgTtftMs)
                      : "-"}
                  </div>
                </div>

                <div className="rounded-lg border border-border/70 bg-background/50 p-3 space-y-1">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Clock className="h-3.5 w-3.5" />
                    <span>Time Breakdown</span>
                  </div>
                  <div className="text-lg font-semibold tabular-nums">
                    {formatStatDuration(report.totalLlmMs)} LLM
                  </div>
                  <div className="text-[11px] text-muted-foreground font-mono">
                    {formatStatDuration(report.totalToolMs)} tools
                  </div>
                </div>
              </div>

              <section
                className="rounded-lg border border-border/70 bg-background/40 p-3.5 space-y-2.5"
                aria-label={t("modals:usageReport.tokenBreakdown")}
                data-testid="usage-modal-token-breakdown"
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold">
                    {t("modals:usageReport.tokenBreakdown")}
                  </span>
                  <span className="text-[11px] text-muted-foreground font-mono tabular-nums">
                    {t("modals:usageReport.reportedTotal")}:{" "}
                    {t("chat:telemetry.tokensCompact", {
                      tokens: formatCompactTokens(report.totalTokens),
                    })}
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div className="rounded-md border border-border/60 bg-card/50 px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted-foreground">
                      {t("modals:usageReport.input")}
                    </span>
                    <span className="font-mono font-semibold tabular-nums">
                      {t("chat:telemetry.tokensCompact", {
                        tokens: formatCompactTokens(report.inputTokens),
                      })}
                    </span>
                  </div>
                  <div className="rounded-md border border-border/60 bg-card/50 px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted-foreground">
                      {t("modals:usageReport.output")}
                    </span>
                    <span className="font-mono font-semibold tabular-nums">
                      {t("chat:telemetry.tokensCompact", {
                        tokens: formatCompactTokens(report.outputTokens),
                      })}
                    </span>
                  </div>
                  <div className="rounded-md border border-border/60 bg-card/50 px-3 py-2 flex items-center justify-between gap-2 text-xs">
                    <span className="text-muted-foreground">
                      {t("modals:usageReport.cacheRead")}
                    </span>
                    <span className="font-mono font-semibold tabular-nums">
                      {t("chat:telemetry.tokensCompact", {
                        tokens: formatCompactTokens(report.cachedReadTokens),
                      })}
                    </span>
                  </div>
                </div>
              </section>

              {report.daily.length > 0 && (
                <div className="rounded-lg border border-border/70 bg-background/40 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold">Daily Activity</span>
                    <span className="text-[11px] text-muted-foreground">
                      {report.totalTokens > 0 ? "Tokens / day" : "Turns / day"}
                    </span>
                  </div>
                  <div className="flex items-end gap-1.5 h-24 pt-2">
                    {report.daily.map((d) => {
                      const val =
                        report.totalTokens > 0 ? d.totalTokens : d.turns;
                      const pct =
                        maxDailyMetric > 0
                          ? Math.max(8, Math.round((val / maxDailyMetric) * 100))
                          : 8;
                      const dayCacheShare = resolveCacheShare(
                        d.cacheHitPercent,
                        d.inputTokens,
                        d.cachedReadTokens,
                      );
                      const titleParts = [
                        t("chat:telemetry.turns", { count: d.turns }),
                        t("chat:telemetry.steps", { count: d.steps }),
                        t("chat:telemetry.tokensCompact", {
                          tokens: formatCompactTokens(d.totalTokens),
                        }),
                        `${t("modals:usageReport.input")} ${t("chat:telemetry.tokensCompact", {
                          tokens: formatCompactTokens(d.inputTokens),
                        })}`,
                        `${t("modals:usageReport.output")} ${t("chat:telemetry.tokensCompact", {
                          tokens: formatCompactTokens(d.outputTokens),
                        })}`,
                        `${t("modals:usageReport.cacheRead")} ${t("chat:telemetry.tokensCompact", {
                          tokens: formatCompactTokens(d.cachedReadTokens),
                        })}`,
                      ];
                      if (dayCacheShare !== null) {
                        titleParts.push(
                          `${t("modals:usageReport.cacheShare")} ${dayCacheShare}%`,
                        );
                      }
                      return (
                        <div
                          key={d.date}
                          className="flex-1 min-w-0 flex flex-col items-center gap-1 h-full justify-end"
                          title={`${d.date}: ${titleParts.join(", ")}`}
                        >
                          <div
                            className="w-full max-w-8 rounded-t bg-primary/75 hover:bg-primary transition-colors"
                            style={{ height: `${pct}%` }}
                          />
                          <span className="text-[9px] font-mono text-muted-foreground truncate max-w-full">
                            {d.date.slice(5)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="space-y-4">
                <div
                  className="rounded-lg border border-border/70 bg-background/40 p-3.5 space-y-2"
                  data-testid="usage-agent-breakdown"
                >
                  <h3 className="text-xs font-semibold">By Agent / Model</h3>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[760px] text-xs">
                      <thead>
                        <tr className="text-left text-[11px] text-muted-foreground border-b border-border/60">
                          <th className="pb-1.5 font-medium whitespace-nowrap">
                            {t("modals:usageReport.agent")}
                          </th>
                          <th className="pb-1.5 font-medium whitespace-nowrap">
                            {t("modals:usageReport.model")}
                          </th>
                          <th className="pb-1.5 font-medium text-right whitespace-nowrap">
                            {t("modals:usageReport.turns")}
                          </th>
                          <th className="pb-1.5 font-medium text-right whitespace-nowrap">
                            {t("modals:usageReport.input")}
                          </th>
                          <th className="pb-1.5 font-medium text-right whitespace-nowrap">
                            {t("modals:usageReport.output")}
                          </th>
                          <th className="pb-1.5 font-medium text-right whitespace-nowrap">
                            {t("modals:usageReport.cacheRead")}
                          </th>
                          <th className="pb-1.5 font-medium text-right whitespace-nowrap">
                            {t("modals:usageReport.cacheShare")}
                          </th>
                          <th className="pb-1.5 font-medium text-right whitespace-nowrap">
                            {t("modals:usageReport.total")}
                          </th>
                          <th className="pb-1.5 font-medium text-right whitespace-nowrap">
                            {t("modals:usageReport.tps")}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/40">
                        {report.byAgent.map((row, idx) => {
                          const rowCacheShare = resolveCacheShare(
                            row.cacheHitPercent,
                            row.inputTokens,
                            row.cachedReadTokens,
                          );
                          return (
                            <tr key={`${row.agentName}-${row.modelId ?? idx}`}>
                              <td className="py-1.5 pr-2 font-medium truncate max-w-[110px]">
                                {row.agentName}
                              </td>
                              <td className="py-1.5 pr-2 font-mono text-[11px] text-muted-foreground truncate max-w-[130px]">
                                {row.modelId ?? "default"}
                              </td>
                              <td className="py-1.5 text-right tabular-nums">
                                {row.turns}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums">
                                {formatCompactTokens(row.inputTokens)}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums">
                                {formatCompactTokens(row.outputTokens)}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums">
                                {formatCompactTokens(row.cachedReadTokens)}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums">
                                {rowCacheShare !== null
                                  ? `${rowCacheShare}%`
                                  : "-"}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums">
                                {formatCompactTokens(row.totalTokens)}
                              </td>
                              <td className="py-1.5 text-right font-mono tabular-nums">
                                {row.avgTps !== null && row.avgTps !== undefined
                                  ? Math.round(row.avgTps)
                                  : "-"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="rounded-lg border border-border/70 bg-background/40 p-3.5 space-y-2">
                  <h3 className="text-xs font-semibold">Top Sessions</h3>
                  <div className="space-y-1">
                    {report.topSessions.map((s) => (
                      <button
                        key={s.sessionId}
                        type="button"
                        onClick={() => {
                          onOpenSessionById?.(s.sessionId);
                          onClose();
                        }}
                        className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-left text-xs hover:bg-accent transition-colors"
                      >
                        <div className="min-w-0">
                          <div className="font-medium truncate">
                            {s.sessionTitle}
                          </div>
                          <div className="text-[10px] text-muted-foreground truncate">
                            {s.projectName ? `${s.projectName} · ` : ""}
                            {s.turns} turns · {s.steps} steps
                          </div>
                        </div>
                        <span className="font-mono text-[11px] text-muted-foreground shrink-0">
                          {formatCompactTokens(s.totalTokens)} tok
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </>
          ) : (
            <div
              className="py-10 text-center space-y-1.5"
              data-testid="usage-report-unavailable"
            >
              <p className="text-sm font-medium">
                {error
                  ? "Unable to load usage report"
                  : "No usage report data"}
              </p>
              <p className="text-xs text-muted-foreground">
                {error
                  ? "The usage report could not be loaded. Try another timeframe."
                  : "No usage statistics were returned for this timeframe."}
              </p>
            </div>
          )}

          <section
            className="rounded-lg border border-border/70 bg-background/40 p-3.5 space-y-3"
            aria-label="Provider Rate Limits & Quotas"
            data-testid="usage-modal-quotas"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Activity className="h-3.5 w-3.5 text-primary" />
                <h3 className="text-xs font-semibold">
                  Provider Rate Limits &amp; Quotas
                </h3>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label="Refresh provider quotas"
                onClick={() => void loadQuotas(true)}
                disabled={isLoadingQuotas}
                className="h-7 px-2 text-[11px] gap-1.5"
              >
                <RefreshCw
                  className={cn("h-3 w-3", isLoadingQuotas && "animate-spin")}
                />
                Refresh
              </Button>
            </div>

            {quotaError && (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                {quotaError}
              </div>
            )}

            {isLoadingQuotas && !quotaReport ? (
              <div className="py-4 text-center text-xs text-muted-foreground">
                Checking provider quota windows…
              </div>
            ) : quotaReport ? (() => {
              const activeProviders = quotaReport.providers.filter(
                (p) => p.windows.length > 0 || p.status === "rate_limited" || p.status === "error",
              );
              const unavailableProviders = quotaReport.providers.filter(
                (p) => p.windows.length === 0 && p.status === "unavailable",
              );

              return (
                <div className="space-y-3">
                  {activeProviders.length > 0 ? (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      {activeProviders.map((provider) => {
                        const tone = getQuotaStatusTone(
                          provider.status,
                          provider.primaryUsedPercent,
                        );
                        const backoffCountdown = formatQuotaCountdown(
                          null,
                          provider.backoffUntil,
                        );
                        return (
                          <div
                            key={provider.provider}
                            className="rounded-lg border border-border/60 bg-card/60 p-3 space-y-2.5"
                            data-testid={`quota-card-${provider.provider}`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span
                                  className={cn(
                                    "h-2 w-2 rounded-full shrink-0",
                                    tone.dotClass,
                                  )}
                                />
                                <span className="text-xs font-semibold truncate">
                                  {provider.label}
                                </span>
                                {provider.plan && (
                                  <span className="px-1.5 py-0.5 rounded bg-muted text-[10px] font-medium text-muted-foreground uppercase">
                                    {provider.plan}
                                  </span>
                                )}
                              </div>
                              <span
                                className={cn(
                                  "px-1.5 py-0.5 rounded-full border text-[10px] font-mono capitalize shrink-0",
                                  tone.badgeClass,
                                )}
                              >
                                {provider.status === "rate_limited"
                                  ? "rate limited"
                                  : typeof provider.primaryRemainingPercent ===
                                      "number"
                                    ? `${Math.round(provider.primaryRemainingPercent)}% left`
                                    : provider.status}
                              </span>
                            </div>

                            {provider.windows.length > 0 ? (
                              <div className="space-y-2">
                                {provider.windows.map((w) => {
                                  const wTone = getQuotaStatusTone(
                                    provider.status,
                                    w.usedPercent,
                                  );
                                  const resetLabel = formatQuotaCountdown(
                                    w.resetInSeconds,
                                    w.resetsAt,
                                  );
                                  return (
                                    <div key={w.id} className="space-y-1">
                                      <div className="flex items-center justify-between gap-2 text-[11px]">
                                        <span className="text-muted-foreground truncate">
                                          {w.label}
                                        </span>
                                        <span className="font-mono tabular-nums shrink-0 text-foreground/90">
                                          {Math.round(w.usedPercent)}% used
                                          {resetLabel
                                            ? ` · resets in ${resetLabel}`
                                            : ""}
                                        </span>
                                      </div>
                                      <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden">
                                        <div
                                          className={cn(
                                            "h-full rounded-full transition-all",
                                            wTone.barClass,
                                          )}
                                          style={{
                                            width: `${Math.min(100, Math.max(0, w.usedPercent))}%`,
                                          }}
                                        />
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <p className="text-[11px] text-muted-foreground">
                                {provider.error ?? "No active quota windows."}
                              </p>
                            )}

                            <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground pt-0.5">
                              <span>
                                Source: {provider.source.replace(/_/g, " ")}
                                {provider.cached ? " (cached)" : ""}
                              </span>
                              {backoffCountdown && (
                                <span className="text-amber-600 dark:text-amber-400">
                                  Backoff: {backoffCountdown}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      No active provider quota credentials detected locally. Sign
                      in to Claude Code, Codex, Gemini CLI, or Antigravity to view
                      rate-limit windows.
                    </p>
                  )}

                  {unavailableProviders.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-muted-foreground">
                      <span>Not configured:</span>
                      {unavailableProviders.map((p) => (
                        <span
                          key={p.provider}
                          className="px-1.5 py-0.5 rounded bg-muted/50 text-[10px]"
                          title={p.error ?? `${p.label} credentials not found`}
                        >
                          {p.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })() : null}
          </section>
        </div>
      </div>
    </div>
  );
}
