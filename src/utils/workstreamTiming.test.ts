import { describe, expect, it } from "vitest";
import type { CaptainWorkstreamSummary } from "../types";
import {
  formatRelativeFinishedTime,
  formatWorkstreamDuration,
  getCompletedDateGroup,
  getWorkstreamTimingDisplay,
  groupCompletedWorkstreams,
  sortCompletedWorkstreamsDesc,
} from "./workstreamTiming";

function makeWorkstream(
  overrides: Partial<CaptainWorkstreamSummary> = {},
): CaptainWorkstreamSummary {
  return {
    sessionId: "ws-1",
    title: "Test workstream",
    projectId: "proj-1",
    projectName: "Helix",
    agentConnectionId: "agent-1",
    worktreePath: null,
    worktreeBranch: "helix/test",
    isRunning: false,
    hasPendingPermission: false,
    hasPendingQuestion: false,
    lastMessagePreview: null,
    createdAt: "2026-03-20T10:42:00.000Z",
    updatedAt: "2026-03-20T10:46:12.000Z",
    ...overrides,
  };
}

describe("workstreamTiming", () => {
  describe("formatWorkstreamDuration", () => {
    it("formats seconds, minutes+seconds, hours+minutes, and days+hours", () => {
      expect(formatWorkstreamDuration(42_000)).toBe("42s");
      expect(formatWorkstreamDuration(134_000)).toBe("2m 14s");
      expect(formatWorkstreamDuration(125_000)).toBe("2m 05s");
      expect(formatWorkstreamDuration(3_900_000)).toBe("1h 05m");
      expect(formatWorkstreamDuration(90_000_000)).toBe("1d 01h");
    });

    it("drops seconds over 1 minute when compact is true while keeping seconds under 1 minute", () => {
      expect(formatWorkstreamDuration(25_000, { compact: true })).toBe("25s");
      expect(formatWorkstreamDuration(59_000, { compact: true })).toBe("59s");
      expect(formatWorkstreamDuration(60_000, { compact: true })).toBe("1m");
      expect(formatWorkstreamDuration(63_000, { compact: true })).toBe("1m");
      expect(formatWorkstreamDuration(730_000, { compact: true })).toBe("12m");
      expect(formatWorkstreamDuration(3_599_000, { compact: true })).toBe("59m");
      expect(formatWorkstreamDuration(3_930_000, { compact: true })).toBe(
        "1h 05m",
      );
      expect(formatWorkstreamDuration(90_000_000, { compact: true })).toBe(
        "1d 01h",
      );
    });

    it("omits 0s and negative durations by default, but allows 0s for live elapsed", () => {
      expect(formatWorkstreamDuration(0)).toBeNull();
      expect(formatWorkstreamDuration(999)).toBeNull();
      expect(formatWorkstreamDuration(-5_000)).toBeNull();
      expect(formatWorkstreamDuration(Number.NaN)).toBeNull();

      expect(formatWorkstreamDuration(0, { allowZero: true })).toBe("0s");
      expect(formatWorkstreamDuration(500, { allowZero: true })).toBe("0s");
      expect(formatWorkstreamDuration(-5_000, { allowZero: true })).toBe("0s");
    });
  });

  describe("formatRelativeFinishedTime", () => {
    // Use local dates so calendar-day boundaries are deterministic in any timezone.
    const now = new Date(2026, 2, 20, 14, 30, 0).getTime(); // Mar 20, 2026 14:30 local

    it("formats just now, minutes ago, hours ago, Yesterday, days ago, and short dates", () => {
      expect(
        formatRelativeFinishedTime(now - 20_000, now, { locale: "en-US" }),
      ).toBe("just now");
      expect(
        formatRelativeFinishedTime(now - 3 * 60_000, now, { locale: "en-US" }),
      ).toBe("3m ago");
      expect(
        formatRelativeFinishedTime(now - 2 * 3_600_000, now, {
          locale: "en-US",
        }),
      ).toBe("2h ago");

      const yesterday = new Date(2026, 2, 19, 18, 0, 0).getTime();
      expect(
        formatRelativeFinishedTime(yesterday, now, { locale: "en-US" }),
      ).toBe("Yesterday");

      const fiveDaysAgo = new Date(2026, 2, 15, 11, 0, 0).getTime();
      expect(
        formatRelativeFinishedTime(fiveDaysAgo, now, { locale: "en-US" }),
      ).toBe("5d ago");

      const mar12 = new Date(2026, 2, 12, 9, 15, 0).getTime();
      expect(formatRelativeFinishedTime(mar12, now, { locale: "en-US" })).toBe(
        "Mar 12",
      );
    });
  });

  describe("getWorkstreamTimingDisplay", () => {
    const now = new Date(2026, 2, 20, 10, 49, 12).getTime();

    it("formats active live elapsed time and tooltip", () => {
      const started = new Date(2026, 2, 20, 10, 46, 58).toISOString(); // 2m 14s ago
      const ws = makeWorkstream({
        isRunning: true,
        startedAt: started,
        createdAt: new Date(2026, 2, 20, 9, 0, 0).toISOString(),
      });

      const display = getWorkstreamTimingDisplay(ws, {
        isActiveLive: true,
        nowMs: now,
        locale: "en-US",
      });

      expect(display).not.toBeNull();
      expect(display?.inlineText).toBe("2m 14s");
      expect(display?.durationText).toBe("2m 14s");
      expect(display?.exactDurationText).toBe("2m 14s");
      expect(display?.relativeText).toBeNull();
      expect(display?.tooltip).toMatch(/^Started: .+ · Elapsed: 2m 14s$/);
    });

    it("formats compact completed duration + relative finished time while keeping exact seconds in tooltip", () => {
      const started = new Date(2026, 2, 20, 10, 42, 0).toISOString();
      const completed = new Date(2026, 2, 20, 10, 46, 12).toISOString(); // 4m 12s duration, 3m ago
      const ws = makeWorkstream({
        startedAt: started,
        completedAt: completed,
        dismissedAt: new Date(2026, 2, 20, 10, 48, 0).toISOString(),
      });

      const display = getWorkstreamTimingDisplay(ws, {
        isActiveLive: false,
        nowMs: now,
        locale: "en-US",
      });

      expect(display).not.toBeNull();
      expect(display?.inlineText).toBe("4m · 3m ago");
      expect(display?.durationText).toBe("4m");
      expect(display?.exactDurationText).toBe("4m 12s");
      expect(display?.relativeText).toBe("3m ago");
      expect(display?.tooltip).toMatch(
        /^Started: .+ · Finished: .+ · Duration: 4m 12s$/,
      );
    });

    it("keeps seconds for completed durations under 1 minute", () => {
      const started = new Date(2026, 2, 20, 10, 45, 47).toISOString();
      const completed = new Date(2026, 2, 20, 10, 46, 12).toISOString(); // 25s duration, 3m ago
      const ws = makeWorkstream({
        startedAt: started,
        completedAt: completed,
      });

      const display = getWorkstreamTimingDisplay(ws, {
        isActiveLive: false,
        nowMs: now,
        locale: "en-US",
      });

      expect(display?.durationText).toBe("25s");
      expect(display?.exactDurationText).toBe("25s");
      expect(display?.relativeText).toBe("3m ago");
      expect(display?.inlineText).toBe("25s · 3m ago");
      expect(display?.tooltip).toMatch(/Duration: 25s$/);
    });

    it("falls back cleanly to createdAt/updatedAt when startedAt/completedAt are omitted", () => {
      const created = new Date(2026, 2, 20, 10, 42, 0).toISOString();
      const updated = new Date(2026, 2, 20, 10, 46, 12).toISOString();
      const ws = makeWorkstream({
        startedAt: undefined,
        completedAt: undefined,
        createdAt: created,
        updatedAt: updated,
      });

      const display = getWorkstreamTimingDisplay(ws, {
        isActiveLive: false,
        nowMs: now,
        locale: "en-US",
      });

      expect(display?.inlineText).toBe("4m · 3m ago");
      expect(display?.durationText).toBe("4m");
      expect(display?.exactDurationText).toBe("4m 12s");
    });

    it("omits duration gracefully when duration is 0s or negative", () => {
      const sameTime = new Date(2026, 2, 20, 10, 46, 12).toISOString();
      const zeroWs = makeWorkstream({
        startedAt: sameTime,
        completedAt: sameTime,
      });
      const zeroDisplay = getWorkstreamTimingDisplay(zeroWs, {
        isActiveLive: false,
        nowMs: now,
        locale: "en-US",
      });
      expect(zeroDisplay?.inlineText).toBe("3m ago");
      expect(zeroDisplay?.durationText).toBeNull();
      expect(zeroDisplay?.relativeText).toBe("3m ago");
      expect(zeroDisplay?.tooltip).not.toContain("Duration:");

      const negativeWs = makeWorkstream({
        startedAt: new Date(2026, 2, 20, 10, 48, 0).toISOString(),
        completedAt: sameTime,
      });
      const negativeDisplay = getWorkstreamTimingDisplay(negativeWs, {
        isActiveLive: false,
        nowMs: now,
        locale: "en-US",
      });
      expect(negativeDisplay?.inlineText).toBe("3m ago");
      expect(negativeDisplay?.durationText).toBeNull();
      expect(negativeDisplay?.tooltip).not.toContain("Duration:");
    });

    it("includes short date in tooltip when timestamps are not today", () => {
      const started = new Date(2026, 2, 12, 10, 42, 0).toISOString();
      const completed = new Date(2026, 2, 12, 10, 46, 12).toISOString();
      const ws = makeWorkstream({
        startedAt: started,
        completedAt: completed,
      });

      const display = getWorkstreamTimingDisplay(ws, {
        isActiveLive: false,
        nowMs: now,
        locale: "en-US",
      });

      expect(display?.inlineText).toBe("4m · Mar 12");
      expect(display?.tooltip).toContain("Mar 12");
      expect(display?.tooltip).toContain("Duration: 4m 12s");
    });
  });

  describe("completed date grouping & sorting", () => {
    const now = new Date(2026, 2, 20, 15, 0, 0).getTime();

    it("classifies today, yesterday, and earlier using local calendar date", () => {
      expect(
        getCompletedDateGroup(new Date(2026, 2, 20, 0, 5, 0).getTime(), now),
      ).toBe("today");
      expect(
        getCompletedDateGroup(new Date(2026, 2, 19, 23, 55, 0).getTime(), now),
      ).toBe("yesterday");
      expect(
        getCompletedDateGroup(new Date(2026, 2, 18, 12, 0, 0).getTime(), now),
      ).toBe("earlier");
    });

    it("sorts reverse-chronologically and omits empty groups", () => {
      const earlierWs = makeWorkstream({
        sessionId: "ws-earlier",
        completedAt: new Date(2026, 2, 15, 10, 0, 0).toISOString(),
      });
      const todayOlder = makeWorkstream({
        sessionId: "ws-today-1",
        completedAt: new Date(2026, 2, 20, 9, 0, 0).toISOString(),
      });
      const todayNewer = makeWorkstream({
        sessionId: "ws-today-2",
        completedAt: new Date(2026, 2, 20, 14, 0, 0).toISOString(),
      });

      const sorted = sortCompletedWorkstreamsDesc([
        earlierWs,
        todayOlder,
        todayNewer,
      ]);
      expect(sorted.map((w) => w.sessionId)).toEqual([
        "ws-today-2",
        "ws-today-1",
        "ws-earlier",
      ]);

      const groups = groupCompletedWorkstreams(sorted, now);
      expect(groups.map((g) => g.key)).toEqual(["today", "earlier"]);
      expect(groups[0].items.map((w) => w.sessionId)).toEqual([
        "ws-today-2",
        "ws-today-1",
      ]);
      expect(groups[1].items.map((w) => w.sessionId)).toEqual(["ws-earlier"]);
    });
  });
});
