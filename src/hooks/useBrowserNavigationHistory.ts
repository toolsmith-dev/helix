import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";

export type HelixRouteSnapshot =
  | { uiMode: "simple"; view: "chat"; sessionId: string | null }
  | { uiMode: "simple"; view: "inbox" }
  | { uiMode: "simple"; view: "mission_control" }
  | { uiMode: "simple"; view: "workflows" }
  | { uiMode: "simple"; view: "prs"; tabId: string | null }
  | { uiMode: "simple"; view: "issues"; tabId: string | null }
  | { uiMode: "advanced"; view: "mission_control" }
  | { uiMode: "advanced"; view: "workflows" }
  | { uiMode: "advanced"; view: "inbox" }
  | { uiMode: "advanced"; view: "session"; sessionId: string | null }
  | { uiMode: "advanced"; view: "project"; projectId: string }
  | { uiMode: "advanced"; view: "prs"; tabId: string }
  | { uiMode: "advanced"; view: "issues"; tabId: string };

export interface HelixHistoryState {
  __helixNav: 1;
  seq: number;
  kind: "route" | "simple_overlay" | "overlay";
  route: HelixRouteSnapshot;
  simpleOverlayDepth: number;
  /** Stack of active transient overlay IDs at this history entry */
  overlayIds: string[];
  /** Present when kind === "overlay" */
  overlayId?: string;
  /** Optional per-hook instance identifier to isolate orphaned self-triggered popstate events */
  instanceId?: number;
}

export interface BrowserNavigationHistoryOptions {
  /**
   * Enable History API synchronization. Pass `false` while pairing/auth gate
   * is displayed so hooks remain unconditional across pairing -> workspace.
   */
  enabled?: boolean;
  /** Current top-level route snapshot */
  route: HelixRouteSnapshot;
  /** Current depth of Simple Mode child-session/project overlay stack */
  simpleOverlayDepth: number;
  /** Called on browser Back/Forward when the target route differs */
  onRestoreRoute: (route: HelixRouteSnapshot) => void;
  /** Called on browser Back when simpleOverlayDepth should be trimmed */
  onTrimSimpleOverlay: (targetDepth: number) => void;
}

export interface BrowserHistoryController {
  registerOverlay: (id: string, onClose: () => void) => void;
  unregisterOverlay: (id: string) => void;
  updateOverlayCloseHandler: (id: string, onClose: () => void) => void;
  getActiveOverlayIds: () => string[];
  isApplyingPopState: () => boolean;
}

interface OverlayRegistration {
  id: string;
  onClose: () => void;
}

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

let nextHistoryInstanceId = 1;
const orphanedIgnoredPopStateKeys = new Set<string>();

export const BrowserHistoryContext =
  createContext<BrowserHistoryController | null>(null);

export const BrowserHistoryProvider = BrowserHistoryContext.Provider;

/**
 * Deterministic canonical string key for comparing two route snapshots.
 */
export function routeSnapshotKey(route: HelixRouteSnapshot): string {
  if (route.uiMode === "simple") {
    switch (route.view) {
      case "chat":
        return `simple:chat:${route.sessionId ?? ""}`;
      case "inbox":
        return "simple:inbox";
      case "mission_control":
        return "simple:mission_control";
      case "workflows":
        return "simple:workflows";
      case "prs":
        return `simple:prs:${route.tabId ?? ""}`;
      case "issues":
        return `simple:issues:${route.tabId ?? ""}`;
    }
  }
  switch (route.view) {
    case "mission_control":
      return "advanced:mission_control";
    case "workflows":
      return "advanced:workflows";
    case "inbox":
      return "advanced:inbox";
    case "session":
      return `advanced:session:${route.sessionId ?? ""}`;
    case "project":
      return `advanced:project:${route.projectId}`;
    case "prs":
      return `advanced:prs:${route.tabId}`;
    case "issues":
      return `advanced:issues:${route.tabId}`;
  }
}

export function overlayStackKey(overlayIds: readonly string[]): string {
  return overlayIds.join("\u001f");
}

export function isHelixHistoryState(state: unknown): state is HelixHistoryState {
  if (!state || typeof state !== "object") return false;
  const candidate = state as Partial<HelixHistoryState>;
  return (
    candidate.__helixNav === 1 &&
    typeof candidate.seq === "number" &&
    (candidate.kind === "route" ||
      candidate.kind === "simple_overlay" ||
      candidate.kind === "overlay") &&
    candidate.route !== null &&
    typeof candidate.route === "object" &&
    typeof candidate.simpleOverlayDepth === "number" &&
    Array.isArray(candidate.overlayIds)
  );
}

