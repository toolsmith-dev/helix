import type { AcpSubagentState, Message, ToolCallState } from "../types";

/**
 * Default TTL (30 minutes) after which completed subagents in a Captain session
 * are pruned from the active subagent list so long-running Captain threads
 * never accumulate stale subagent tabs.
 */
export const CAPTAIN_COMPLETED_SUBAGENT_TTL_MS = 30 * 60 * 1000;

/**
 * Periodic interval (1 minute) used by Captain sessions to expire completed
 * subagents once their TTL has elapsed.
 */
export const CAPTAIN_SUBAGENT_PRUNE_INTERVAL_MS = 60 * 1000;

export interface PrunableSubagent {
  status?: string;
  completedAtMs?: number | null;
  completedAt?: number | string | null;
  updatedAt?: number | string | null;
}

export function isTerminalCaptainSubagentStatus(
  status: string | undefined,
): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return (
    s === "completed" ||
    s === "done" ||
    s === "failed" ||
    s === "error" ||
    s === "cancelled" ||
    s === "canceled" ||
    s === "killed" ||
    s === "stopped"
  );
}

export function parseSubagentTimestampMs(
  value: number | string | null | undefined,
): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Support SQLite UTC format "YYYY-MM-DD HH:MM:SS" as well as ISO 8601 strings
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Extracts persisted message timestamps (epoch ms) keyed by subagent sessionId
 * and toolCallId so Captain sessions can determine when historical subagent
 * runs finished.
 */
export function extractPersistedSubagentTimestamps(
  messages: readonly Message[],
): Map<string, number> {
  const timestamps = new Map<string, number>();

  for (const msg of messages) {
    if (msg.role !== "subagent" && msg.role !== "tool") continue;
    const ts = parseSubagentTimestampMs(msg.created_at);
    if (ts === null) continue;

    if (msg.role === "subagent") {
      try {
        const sub = JSON.parse(msg.content) as AcpSubagentState;
        if (sub && typeof sub.sessionId === "string" && sub.sessionId) {
          timestamps.set(sub.sessionId, ts);
          timestamps.set(`acp-subagent-${sub.sessionId}`, ts);
        }
      } catch {
        // ignore invalid subagent JSON
      }
      continue;
    }

    try {
      const tc = JSON.parse(msg.content) as ToolCallState;
      if (tc && typeof tc.toolCallId === "string" && tc.toolCallId) {
        timestamps.set(tc.toolCallId, ts);
      }
    } catch {
      // ignore invalid tool JSON
    }
  }

  return timestamps;
}

/**
 * Pure helper for Captain sessions: retains all active/running/non-terminal
 * subagents and any recently completed subagents within `ttlMs`, while pruning
 * completed/terminal subagents whose completion timestamp is at least `ttlMs`
 * older than `nowMs`.
 */
export function pruneExpiredCaptainSubagents<T extends PrunableSubagent>(
  subagents: readonly T[],
  nowMs: number = Date.now(),
  ttlMs: number = CAPTAIN_COMPLETED_SUBAGENT_TTL_MS,
): T[] {
  return subagents.filter((sub) => {
    if (!isTerminalCaptainSubagentStatus(sub.status)) {
      return true;
    }
    const completedMs =
      parseSubagentTimestampMs(sub.completedAtMs) ??
      parseSubagentTimestampMs(sub.completedAt) ??
      parseSubagentTimestampMs(sub.updatedAt);
    if (completedMs === null) {
      return true;
    }
    return nowMs - completedMs < ttlMs;
  });
}
