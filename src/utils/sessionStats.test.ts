import { describe, expect, it } from "vitest";
import {
  applyCompactionToStats,
  applyUsagePayload,
  computeCacheSharePercent,
  computeContextPercent,
  computeDerivedStats,
  createEmptySessionStats,
  formatCompactTokens,
  formatStatDuration,
} from "./sessionStats";

describe("sessionStats", () => {
  it("accumulates token usage, cache hits, and context window", () => {
    let stats = createEmptySessionStats();
    stats = applyUsagePayload(stats, {
      inputTokens: 1000,
      outputTokens: 250,
      cachedReadTokens: 800,
    });
    stats = applyUsagePayload(stats, {
      used: 5000,
      size: 100000,
    });

    expect(stats.inputTokens).toBe(1000);
    expect(stats.outputTokens).toBe(250);
    expect(stats.totalTokens).toBe(1250);
    expect(stats.cachedReadTokens).toBe(800);
    expect(stats.contextUsed).toBe(5000);
    expect(stats.contextSize).toBe(100000);

    const derived = computeDerivedStats({
      ...stats,
      llmMs: 2000,
      ttftSumMs: 600,
      ttftCount: 2,
    });
    expect(derived.tps).toBe(179);
    expect(derived.avgTtftMs).toBe(300);
    expect(derived.cacheSharePercent).toBe(44);
    expect(derived.contextPercent).toBe(5);
  });

  it("computes cache share without clamping cached reads above input", () => {
    expect(computeCacheSharePercent(1000, 8000)).toBe(89);
    expect(computeCacheSharePercent(1000, 0)).toBeNull();
    expect(computeCacheSharePercent(0, 500)).toBe(100);
    expect(computeCacheSharePercent(0, 0)).toBeNull();
    expect(computeCacheSharePercent(Number.NaN, 500)).toBeNull();
  });

  it("formats compact tokens and durations", () => {
    expect(formatCompactTokens(850)).toBe("850");
    expect(formatCompactTokens(723400)).toBe("723K");
    expect(formatCompactTokens(1500000)).toBe("1.5M");
    expect(formatStatDuration(300)).toBe("0.3s");
    expect(formatStatDuration(21400)).toBe("21.4s");
    expect(formatStatDuration(72000)).toBe("1m 12s");
  });

  it("formats compact token counts across K, M, B, and T with trimmed zeros", () => {
    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(999)).toBe("999");
    expect(formatCompactTokens(999.4)).toBe("999");
    expect(formatCompactTokens(999.6)).toBe("1K");
    expect(formatCompactTokens(1_000)).toBe("1K");
    expect(formatCompactTokens(1_234.5)).toBe("1.23K");
    expect(formatCompactTokens(12_345)).toBe("12.3K");
    expect(formatCompactTokens(999_499)).toBe("999K");
    expect(formatCompactTokens(999_500)).toBe("1M");
    expect(formatCompactTokens(1_050_000)).toBe("1.05M");
    expect(formatCompactTokens(1_500_000)).toBe("1.5M");
    expect(formatCompactTokens(999_999_999)).toBe("1B");
    expect(formatCompactTokens(1_234_567_890)).toBe("1.23B");
    expect(formatCompactTokens(2_090_000_000)).toBe("2.09B");
    expect(formatCompactTokens(1_972_403_217)).toBe("1.97B");
    expect(formatCompactTokens(1_000_000_000_000)).toBe("1T");
    expect(formatCompactTokens(2_090_000_000_000)).toBe("2.09T");
    expect(formatCompactTokens(-1_500_000)).toBe("-1.5M");
  });

  it("updates contextUsed immediately on completed compaction with afterTokens", () => {
    const before = {
      ...createEmptySessionStats(),
      contextUsed: 140000,
      contextSize: 200000,
    };

    const inProgress = applyCompactionToStats(before, {
      status: "in_progress",
      afterTokens: 20000,
    });
    expect(inProgress.contextUsed).toBe(140000);

    const completed = applyCompactionToStats(before, {
      status: "completed",
      afterTokens: 20000,
      completedAt: "2026-12-28T00:00:00Z",
    });
    expect(completed.contextUsed).toBe(20000);
    expect(completed.lastCompactedAt).toBe("2026-12-28T00:00:00Z");
    expect(computeDerivedStats(completed).contextPercent).toBe(10);
  });

  it("records lastCompactedAt on completed compaction even without afterTokens", () => {
    const before = {
      ...createEmptySessionStats(),
      contextUsed: 140000,
      contextSize: 200000,
    };

    const failed = applyCompactionToStats(before, { status: "failed" });
    expect(failed.lastCompactedAt).toBeNull();
    expect(failed.contextUsed).toBe(140000);

    const completedAt = "2026-12-28T01:02:03.000Z";
    const completed = applyCompactionToStats(before, {
      status: "completed",
      completedAt,
    });
    expect(completed.contextUsed).toBe(140000);
    expect(completed.lastCompactedAt).toBe(completedAt);

    const live = applyCompactionToStats(before, { status: "completed" });
    expect(live.lastCompactedAt).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(live.lastCompactedAt ?? ""))).toBe(false);
  });

  it("computes and clamps context percent", () => {
    expect(computeContextPercent(60000, 100000)).toBe(60);
    expect(computeContextPercent(80000, 100000)).toBe(80);
    expect(computeContextPercent(0, 100000)).toBe(0);
    expect(computeContextPercent(-5, 100000)).toBe(0);
    expect(computeContextPercent(100000, 100000)).toBe(100);
    expect(computeContextPercent(150000, 100000)).toBe(100);
    expect(computeContextPercent(null, 100000)).toBeNull();
    expect(computeContextPercent(50000, null)).toBeNull();
    expect(computeContextPercent(50000, 0)).toBeNull();
    expect(computeContextPercent(Number.NaN, 100000)).toBeNull();
  });
});
