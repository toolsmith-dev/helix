export interface SessionStats {
  turns: number;
  steps: number;
  llmMs: number;
  toolMs: number;
  ttftSumMs: number;
  ttftCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  totalTokens: number;
  contextUsed: number | null;
  contextSize: number | null;
  lastCompactedAt?: string | null;
}

export interface DerivedSessionStats {
  avgTtftMs: number | null;
  tps: number | null;
  cacheHitPercent: number | null;
  contextPercent: number | null;
}

export function createEmptySessionStats(): SessionStats {
  return {
    turns: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    ttftSumMs: 0,
    ttftCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    totalTokens: 0,
    contextUsed: null,
    contextSize: null,
    lastCompactedAt: null,
  };
}

function readNum(
  obj: Record<string, unknown>,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return null;
}

export function applyUsagePayload(
  stats: SessionStats,
  payload: Record<string, unknown>,
): SessionStats {
  const nested =
    payload.usage &&
    typeof payload.usage === "object" &&
    !Array.isArray(payload.usage)
      ? (payload.usage as Record<string, unknown>)
      : payload;

  const used = readNum(payload, "used") ?? readNum(nested, "used");
  const size = readNum(payload, "size") ?? readNum(nested, "size");

  const input = readNum(nested, "inputTokens", "input_tokens") ?? 0;
  const output = readNum(nested, "outputTokens", "output_tokens") ?? 0;
  const cached =
    readNum(
      nested,
      "cachedReadTokens",
      "cached_read_tokens",
      "cacheReadInputTokens",
      "cache_read_input_tokens",
    ) ?? 0;
  const explicitTotal = readNum(nested, "totalTokens", "total_tokens");
  const total = explicitTotal !== null ? explicitTotal : input + output;

  return {
    ...stats,
    inputTokens: stats.inputTokens + input,
    outputTokens: stats.outputTokens + output,
    cachedReadTokens: stats.cachedReadTokens + cached,
    totalTokens: stats.totalTokens + total,
    contextUsed: used !== null ? used : stats.contextUsed,
    contextSize: size !== null && size > 0 ? size : stats.contextSize,
  };
}

export function applyCompactionToStats(
  stats: SessionStats,
  compaction: {
    status: string;
    afterTokens?: number | null;
    completedAt?: string | null;
  },
): SessionStats {
  if (compaction.status.toLowerCase() === "completed") {
    const hasAfterTokens =
      typeof compaction.afterTokens === "number" &&
      Number.isFinite(compaction.afterTokens) &&
      compaction.afterTokens >= 0;
    return {
      ...stats,
      contextUsed: hasAfterTokens
        ? (compaction.afterTokens as number)
        : stats.contextUsed,
      lastCompactedAt: compaction.completedAt ?? new Date().toISOString(),
    };
  }
  return stats;
}

export function computeDerivedStats(stats: SessionStats): DerivedSessionStats {
  const avgTtftMs =
    stats.ttftCount > 0 ? stats.ttftSumMs / stats.ttftCount : null;
  const decodeMs =
    stats.ttftCount > 0 && stats.llmMs > stats.ttftSumMs
      ? stats.llmMs - stats.ttftSumMs
      : stats.llmMs;
  const tps =
    stats.outputTokens > 0 && decodeMs > 0
      ? Math.round(stats.outputTokens / (decodeMs / 1000))
      : null;
  const cacheHitPercent =
    stats.inputTokens > 0 && stats.cachedReadTokens > 0
      ? Math.min(
          100,
          Math.round((stats.cachedReadTokens / stats.inputTokens) * 100),
        )
      : null;
  const contextPercent =
    stats.contextUsed !== null &&
    stats.contextSize !== null &&
    stats.contextSize > 0
      ? Math.min(
          100,
          Math.round((stats.contextUsed / stats.contextSize) * 100),
        )
      : null;

  return { avgTtftMs, tps, cacheHitPercent, contextPercent };
}

export function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) {
    const val = n / 1_000_000;
    return `${val >= 10 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    const val = n / 1_000;
    return `${val >= 10 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(n));
}

export function computeContextPercent(
  contextUsed: number | null,
  contextSize: number | null,
): number | null {
  if (
    contextUsed === null ||
    contextSize === null ||
    !Number.isFinite(contextUsed) ||
    !Number.isFinite(contextSize) ||
    contextSize <= 0
  ) {
    return null;
  }
  return Math.max(
    0,
    Math.min(100, Math.round((contextUsed / contextSize) * 100)),
  );
}

export function formatStatDuration(ms: number): string {
  if (ms < 0) return "0.0s";
  const totalSeconds = ms / 1000;
  if (totalSeconds >= 60) {
    const mins = Math.floor(totalSeconds / 60);
    const secs = Math.round(totalSeconds % 60);
    return `${mins}m ${secs}s`;
  }
  return `${totalSeconds.toFixed(1)}s`;
}