function isInitialRouteHydration(
  prev: HelixRouteSnapshot,
  next: HelixRouteSnapshot,
): boolean {
  if (prev.uiMode !== next.uiMode || prev.view !== next.view) return false;
  if (prev.uiMode === "simple" && next.uiMode === "simple") {
    if (prev.view === "chat" && next.view === "chat") {
      return prev.sessionId === null && next.sessionId !== null;
    }
    if (prev.view === "prs" && next.view === "prs") {
      return prev.tabId === null && next.tabId !== null;
    }
    if (prev.view === "issues" && next.view === "issues") {
      return prev.tabId === null && next.tabId !== null;
    }
  }
  if (prev.uiMode === "advanced" && next.uiMode === "advanced") {
    if (prev.view === "session" && next.view === "session") {
      return prev.sessionId === null && next.sessionId !== null;
    }
  }
  return false;
}

function isPrefixOverlayExtension(
  prev: readonly string[],
  next: readonly string[],
): boolean {
  if (next.length <= prev.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

function deriveHistoryKind(
  simpleOverlayDepth: number,
  overlayIds: readonly string[],
): HelixHistoryState["kind"] {
  if (overlayIds.length > 0) return "overlay";
  if (simpleOverlayDepth > 0) return "simple_overlay";
  return "route";
}

function buildHistoryState(
  seq: number,
  route: HelixRouteSnapshot,
  simpleOverlayDepth: number,
  overlayIds: readonly string[],
  instanceId?: number,
): HelixHistoryState {
  const normalizedOverlays = [...overlayIds];
  const kind = deriveHistoryKind(simpleOverlayDepth, normalizedOverlays);
  const state: HelixHistoryState = {
    __helixNav: 1,
    seq,
    kind,
    route,
    simpleOverlayDepth,
    overlayIds: normalizedOverlays,
  };
  if (kind === "overlay") {
    state.overlayId = normalizedOverlays[normalizedOverlays.length - 1];
  }
  if (instanceId !== undefined) {
    state.instanceId = instanceId;
  }
  return state;
}

function safeHistoryPushState(state: HelixHistoryState): boolean {
  if (typeof window === "undefined" || !window.history?.pushState) return false;
  try {
    // Omit 3rd `url` parameter so pathname, query params (?pair=, ?detachedSession=),
    // hash, helix-server routing, and Tauri index.html loading remain untouched.
    window.history.pushState(state, "");
    return true;
  } catch {
    return false;
  }
}

function safeHistoryReplaceState(state: HelixHistoryState): boolean {
  if (typeof window === "undefined" || !window.history?.replaceState) {
    return false;
  }
  try {
    window.history.replaceState(state, "");
    return true;
  } catch {
    return false;
  }
}

function safeHistoryGo(delta: number): boolean {
  if (typeof window === "undefined" || !window.history) return false;
  try {
    if (delta === -1 && typeof window.history.back === "function") {
      window.history.back();
      return true;
    }
    if (typeof window.history.go === "function") {
      window.history.go(delta);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Centralized, deterministic, loop-free Browser History API manager.
 *
 * Must be called unconditionally in `App.tsx` (before any early return such as
 * `needsWebPairing`), passing `enabled: !needsWebPairing`.
 */
export function useBrowserNavigationHistory(
  options: BrowserNavigationHistoryOptions,
): BrowserHistoryController {
  const {
    enabled = true,
    route,
    simpleOverlayDepth,
    onRestoreRoute,
    onTrimSimpleOverlay,
  } = options;

  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const latestRouteRef = useRef(route);
  latestRouteRef.current = route;

  const latestSimpleOverlayDepthRef = useRef(simpleOverlayDepth);
  latestSimpleOverlayDepthRef.current = simpleOverlayDepth;

  const onRestoreRouteRef = useRef(onRestoreRoute);
  onRestoreRouteRef.current = onRestoreRoute;

  const onTrimSimpleOverlayRef = useRef(onTrimSimpleOverlay);
  onTrimSimpleOverlayRef.current = onTrimSimpleOverlay;

  const instanceIdRef = useRef<number>(0);
  if (instanceIdRef.current === 0) {
    instanceIdRef.current = nextHistoryInstanceId++;
  }
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const seq of pendingIgnoredSeqsRef.current) {
        orphanedIgnoredPopStateKeys.add(`${instanceIdRef.current}:${seq}`);
      }
      pendingIgnoredSeqsRef.current = [];
    };
  }, []);

  const seqCounterRef = useRef(0);
  const seededRef = useRef(false);
  const stackRef = useRef<HelixHistoryState[]>([]);
  const indexRef = useRef(-1);
  const lastCommittedRef = useRef<HelixHistoryState | null>(null);

  const activeOverlaysRef = useRef<OverlayRegistration[]>([]);
  const isApplyingPopStateRef = useRef(false);
  const popStateResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const pendingIgnoredSeqsRef = useRef<number[]>([]);
  const syncScheduledRef = useRef(false);

  const nextSeq = useCallback(() => {
    seqCounterRef.current += 1;
    return seqCounterRef.current;
  }, []);

  const clearPopStateResetTimer = useCallback(() => {
    if (popStateResetTimerRef.current !== null) {
      clearTimeout(popStateResetTimerRef.current);
      popStateResetTimerRef.current = null;
    }
  }, []);

  const findMatchingAncestorIndex = useCallback(
    (
      targetRoute: HelixRouteSnapshot,
      targetDepth: number,
      targetOverlays: readonly string[],
    ): number => {
      const stack = stackRef.current;
      const currentIndex = indexRef.current;
      const targetRouteKey = routeSnapshotKey(targetRoute);
      const targetOverlayKey = overlayStackKey(targetOverlays);

      for (let i = currentIndex - 1; i >= 0; i -= 1) {
        const entry = stack[i];
        // Never unwind across a different route when closing overlays/drawers.
        if (routeSnapshotKey(entry.route) !== targetRouteKey) {
          return -1;
        }
        if (
          entry.simpleOverlayDepth === targetDepth &&
          overlayStackKey(entry.overlayIds) === targetOverlayKey
        ) {
          return i;
        }
      }
      return -1;
    },
    [],
  );

  const commitPush = useCallback((nextState: HelixHistoryState) => {
    if (!safeHistoryPushState(nextState)) return;
    const base = stackRef.current.slice(0, indexRef.current + 1);
    base.push(nextState);
    stackRef.current = base;
    indexRef.current = base.length - 1;
    lastCommittedRef.current = nextState;
  }, []);

  const commitReplace = useCallback((nextState: HelixHistoryState) => {
    if (!safeHistoryReplaceState(nextState)) return;
    if (indexRef.current >= 0 && indexRef.current < stackRef.current.length) {
      stackRef.current[indexRef.current] = nextState;
    } else {
      stackRef.current = [nextState];
      indexRef.current = 0;
    }
    lastCommittedRef.current = nextState;
  }, []);

  const syncNow = useCallback(() => {
    if (!mountedRef.current || !enabledRef.current) return;
    if (typeof window === "undefined" || !window.history) return;

    const currentRoute = latestRouteRef.current;
    const currentDepth = Math.max(0, latestSimpleOverlayDepthRef.current);
    const currentOverlayIds = activeOverlaysRef.current.map((o) => o.id);

    // If we are finishing a popstate restoration commit, do not push/replace/back.
    if (isApplyingPopStateRef.current) {
      clearPopStateResetTimer();
      isApplyingPopStateRef.current = false;
      const currentSeq = lastCommittedRef.current?.seq ?? nextSeq();
      const synced = buildHistoryState(
        currentSeq,
        currentRoute,
        currentDepth,
        currentOverlayIds,
        instanceIdRef.current,
      );
      lastCommittedRef.current = synced;
      if (indexRef.current >= 0 && indexRef.current < stackRef.current.length) {
        stackRef.current[indexRef.current] = synced;
      }
      return;
    }

    // Seed initial baseline entry once when enabled.
    if (!seededRef.current) {
      seededRef.current = true;
      const existing = window.history.state;
      if (isHelixHistoryState(existing)) {
        seqCounterRef.current = Math.max(seqCounterRef.current, existing.seq);
      }
      const initialState = buildHistoryState(
        isHelixHistoryState(existing) ? existing.seq : nextSeq(),
        currentRoute,
        currentDepth,
        currentOverlayIds,
        instanceIdRef.current,
      );
      commitReplace(initialState);
      return;
    }

    const prev = lastCommittedRef.current;
    if (!prev) {
      const seeded = buildHistoryState(
        nextSeq(),
        currentRoute,
        currentDepth,
        currentOverlayIds,
        instanceIdRef.current,
      );
      commitReplace(seeded);
      return;
    }

    const prevRouteKey = routeSnapshotKey(prev.route);
    const nextRouteKey = routeSnapshotKey(currentRoute);
    const prevOverlayKey = overlayStackKey(prev.overlayIds);
    const nextOverlayKey = overlayStackKey(currentOverlayIds);

    const routeChanged = prevRouteKey !== nextRouteKey;
    const depthChanged = prev.simpleOverlayDepth !== currentDepth;
    const overlaysChanged = prevOverlayKey !== nextOverlayKey;

    // Suppress consecutive identical states.
    if (!routeChanged && !depthChanged && !overlaysChanged) {
      return;
    }

    // Case A: Top-level route changed.
    if (routeChanged) {
      const nextState = buildHistoryState(
        nextSeq(),
        currentRoute,
        currentDepth,
        currentOverlayIds,
        instanceIdRef.current,
      );
      const overlayClosedWithRouteChange =
        prev.kind === "overlay" &&
        currentOverlayIds.length < prev.overlayIds.length;

      if (
        isInitialRouteHydration(prev.route, currentRoute) ||
        overlayClosedWithRouteChange
      ) {
        commitReplace(nextState);
      } else {
        commitPush(nextState);
      }
      return;
    }

    // Case B: Route unchanged, Simple Mode child-session overlay depth changed.
    if (depthChanged) {
      if (currentDepth > prev.simpleOverlayDepth) {
        const nextState = buildHistoryState(
          nextSeq(),
          currentRoute,
          currentDepth,
          currentOverlayIds,
          instanceIdRef.current,
        );
        const overlayClosedWithSimpleOverlayPush =
          prev.kind === "overlay" &&
          currentOverlayIds.length < prev.overlayIds.length;

        if (overlayClosedWithSimpleOverlayPush) {
          commitReplace(nextState);
        } else {
          commitPush(nextState);
        }
        return;
      }

      // simpleOverlayDepth shrank programmatically (e.g. X or backdrop click).
      const ancestorIdx = findMatchingAncestorIndex(
        currentRoute,
        currentDepth,
        currentOverlayIds,
      );
      if (ancestorIdx >= 0) {
        const delta = indexRef.current - ancestorIdx;
        const targetState = stackRef.current[ancestorIdx];
        pendingIgnoredSeqsRef.current.push(targetState.seq);
        indexRef.current = ancestorIdx;
        lastCommittedRef.current = targetState;
        safeHistoryGo(-delta);
        return;
      }

      const nextState = buildHistoryState(
        nextSeq(),
        currentRoute,
        currentDepth,
        currentOverlayIds,
        instanceIdRef.current,
      );
      commitReplace(nextState);
      return;
    }

    // Case C: Route & simpleOverlayDepth unchanged; transient overlays changed.
    if (isPrefixOverlayExtension(prev.overlayIds, currentOverlayIds)) {
      const nextState = buildHistoryState(
        nextSeq(),
        currentRoute,
        currentDepth,
        currentOverlayIds,
        instanceIdRef.current,
      );
      commitPush(nextState);
      return;
    }

    if (currentOverlayIds.length < prev.overlayIds.length) {
      // Programmatic close via X / backdrop / Escape: unwind matching history entry.
      const ancestorIdx = findMatchingAncestorIndex(
        currentRoute,
        currentDepth,
        currentOverlayIds,
      );
      if (ancestorIdx >= 0) {
        const delta = indexRef.current - ancestorIdx;
        const targetState = stackRef.current[ancestorIdx];
        pendingIgnoredSeqsRef.current.push(targetState.seq);
        indexRef.current = ancestorIdx;
        lastCommittedRef.current = targetState;
        safeHistoryGo(-delta);
        return;
      }
    }

    // Overlay swapped in place (e.g. ["a"] -> ["b"]) or lower overlay removed
    // while upper overlay remained open: reconcile via replaceState.
    const nextState = buildHistoryState(
      nextSeq(),
      currentRoute,
      currentDepth,
      currentOverlayIds,
      instanceIdRef.current,
    );
    commitReplace(nextState);
  }, [
    clearPopStateResetTimer,
    commitPush,
    commitReplace,
    findMatchingAncestorIndex,
    nextSeq,
  ]);

  const scheduleSync = useCallback(() => {
    if (syncScheduledRef.current) return;
    syncScheduledRef.current = true;
    queueMicrotask(() => {
      syncScheduledRef.current = false;
      syncNow();
    });
  }, [syncNow]);

  // Reconcile when enabled, route, or simpleOverlayDepth changes.
  const currentRouteKey = routeSnapshotKey(route);
  useEffect(() => {
    if (!enabled) return;
    syncNow();
  }, [enabled, currentRouteKey, simpleOverlayDepth, syncNow]);

  // Listen to browser popstate (Back / Forward gestures and buttons).
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    const handlePopState = (event: PopStateEvent) => {
      if (!enabledRef.current) return;

      const rawState = event.state;

      // Ignore popstate events triggered by our own programmatic history.back()/go(),
      // including any orphaned popstate from a previously unmounted instance.
      if (isHelixHistoryState(rawState)) {
        if (rawState.instanceId !== undefined) {
          const orphanKey = `${rawState.instanceId}:${rawState.seq}`;
          if (orphanedIgnoredPopStateKeys.has(orphanKey)) {
            orphanedIgnoredPopStateKeys.delete(orphanKey);
            return;
          }
        }
        const ignoredIdx = pendingIgnoredSeqsRef.current.indexOf(rawState.seq);
        if (ignoredIdx !== -1) {
          pendingIgnoredSeqsRef.current.splice(0, ignoredIdx + 1);
          const stackIdx = stackRef.current.findIndex(
            (entry) => entry.seq === rawState.seq,
          );
          if (stackIdx >= 0) {
            indexRef.current = stackIdx;
            lastCommittedRef.current = stackRef.current[stackIdx];
          } else {
            lastCommittedRef.current = rawState;
          }
          return;
        }
      }

      // Real user Back/Forward navigation: clear any stale pending ignore markers.
      pendingIgnoredSeqsRef.current = [];

      if (!isHelixHistoryState(rawState)) {
        // Reached a non-Helix entry: unwind any active overlays/simple overlays safely.
        const openOverlays = [...activeOverlaysRef.current];
        const currentDepth = latestSimpleOverlayDepthRef.current;
        if (openOverlays.length === 0 && currentDepth === 0) {
          return;
        }
        isApplyingPopStateRef.current = true;
        for (let i = openOverlays.length - 1; i >= 0; i -= 1) {
          openOverlays[i].onClose();
        }
        if (currentDepth > 0) {
          onTrimSimpleOverlayRef.current(0);
        }
        clearPopStateResetTimer();
        popStateResetTimerRef.current = setTimeout(() => {
          isApplyingPopStateRef.current = false;
          popStateResetTimerRef.current = null;
        }, 0);
        return;
      }

      const target = rawState;
      seqCounterRef.current = Math.max(seqCounterRef.current, target.seq);

      const stackIdx = stackRef.current.findIndex(
        (entry) => entry.seq === target.seq,
      );
      if (stackIdx >= 0) {
        indexRef.current = stackIdx;
      } else {
        stackRef.current = [target];
        indexRef.current = 0;
      }

      const targetOverlaySet = new Set(target.overlayIds);
      const overlaysToClose: OverlayRegistration[] = [];
      for (let i = activeOverlaysRef.current.length - 1; i >= 0; i -= 1) {
        const reg = activeOverlaysRef.current[i];
        if (!targetOverlaySet.has(reg.id)) {
          overlaysToClose.push(reg);
        }
      }

      const currentDepth = Math.max(0, latestSimpleOverlayDepthRef.current);
      const shouldTrimSimpleOverlay = target.simpleOverlayDepth < currentDepth;

      const currentRoute = latestRouteRef.current;
      const shouldRestoreRoute =
        routeSnapshotKey(target.route) !== routeSnapshotKey(currentRoute);

      const remainingOverlayIds = activeOverlaysRef.current
        .filter((reg) => targetOverlaySet.has(reg.id))
        .map((reg) => reg.id);
      const nextDepth = shouldTrimSimpleOverlay
        ? target.simpleOverlayDepth
        : currentDepth;
      const nextRoute = shouldRestoreRoute ? target.route : currentRoute;

      const reconciledState = buildHistoryState(
        target.seq,
        nextRoute,
        nextDepth,
        remainingOverlayIds,
        instanceIdRef.current,
      );
      lastCommittedRef.current = reconciledState;
      if (indexRef.current >= 0 && indexRef.current < stackRef.current.length) {
        stackRef.current[indexRef.current] = reconciledState;
      }

      const didDispatchStateChange =
        overlaysToClose.length > 0 ||
        shouldTrimSimpleOverlay ||
        shouldRestoreRoute;

      if (!didDispatchStateChange) {
        isApplyingPopStateRef.current = false;
        return;
      }

      isApplyingPopStateRef.current = true;

      // Hierarchical unwinding:
      // 1. Close transient overlays not in target (LIFO, topmost first).
      for (const overlay of overlaysToClose) {
        overlay.onClose();
      }
      // 2. Trim Simple Mode child-session overlay stack if deeper than target.
      if (shouldTrimSimpleOverlay) {
        onTrimSimpleOverlayRef.current(target.simpleOverlayDepth);
      }
      // 3. Restore route (supports both Back and Forward navigation).
      if (shouldRestoreRoute) {
        onRestoreRouteRef.current(target.route);
      }

      clearPopStateResetTimer();
      popStateResetTimerRef.current = setTimeout(() => {
        isApplyingPopStateRef.current = false;
        popStateResetTimerRef.current = null;
      }, 0);
    };

    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
      clearPopStateResetTimer();
    };
  }, [enabled, clearPopStateResetTimer]);

  const registerOverlay = useCallback(
    (id: string, onClose: () => void) => {
      const existing = activeOverlaysRef.current.find((o) => o.id === id);
      if (existing) {
        existing.onClose = onClose;
        return;
      }
      activeOverlaysRef.current = [...activeOverlaysRef.current, { id, onClose }];
      scheduleSync();
    },
    [scheduleSync],
  );

  const unregisterOverlay = useCallback(
    (id: string) => {
      const next = activeOverlaysRef.current.filter((o) => o.id !== id);
      if (next.length === activeOverlaysRef.current.length) return;
      activeOverlaysRef.current = next;
      scheduleSync();
    },
    [scheduleSync],
  );

  const updateOverlayCloseHandler = useCallback(
    (id: string, onClose: () => void) => {
      const existing = activeOverlaysRef.current.find((o) => o.id === id);
      if (existing) {
        existing.onClose = onClose;
      }
    },
    [],
  );

  const getActiveOverlayIds = useCallback(
    () => activeOverlaysRef.current.map((o) => o.id),
    [],
  );

  const isApplyingPopState = useCallback(
    () => isApplyingPopStateRef.current,
    [],
  );

  return useMemo<BrowserHistoryController>(
    () => ({
      registerOverlay,
      unregisterOverlay,
      updateOverlayCloseHandler,
      getActiveOverlayIds,
      isApplyingPopState,
    }),
    [
      registerOverlay,
      unregisterOverlay,
      updateOverlayCloseHandler,
      getActiveOverlayIds,
      isApplyingPopState,
    ],
  );
}

