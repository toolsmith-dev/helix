import { describe, expect, it } from "vitest";
import type { Message } from "../types";
import {
  CAPTAIN_COMPLETED_SUBAGENT_TTL_MS,
  extractPersistedSubagentTimestamps,
  isTerminalCaptainSubagentStatus,
  parseSubagentTimestampMs,
  pruneExpiredCaptainSubagents,
} from "./captainSubagentCleanup";

describe("captainSubagentCleanup", () => {
  describe("isTerminalCaptainSubagentStatus", () => {
    it("recognizes terminal statuses case-insensitively", () => {
      for (const status of [
        "completed",
        "COMPLETED",
        "done",
        "failed",
        "error",
        "cancelled",
        "canceled",
        "killed",
        "stopped",
      ]) {
        expect(isTerminalCaptainSubagentStatus(status)).toBe(true);
      }
    });

    it("treats running, pending, in_progress, waiting, and empty statuses as non-terminal", () => {
      for (const status of [
        undefined,
        "",
        "running",
        "pending",
        "in_progress",
        "waiting",
      ]) {
        expect(isTerminalCaptainSubagentStatus(status)).toBe(false);
      }
    });
  });

  describe("parseSubagentTimestampMs", () => {
    it("parses epoch ms, ISO 8601 strings, and SQLite UTC timestamps", () => {
      expect(parseSubagentTimestampMs(1_700_000_000_000)).toBe(
        1_700_000_000_000,
      );
      expect(parseSubagentTimestampMs("2026-01-01T00:00:00Z")).toBe(
        Date.parse("2026-01-01T00:00:00Z"),
      );
      expect(parseSubagentTimestampMs("2026-01-01 00:00:00")).toBe(
        Date.parse("2026-01-01T00:00:00Z"),
      );
      expect(parseSubagentTimestampMs("")).toBeNull();
      expect(parseSubagentTimestampMs("not-a-date")).toBeNull();
      expect(parseSubagentTimestampMs(null)).toBeNull();
    });
  });

  describe("pruneExpiredCaptainSubagents", () => {
    const nowMs = Date.parse("2026-06-01T12:00:00Z");
    const ttlMs = CAPTAIN_COMPLETED_SUBAGENT_TTL_MS; // 30 minutes

    it("retains running subagents and recent completed subagents while pruning expired completed ones", () => {
      const subagents = [
        {
          id: "running-old",
          status: "running",
          completedAtMs: nowMs - ttlMs * 10,
        },
        {
          id: "pending-new",
          status: "pending",
          completedAtMs: nowMs - ttlMs * 5,
        },
        {
          id: "completed-recent",
          status: "completed",
          completedAtMs: nowMs - (ttlMs - 60_000), // 29m ago
        },
        {
          id: "completed-exact-ttl",
          status: "completed",
          completedAtMs: nowMs - ttlMs, // 30m ago -> expired
        },
        {
          id: "failed-old",
          status: "failed",
          completedAt: new Date(nowMs - ttlMs - 5 * 60_000).toISOString(), // 35m ago
        },
        {
          id: "cancelled-old",
          status: "cancelled",
          updatedAt: "2026-06-01 11:00:00", // 60m ago
        },
      ];

      const kept = pruneExpiredCaptainSubagents(subagents, nowMs, ttlMs);
      expect(kept.map((s) => s.id)).toEqual([
        "running-old",
        "pending-new",
        "completed-recent",
      ]);
    });

    it("retains completed subagents that have no timestamp", () => {
      const subagents = [
        { id: "completed-no-ts", status: "completed" },
        { id: "completed-old", status: "completed", completedAtMs: nowMs - ttlMs - 1 },
      ];

      const kept = pruneExpiredCaptainSubagents(subagents, nowMs, ttlMs);
      expect(kept.map((s) => s.id)).toEqual(["completed-no-ts"]);
    });

    it("respects custom TTL values", () => {
      const customTtlMs = 5 * 60 * 1000;
      const subagents = [
        { id: "recent-4m", status: "done", completedAtMs: nowMs - 4 * 60_000 },
        { id: "stale-6m", status: "done", completedAtMs: nowMs - 6 * 60_000 },
      ];

      const kept = pruneExpiredCaptainSubagents(subagents, nowMs, customTtlMs);
      expect(kept.map((s) => s.id)).toEqual(["recent-4m"]);
    });
  });

  describe("extractPersistedSubagentTimestamps", () => {
    it("extracts timestamps from persisted subagent and tool messages", () => {
      const t1 = "2026-06-01T10:00:00Z";
      const t2 = "2026-06-01T11:00:00Z";
      const messages: Message[] = [
        {
          id: "m1",
          session_id: "cap-1",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-1",
            status: "running",
          }),
          created_at: t1,
        },
        {
          id: "m2",
          session_id: "cap-1",
          role: "subagent",
          content: JSON.stringify({
            sessionId: "sub-1",
            status: "completed",
          }),
          created_at: t2,
        },
        {
          id: "m3",
          session_id: "cap-1",
          role: "tool",
          content: JSON.stringify({
            toolCallId: "tc-sub-1",
            name: "invoke_subagent",
            status: "completed",
          }),
          created_at: t1,
        },
        {
          id: "m4",
          session_id: "cap-1",
          role: "subagent",
          content: "{invalid-json",
          created_at: t2,
        },
      ];

      const map = extractPersistedSubagentTimestamps(messages);
      expect(map.get("sub-1")).toBe(Date.parse(t2));
      expect(map.get("acp-subagent-sub-1")).toBe(Date.parse(t2));
      expect(map.get("tc-sub-1")).toBe(Date.parse(t1));
    });
  });
});
