import { useEffect, useRef, useState } from "react";

export type LiveActivityDisplayPhase =
  | "working"
  | "thinking"
  | "tool"
  | "responding";

export const DEFAULT_STATUS_HOLD_MS = 450;

/**
 * Stabilizes a live boolean "active" flag (e.g. whether any tool in a live
 * ToolCallGroup is currently running) to prevent rapid flickering between
 * "Executing tools / running" and "Used N tools / completed" during quick
 * sequential tool calls.
 *
 * - Rising edge (false -> true): updates immediately.
 * - Falling edge (true -> false) while `isLive` is true: holds `true` for
 *   `holdMs` before settling to `false`. If it becomes `true` again within
 *   `holdMs`, the timer is cancelled with zero visual flicker.
 * - When `isLive` is false (e.g. turn ended or historical message): always
 *   mirrors `rawActive` immediately.
 */
export function useStabilizedLiveActive(
  rawActive: boolean,
  isLive: boolean,
  holdMs: number = DEFAULT_STATUS_HOLD_MS,
): boolean {
  const [displayedActive, setDisplayedActive] = useState(rawActive);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const clearPending = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (!isLive || rawActive) {
      clearPending();
      setDisplayedActive(rawActive);
      return clearPending;
    }

    if (displayedActive && !rawActive) {
      clearPending();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setDisplayedActive(false);
      }, holdMs);
    }

    return clearPending;
  }, [rawActive, isLive, holdMs, displayedActive]);

  // Rising edge is derived during render so layout-affecting previews (e.g. the
  // live ToolCallGroup preview) mount in the same commit as the state update
  // that triggered them, letting parent layout effects scroll before paint.
  return isLive ? rawActive || displayedActive : rawActive;
}

/**
 * Rate-limits and stabilizes the live working/thinking/tool/responding status
 * pill so rapid tool completions and streaming updates don't strobe between
 * states.
 *
 * - Entering a concrete phase from generic "working" (or entering "tool" from
 *   "thinking") happens immediately on the leading edge.
 * - Dropping back to generic "working" always waits `holdMs` so brief gaps
 *   between back-to-back tools don't flash "Working…".
 * - Switching between other concrete phases is rate-limited to at most once
 *   per `holdMs`.
 * - When `isLoading` is false, resets immediately to `rawPhase`.
 */
export function useStabilizedActivityPhase(
  rawPhase: LiveActivityDisplayPhase,
  isLoading: boolean,
  holdMs: number = DEFAULT_STATUS_HOLD_MS,
): LiveActivityDisplayPhase {
  const [displayedPhase, setDisplayedPhase] =
    useState<LiveActivityDisplayPhase>(rawPhase);
  const lastChangeAtRef = useRef<number>(0);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const clearPending = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (!isLoading) {
      clearPending();
      lastChangeAtRef.current = 0;
      setDisplayedPhase(rawPhase);
      return clearPending;
    }

    if (rawPhase === displayedPhase) {
      clearPending();
      return clearPending;
    }

    const now = Date.now();
    const isImmediateEscalation =
      (displayedPhase === "working" && rawPhase !== "working") ||
      (displayedPhase === "thinking" && rawPhase === "tool");

    let delayMs: number;
    if (isImmediateEscalation) {
      delayMs = 0;
    } else if (rawPhase === "working") {
      // Always hold before dropping back to generic "working" so brief gaps
      // between sequential tools or chunks never flash "Working…".
      delayMs = holdMs;
    } else {
      const elapsed =
        lastChangeAtRef.current > 0 ? now - lastChangeAtRef.current : holdMs;
      delayMs = Math.max(0, holdMs - elapsed);
    }

    clearPending();
    if (delayMs === 0) {
      lastChangeAtRef.current = now;
      setDisplayedPhase(rawPhase);
    } else {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        lastChangeAtRef.current = Date.now();
        setDisplayedPhase(rawPhase);
      }, delayMs);
    }

    return clearPending;
  }, [rawPhase, isLoading, holdMs, displayedPhase]);

  return isLoading ? displayedPhase : rawPhase;
}
