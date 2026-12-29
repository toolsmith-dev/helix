export type TeamworkCanvasTab = "chat" | "dag";

export const MAX_SESSION_TEAMWORK_CANVAS_TABS = 100;

const teamworkCanvasTabs = new Map<string, TeamworkCanvasTab>();

export function getSessionTeamworkCanvasTab(
  sessionId: string,
): TeamworkCanvasTab | undefined {
  const existing = teamworkCanvasTabs.get(sessionId);
  if (!existing) return undefined;
  // Refresh LRU recency
  teamworkCanvasTabs.delete(sessionId);
  teamworkCanvasTabs.set(sessionId, existing);
  return existing;
}

export function setSessionTeamworkCanvasTab(
  sessionId: string,
  tab: TeamworkCanvasTab,
): void {
  if (!sessionId) return;
  if (teamworkCanvasTabs.has(sessionId)) {
    teamworkCanvasTabs.delete(sessionId);
  } else if (teamworkCanvasTabs.size >= MAX_SESSION_TEAMWORK_CANVAS_TABS) {
    const oldestKey = teamworkCanvasTabs.keys().next().value;
    if (oldestKey !== undefined) {
      teamworkCanvasTabs.delete(oldestKey);
    }
  }
  teamworkCanvasTabs.set(sessionId, tab);
}

export function clearSessionTeamworkCanvasTab(sessionId: string): void {
  teamworkCanvasTabs.delete(sessionId);
}

export function clearAllSessionTeamworkCanvasTabs(): void {
  teamworkCanvasTabs.clear();
}

export function getSessionTeamworkCanvasTabCount(): number {
  return teamworkCanvasTabs.size;
}