export interface UseHistoryOverlayOptions {
  /** Only participate in browser history when true (default: true). */
  enabled?: boolean;
  /**
   * Optional explicit controller (for App.tsx where useBrowserNavigationHistory
   * is created above BrowserHistoryProvider). Falls back to BrowserHistoryContext.
   */
  controller?: BrowserHistoryController | null;
}

/**
 * Registers a transient modal, drawer, sheet, or side panel with the browser
 * history stack so pressing Back closes it before navigating away, and closing
 * it programmatically via X/backdrop cleanly unwinds its history entry.
 */
export function useHistoryOverlay(
  id: string,
  isOpen: boolean,
  onClose: () => void,
  options?: UseHistoryOverlayOptions,
): void {
  const contextController = useContext(BrowserHistoryContext);
  const controller =
    options?.controller !== undefined ? options.controller : contextController;
  const enabled = options?.enabled ?? true;

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!controller || !enabled || !isOpen) return;
    controller.updateOverlayCloseHandler(id, () => onCloseRef.current());
  }, [controller, enabled, id, isOpen]);

  useIsomorphicLayoutEffect(() => {
    if (!controller || !enabled || !isOpen) return;
    controller.registerOverlay(id, () => onCloseRef.current());
    return () => {
      controller.unregisterOverlay(id);
    };
  }, [controller, enabled, id, isOpen]);
}
