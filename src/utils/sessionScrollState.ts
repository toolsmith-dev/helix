export interface SessionScrollState {
  scrollTop: number;
  isNearBottom: boolean;
  visibleMessageCount: number;
}

export const MAX_SESSION_SCROLL_STATES = 100;

const scrollStates = new Map<string, SessionScrollState>();

export function getSessionScrollState(
  sessionId: string,
): SessionScrollState | undefined {
  const existing = scrollStates.get(sessionId);
  if (!existing) return undefined;
  // Refresh LRU recency
  scrollStates.delete(sessionId);
  scrollStates.set(sessionId, existing);
  return existing;
}

export function setSessionScrollState(
  sessionId: string,
  state: SessionScrollState,
): void {
  if (!sessionId) return;
  if (scrollStates.has(sessionId)) {
    scrollStates.delete(sessionId);
  } else if (scrollStates.size >= MAX_SESSION_SCROLL_STATES) {
    const oldestKey = scrollStates.keys().next().value;
    if (oldestKey !== undefined) {
      scrollStates.delete(oldestKey);
    }
  }
  scrollStates.set(sessionId, {
    scrollTop: Math.max(0, state.scrollTop),
    isNearBottom: state.isNearBottom,
    visibleMessageCount: state.visibleMessageCount,
  });
}

export function clearSessionScrollState(sessionId: string): void {
  scrollStates.delete(sessionId);
}

export function clearAllSessionScrollStates(): void {
  scrollStates.clear();
}

export function getSessionScrollStateCount(): number {
  return scrollStates.size;
}
