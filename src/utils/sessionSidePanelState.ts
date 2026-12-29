export type SidePanelTabId =
  | "console"
  | "log"
  | "captain-log"
  | "changes"
  | "subagents"
  | "browser"
  | "files"
  | "terminal"
  | "screen";

export interface SessionSidePanelState {
  showSidePanel: boolean;
  openSidePanelTabs: SidePanelTabId[];
  sidePanelTab: SidePanelTabId | "launcher";
}

export const MAX_SESSION_SIDE_PANEL_STATES = 100;

const sidePanelStates = new Map<string, SessionSidePanelState>();

export function getSessionSidePanelState(
  sessionId: string,
): SessionSidePanelState | undefined {
  const saved = sidePanelStates.get(sessionId);
  if (!saved) return undefined;
  // Refresh LRU recency
  sidePanelStates.delete(sessionId);
  sidePanelStates.set(sessionId, saved);
  return {
    showSidePanel: saved.showSidePanel,
    openSidePanelTabs: [...saved.openSidePanelTabs],
    sidePanelTab: saved.sidePanelTab,
  };
}

export function setSessionSidePanelState(
  sessionId: string,
  state: SessionSidePanelState,
): void {
  if (!sessionId) return;
  if (sidePanelStates.has(sessionId)) {
    sidePanelStates.delete(sessionId);
  } else if (sidePanelStates.size >= MAX_SESSION_SIDE_PANEL_STATES) {
    const oldestKey = sidePanelStates.keys().next().value;
    if (oldestKey !== undefined) {
      sidePanelStates.delete(oldestKey);
    }
  }
  sidePanelStates.set(sessionId, {
    showSidePanel: state.showSidePanel,
    openSidePanelTabs: [...state.openSidePanelTabs],
    sidePanelTab: state.sidePanelTab,
  });
}

export function clearSessionSidePanelState(sessionId: string): void {
  sidePanelStates.delete(sessionId);
}

export function clearAllSessionSidePanelStates(): void {
  sidePanelStates.clear();
}

export function getSessionSidePanelStateCount(): number {
  return sidePanelStates.size;
}
