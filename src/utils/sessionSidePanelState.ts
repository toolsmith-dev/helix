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

const sidePanelStates = new Map<string, SessionSidePanelState>();

export function getSessionSidePanelState(
  sessionId: string,
): SessionSidePanelState | undefined {
  const saved = sidePanelStates.get(sessionId);
  if (!saved) return undefined;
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
