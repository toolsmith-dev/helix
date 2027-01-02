import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Camera,
  ExternalLink,
  Globe,
  LogIn,
  MousePointerClick,
  RotateCw,
  X,
} from "lucide-react";
import {
  browserBack,
  browserClickAt,
  browserForward,
  browserManualLogin,
  browserOpen,
  browserPickElement,
  browserReload,
  browserScreenshot,
  browserScroll,
  browserSendKey,
  nativeBrowserClose,
  nativeBrowserGetUrl,
  nativeBrowserHide,
  nativeBrowserNav,
  nativeBrowserOpen,
  nativeBrowserSetBounds,
  openExternalBrowserUrl,
} from "../api";
import { backendListen, isTauriEnv } from "../backend";
import type {
  BrowserState,
  NativeBrowserAgentOpenPayload,
  PromptAttachment,
} from "../types";
import type { BrowserElementComment } from "../utils/browserComments";
import { Button } from "./ui/button";

interface NativeSessionCacheEntry {
  open: boolean;
  url: string;
  reopenOnVisible?: boolean;
}

export const NATIVE_BROWSER_HIDDEN_IDLE_MS = 3 * 60 * 1000;

const nativeSessionCache = new Map<string, NativeSessionCacheEntry>();
const pendingBrowserAutoOpen = new Set<string>();
const mountedVisibleBrowserSessions = new Set<string>();
const hiddenIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
const reopeningNativeSessions = new Set<string>();
const explicitlyClosedNativeSessions = new Set<string>();
const idleClosedListeners = new Set<(sessionId: string) => void>();
const BROWSER_TRANSFER_STORAGE_PREFIX = "helix_reopen_browser_after_transfer:";
const BROWSER_TRANSFER_TTL_MS = 30_000;

function cancelHiddenIdleTimer(sessionId: string) {
  const existing = hiddenIdleTimers.get(sessionId);
  if (existing !== undefined) {
    clearTimeout(existing);
    hiddenIdleTimers.delete(sessionId);
  }
}

function scheduleHiddenIdleClose(
  sessionId: string,
  idleMs = NATIVE_BROWSER_HIDDEN_IDLE_MS,
) {
  if (!sessionId || !isTauriEnv()) return;
  cancelHiddenIdleTimer(sessionId);
  const cached = nativeSessionCache.get(sessionId);
  if (!cached?.open) return;
  const timer = setTimeout(() => {
    hiddenIdleTimers.delete(sessionId);
    if (mountedVisibleBrowserSessions.has(sessionId)) return;
    const latest = nativeSessionCache.get(sessionId);
    if (!latest?.open) return;
    nativeSessionCache.set(sessionId, {
      open: false,
      url: latest.url,
      reopenOnVisible: Boolean(latest.url),
    });
    for (const listener of idleClosedListeners) {
      listener(sessionId);
    }
    if (typeof nativeBrowserClose === "function") {
      void nativeBrowserClose(sessionId).catch(() => {});
    }
  }, idleMs);
  hiddenIdleTimers.set(sessionId, timer);
}

export function closeNativeBrowserForSession(sessionId: string) {
  if (!sessionId) return;
  clearNativeBrowserCacheForSession(sessionId);
  explicitlyClosedNativeSessions.add(sessionId);
  for (const listener of idleClosedListeners) {
    listener(sessionId);
  }
  if (typeof nativeBrowserClose === "function") {
    void nativeBrowserClose(sessionId).catch(() => {});
  }
}

export const NATIVE_BROWSER_SYNC_EVENT = "helix:native-browser-sync";

export interface NativeBrowserSyncEventDetail {
  animateMs?: number;
  force?: boolean;
}

export function notifyNativeBrowserLayoutChanged(
  detail?: NativeBrowserSyncEventDetail,
) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(NATIVE_BROWSER_SYNC_EVENT, { detail }));
}

export function markPendingBrowserAutoOpen(sessionId: string) {
  if (!sessionId) return;
  pendingBrowserAutoOpen.add(sessionId);
}

export function hasPendingBrowserAutoOpen(sessionId: string): boolean {
  return pendingBrowserAutoOpen.has(sessionId);
}

export function consumePendingBrowserAutoOpen(sessionId: string): boolean {
  if (!pendingBrowserAutoOpen.has(sessionId)) return false;
  pendingBrowserAutoOpen.delete(sessionId);
  return true;
}

export function clearPendingBrowserAutoOpen(sessionId: string) {
  pendingBrowserAutoOpen.delete(sessionId);
}

export function markPendingBrowserTransferOpen(sessionId: string) {
  if (!sessionId || typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      `${BROWSER_TRANSFER_STORAGE_PREFIX}${sessionId}`,
      String(Date.now()),
    );
  } catch {
    // ignore storage errors
  }
}

export function consumePendingBrowserTransferOpen(sessionId: string): boolean {
  if (!sessionId || typeof window === "undefined") return false;
  const key = `${BROWSER_TRANSFER_STORAGE_PREFIX}${sessionId}`;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return false;
    window.localStorage.removeItem(key);
    const ts = Number(raw);
    return Number.isFinite(ts) && Date.now() - ts <= BROWSER_TRANSFER_TTL_MS;
  } catch {
    return false;
  }
}

export function clearPendingBrowserTransferOpen(sessionId: string) {
  if (!sessionId || typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(
      `${BROWSER_TRANSFER_STORAGE_PREFIX}${sessionId}`,
    );
  } catch {
    // ignore storage errors
  }
}

export function isNativeBrowserPanelVisibleForSession(
  sessionId: string,
): boolean {
  return mountedVisibleBrowserSessions.has(sessionId);
}

export function clearNativeBrowserCacheForSession(sessionId: string) {
  cancelHiddenIdleTimer(sessionId);
  reopeningNativeSessions.delete(sessionId);
  nativeSessionCache.delete(sessionId);
  pendingBrowserAutoOpen.delete(sessionId);
  mountedVisibleBrowserSessions.delete(sessionId);
  clearPendingBrowserTransferOpen(sessionId);
}

export function clearNativeBrowserCacheForTest() {
  for (const timer of hiddenIdleTimers.values()) {
    clearTimeout(timer);
  }
  hiddenIdleTimers.clear();
  reopeningNativeSessions.clear();
  explicitlyClosedNativeSessions.clear();
  idleClosedListeners.clear();
  nativeSessionCache.clear();
  pendingBrowserAutoOpen.clear();
  mountedVisibleBrowserSessions.clear();
  if (typeof window !== "undefined") {
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith(BROWSER_TRANSFER_STORAGE_PREFIX)) {
          toRemove.push(key);
        }
      }
      for (const key of toRemove) {
        window.localStorage.removeItem(key);
      }
    } catch {
      // ignore storage errors
    }
  }
}

interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

function rectsOverlap(a: RectLike, b: RectLike): boolean {
  const aRight = a.left + a.width;
  const aBottom = a.top + a.height;
  const bRight = b.left + b.width;
  const bBottom = b.top + b.height;
  return a.left < bRight && aRight > b.left && a.top < bBottom && aBottom > b.top;
}

export function isOccludedByDomOverlay(containerRect: RectLike): boolean {
  if (typeof document === "undefined") return false;
  if (document.hidden) return true;
  if (
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [data-native-browser-occlude="true"]',
    )
  ) {
    return true;
  }
  const popovers = document.querySelectorAll('[role="menu"], [role="listbox"]');
  for (const el of Array.from(popovers)) {
    if (
      el.getAttribute("aria-hidden") === "true" ||
      el.closest('[aria-hidden="true"]')
    ) {
      continue;
    }
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      if (rectsOverlap(containerRect, r)) {
        return true;
      }
    } else if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(el);
      if (style.display !== "none" && style.visibility !== "hidden") {
        return true;
      }
    }
  }
  return false;
}

export function normalizeBrowserUrlInput(
  rawUrl: string | null | undefined,
): string {
  let trimmed = (typeof rawUrl === "string" ? rawUrl : "").trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return "";
  if (/^file:\/\//i.test(trimmed)) {
    const rest = trimmed.slice(7).replace(/\\/g, "/").replace(/ /g, "%20");
    if (/^[a-zA-Z]:\//.test(rest)) {
      return `file:///${rest}`;
    }
    return `file://${rest}`;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const normalized = trimmed.replace(/\\/g, "/").replace(/ /g, "%20");
    return `file:///${normalized}`;
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return `file://${trimmed.replace(/ /g, "%20")}`;
  }
  return `https://${trimmed}`;
}

export function formatDisplayUrl(rawUrl: string | null | undefined): string {
  const trimmed = (typeof rawUrl === "string" ? rawUrl : "").trim();
  if (!trimmed || trimmed === "https://" || trimmed === "http://") return "";
  if (/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const withoutScheme = trimmed.replace(/^https?:\/\//i, "");
  const slashIdx = withoutScheme.indexOf("/");
  if (slashIdx === withoutScheme.length - 1) {
    return withoutScheme.slice(0, -1);
  }
  return withoutScheme;
}

export function normalizeBrowserState(raw: unknown): BrowserState {
  const record =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    sessionId: typeof record.sessionId === "string" ? record.sessionId : null,
    url: typeof record.url === "string" ? record.url : "",
    title: typeof record.title === "string" ? record.title : "",
    screenshotBase64:
      typeof record.screenshotBase64 === "string"
        ? record.screenshotBase64
        : null,
    elements: Array.isArray(record.elements)
      ? (record.elements as BrowserState["elements"])
      : [],
    logs: Array.isArray(record.logs)
      ? (record.logs as BrowserState["logs"])
      : [],
    cursor:
      record.cursor &&
      typeof record.cursor === "object" &&
      !Array.isArray(record.cursor)
        ? (record.cursor as BrowserState["cursor"])
        : null,
    isOpen:
      typeof record.isOpen === "boolean"
        ? record.isOpen
        : Boolean(record.open),
    headless: typeof record.headless === "boolean" ? record.headless : true,
    visible: typeof record.visible === "boolean" ? record.visible : undefined,
  };
}

interface BrowserPanelProps {
  sessionId?: string;
  state: BrowserState;
  isVisible?: boolean;
  hiddenIdleMs?: number;
  onClose?: () => void;
  onStateChange: (next: BrowserState) => void;
  onAttachScreenshot?: (attachment: PromptAttachment) => void;
  onInspectElement?: (comment: BrowserElementComment) => void;
}

export default function BrowserPanel({
  sessionId,
  state,
  isVisible = true,
  hiddenIdleMs = NATIVE_BROWSER_HIDDEN_IDLE_MS,
  onClose,
  onStateChange,
  onAttachScreenshot,
  onInspectElement,
}: BrowserPanelProps) {
  const { t } = useTranslation("workspace");
  const actionLogs = Array.isArray(state.logs) ? state.logs : [];
  const useNativeWebview = isTauriEnv() && Boolean(sessionId);
  const cachedSession =
    useNativeWebview && sessionId ? nativeSessionCache.get(sessionId) : undefined;
  const [urlInput, setUrlInput] = useState(
    cachedSession?.url || state.url || "https://",
  );
  const [isUrlFocused, setIsUrlFocused] = useState(false);
  const [isPickingElement, setIsPickingElement] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);
  const [nativeOpenMap, setNativeOpenMap] = useState<Record<string, boolean>>(
    () => (sessionId && cachedSession?.open ? { [sessionId]: true } : {}),
  );
  const [cursorMode, setCursorMode] = useState<"acting" | "thinking">("acting");
  const [cursorBurstKey, setCursorBurstKey] = useState(0);
  const nativeContainerRef = useRef<HTMLDivElement | null>(null);
  const lastSentBoundsRef = useRef<{
    sessionId: string;
    x: number;
    y: number;
    width: number;
    height: number;
    visible: boolean;
  } | null>(null);
  const syncBoundsRef = useRef<((force?: boolean) => void) | null>(null);
  const scrollBusyRef = useRef(false);
  const keyQueueRef = useRef<Array<{ key: string; text?: string }>>([]);
  const keyFlushingRef = useRef(false);

  const isNativeOpen = Boolean(sessionId && nativeOpenMap[sessionId]);
  const showNativeViewport =
    useNativeWebview && (isNativeOpen || !state.screenshotBase64);

  const flushKeyQueue = async () => {
    if (keyFlushingRef.current) return;
    keyFlushingRef.current = true;
    try {
      while (keyQueueRef.current.length > 0) {
        const first = keyQueueRef.current.shift()!;
        if (first.text) {
          let merged = first.text;
          while (
            keyQueueRef.current.length > 0 &&
            keyQueueRef.current[0].text
          ) {
            merged += keyQueueRef.current.shift()!.text!;
          }
          const next = await browserSendKey(merged, merged, sessionId);
          onStateChange(next);
        } else {
          const next = await browserSendKey(first.key, undefined, sessionId);
          onStateChange(next);
        }
      }
    } catch (err) {
      setError(String(err));
    } finally {
      keyFlushingRef.current = false;
    }
  };

  useEffect(() => {
    if (!state.cursor) {
      setCursorMode("thinking");
      return;
    }
    setCursorMode("acting");
    setCursorBurstKey((k) => k + 1);
    const thinkingTimer = window.setTimeout(() => {
      setCursorMode("thinking");
    }, 1100);
    return () => {
      window.clearTimeout(thinkingTimer);
    };
  }, [
    state.cursor?.x,
    state.cursor?.y,
    state.cursor?.label,
    state.screenshotBase64,
  ]);

  useEffect(() => {
    if (state.url && !showNativeViewport) {
      setUrlInput(state.url);
    }
  }, [state.url, showNativeViewport]);

  useEffect(() => {
    if (!useNativeWebview || !sessionId) return;
    const cached = nativeSessionCache.get(sessionId);
    if (cached?.open) {
      setNativeOpenMap((prev) =>
        prev[sessionId] ? prev : { ...prev, [sessionId]: true },
      );
      if (cached.url) setUrlInput(cached.url);
    }

    let cancelled = false;
    void nativeBrowserGetUrl(sessionId)
      .then((liveUrl) => {
        if (cancelled || liveUrl === null) return;
        const cleanUrl =
          liveUrl && liveUrl !== "about:blank"
            ? liveUrl
            : cached?.url || state.url || "";
        nativeSessionCache.set(sessionId, { open: true, url: cleanUrl });
        setNativeOpenMap((prev) => ({ ...prev, [sessionId]: true }));
        if (cleanUrl) setUrlInput(cleanUrl);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [useNativeWebview, sessionId]);

  useEffect(() => {
    if (!useNativeWebview || !sessionId) return;
    const cached = nativeSessionCache.get(sessionId);
    if (cached?.reopenOnVisible || explicitlyClosedNativeSessions.has(sessionId)) {
      return;
    }
    if (state.isOpen && !state.screenshotBase64 && !isNativeOpen) {
      const url = state.url || cached?.url || "";
      nativeSessionCache.set(sessionId, { open: true, url });
      setNativeOpenMap((prev) => ({ ...prev, [sessionId]: true }));
      if (url) setUrlInput(url);
    }
  }, [
    useNativeWebview,
    sessionId,
    state.isOpen,
    state.url,
    state.screenshotBase64,
    isNativeOpen,
  ]);

  useEffect(() => {
    if (!useNativeWebview || !sessionId) return;
    let cancelled = false;
    let unlistenNav: (() => void) | undefined;
    let unlistenAgentOpen: (() => void) | undefined;
    void backendListen<{ sessionId?: string; url?: string }>(
      "native-browser-navigated",
      (event) => {
        if (cancelled) return;
        const payload = event.payload;
        if (payload?.sessionId === sessionId && payload.url) {
          setUrlInput(payload.url);
          nativeSessionCache.set(sessionId, { open: true, url: payload.url });
        }
      },
    ).then((fn) => {
      if (cancelled) fn();
      else unlistenNav = fn;
    });
    void backendListen<NativeBrowserAgentOpenPayload>(
      "native-browser-agent-open",
      (event) => {
        if (cancelled) return;
        const payload = event.payload;
        if (payload?.sessionId === sessionId) {
          explicitlyClosedNativeSessions.delete(sessionId);
          setNativeOpenMap((prev) => ({ ...prev, [sessionId]: true }));
          const nextUrl =
            payload.url && payload.url !== "about:blank"
              ? payload.url
              : nativeSessionCache.get(sessionId)?.url || "";
          nativeSessionCache.set(sessionId, { open: true, url: nextUrl });
          if (nextUrl) {
            setUrlInput(nextUrl);
          }
          // Force a bounds sync so if the WebView was just created/reparented hidden
          // while this BrowserPanel was already mounted and visible, it shows immediately.
          syncBoundsRef.current?.(true);
        }
      },
    ).then((fn) => {
      if (cancelled) fn();
      else unlistenAgentOpen = fn;
    });
    return () => {
      cancelled = true;
      unlistenNav?.();
      unlistenAgentOpen?.();
    };
  }, [useNativeWebview, sessionId]);

  useEffect(() => {
    if (!useNativeWebview || !sessionId) return;
    const handleIdleClosed = (closedSessionId: string) => {
      if (closedSessionId !== sessionId) return;
      lastSentBoundsRef.current = null;
      setNativeOpenMap((prev) =>
        prev[sessionId] ? { ...prev, [sessionId]: false } : prev,
      );
    };
    idleClosedListeners.add(handleIdleClosed);
    return () => {
      idleClosedListeners.delete(handleIdleClosed);
    };
  }, [useNativeWebview, sessionId]);

  useEffect(() => {
    if (!useNativeWebview || !sessionId || !isVisible) return;
    mountedVisibleBrowserSessions.add(sessionId);
    cancelHiddenIdleTimer(sessionId);
    return () => {
      mountedVisibleBrowserSessions.delete(sessionId);
    };
  }, [useNativeWebview, sessionId, isVisible]);

  useEffect(() => {
    if (!useNativeWebview || !sessionId) return;
    if (isVisible) {
      cancelHiddenIdleTimer(sessionId);
      const cached = nativeSessionCache.get(sessionId);
      if (cached?.reopenOnVisible && !reopeningNativeSessions.has(sessionId)) {
        const savedUrl = normalizeBrowserUrlInput(cached.url || state.url || "");
        if (!savedUrl) {
          nativeSessionCache.set(sessionId, { open: false, url: cached.url });
          return;
        }
        reopeningNativeSessions.add(sessionId);
        let cancelled = false;
        const rect = nativeContainerRef.current?.getBoundingClientRect();
        const bounds =
          rect && rect.width >= 2 && rect.height >= 2
            ? {
                x: rect.left,
                y: rect.top,
                width: rect.width,
                height: rect.height,
              }
            : { x: 0, y: 120, width: 420, height: 500 };
        void nativeBrowserOpen(sessionId, savedUrl, bounds)
          .then(() => {
            reopeningNativeSessions.delete(sessionId);
            nativeSessionCache.set(sessionId, { open: true, url: savedUrl });
            if (cancelled) return;
            setUrlInput(savedUrl);
            setNativeOpenMap((prev) => ({ ...prev, [sessionId]: true }));
          })
          .catch((err) => {
            reopeningNativeSessions.delete(sessionId);
            if (nativeSessionCache.get(sessionId)?.reopenOnVisible) {
              nativeSessionCache.set(sessionId, { open: false, url: savedUrl });
            }
            if (!cancelled) setError(String(err));
          });
        return () => {
          cancelled = true;
        };
      }
      return;
    }
    if (isNativeOpen || nativeSessionCache.get(sessionId)?.open) {
      scheduleHiddenIdleClose(sessionId, hiddenIdleMs);
    }
  }, [useNativeWebview, sessionId, isVisible, isNativeOpen, hiddenIdleMs]);

  useEffect(() => {
    if (!useNativeWebview || !sessionId || !isNativeOpen) {
      syncBoundsRef.current = null;
      return;
    }

    let rafId: number | null = null;

    const syncBounds = (force = false) => {
      const el = nativeContainerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const shouldShow = Boolean(
        isVisible &&
          !isOccludedByDomOverlay(rect) &&
          rect.width >= 2 &&
          rect.height >= 2,
      );
      const next = {
        sessionId,
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        visible: shouldShow,
      };
      const prev = lastSentBoundsRef.current;
      if (
        !force &&
        prev &&
        prev.sessionId === next.sessionId &&
        prev.visible === next.visible &&
        Math.abs(prev.x - next.x) < 0.5 &&
        Math.abs(prev.y - next.y) < 0.5 &&
        Math.abs(prev.width - next.width) < 0.5 &&
        Math.abs(prev.height - next.height) < 0.5
      ) {
        return;
      }
      lastSentBoundsRef.current = next;
      void nativeBrowserSetBounds(
        sessionId,
        {
          x: next.x,
          y: next.y,
          width: next.width,
          height: next.height,
        },
        shouldShow,
      );
    };

    const startAnimatedSync = (durationMs: number, forceFirst = false) => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      const endAt = performance.now() + durationMs;
      let first = forceFirst;
      const tick = () => {
        syncBounds(first);
        first = false;
        if (performance.now() < endAt) {
          rafId = window.requestAnimationFrame(tick);
        } else {
          rafId = null;
        }
      };
      rafId = window.requestAnimationFrame(tick);
    };

    syncBoundsRef.current = syncBounds;
    syncBounds(true);

    const handleSync = () => syncBounds(false);
    const handleCustomSync = (event: Event) => {
      const detail = (event as CustomEvent<NativeBrowserSyncEventDetail>)
        .detail;
      syncBounds(Boolean(detail?.force));
      if (detail?.animateMs && detail.animateMs > 0) {
        startAnimatedSync(detail.animateMs, false);
      }
    };

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(handleSync)
        : null;
    if (ro && nativeContainerRef.current) {
      ro.observe(nativeContainerRef.current);
      const tileEl = nativeContainerRef.current.closest(
        "[data-tile-session-id]",
      );
      if (tileEl && tileEl !== nativeContainerRef.current) {
        ro.observe(tileEl);
      }
      if (document.body) {
        ro.observe(document.body);
      }
    }
    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(handleSync)
        : null;
    mo?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "role",
        "aria-hidden",
        "data-native-browser-occlude",
        "data-state",
      ],
    });
    window.addEventListener("resize", handleSync);
    window.addEventListener("focus", handleSync);
    window.addEventListener("transitionend", handleSync);
    window.addEventListener("scroll", handleSync, {
      capture: true,
      passive: true,
    });
    window.addEventListener(NATIVE_BROWSER_SYNC_EVENT, handleCustomSync);
    document.addEventListener("visibilitychange", handleSync);

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      syncBoundsRef.current = null;
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener("resize", handleSync);
      window.removeEventListener("focus", handleSync);
      window.removeEventListener("transitionend", handleSync);
      window.removeEventListener("scroll", handleSync, true);
      window.removeEventListener(NATIVE_BROWSER_SYNC_EVENT, handleCustomSync);
      document.removeEventListener("visibilitychange", handleSync);
    };
  }, [useNativeWebview, sessionId, isNativeOpen, isVisible]);

  useEffect(() => {
    if (!useNativeWebview || !sessionId || !isNativeOpen) return;
    return () => {
      lastSentBoundsRef.current = null;
      if (nativeSessionCache.get(sessionId)?.open) {
        void nativeBrowserHide(sessionId);
        scheduleHiddenIdleClose(sessionId, hiddenIdleMs);
      }
    };
  }, [useNativeWebview, sessionId, isNativeOpen, hiddenIdleMs]);

  const runAction = async (fn: () => Promise<BrowserState>) => {
    setIsBusy(true);
    setError(null);
    try {
      const next = await fn();
      onStateChange(next);
    } catch (err) {
      setError(String(err));
    } finally {
      setIsBusy(false);
    }
  };

  const handleNavigate = (e: React.FormEvent) => {
    e.preventDefault();
    const target = normalizeBrowserUrlInput(urlInput);
    if (!target) return;
    if (useNativeWebview && sessionId) {
      setIsBusy(true);
      setError(null);
      const rect = nativeContainerRef.current?.getBoundingClientRect();
      const bounds =
        rect && rect.width >= 2 && rect.height >= 2
          ? {
              x: rect.left,
              y: rect.top,
              width: rect.width,
              height: rect.height,
            }
          : { x: 0, y: 120, width: 420, height: 500 };
      void nativeBrowserOpen(sessionId, target, bounds)
        .then(() => {
          explicitlyClosedNativeSessions.delete(sessionId);
          nativeSessionCache.set(sessionId, { open: true, url: target });
          setUrlInput(target);
          setNativeOpenMap((prev) => ({ ...prev, [sessionId]: true }));
        })
        .catch((err) => setError(String(err)))
        .finally(() => setIsBusy(false));
      return;
    }
    void runAction(() => browserOpen(target, sessionId));
  };

  const resolvedCurrentUrl = (() => {
    const clean = (val: string | null | undefined) => {
      const trimmed = (typeof val === "string" ? val : "").trim();
      return !trimmed || trimmed === "https://" || trimmed === "http://"
        ? ""
        : trimmed;
    };
    const raw = useNativeWebview
      ? clean(urlInput) || clean(state.url)
      : clean(state.url) || clean(urlInput);
    if (!raw) return "";
    return normalizeBrowserUrlInput(raw);
  })();

  const handleOpenExternal = () => {
    if (!resolvedCurrentUrl) return;
    setError(null);
    if (isTauriEnv()) {
      void openExternalBrowserUrl(resolvedCurrentUrl).catch((err) =>
        setError(String(err)),
      );
    } else {
      window.open(resolvedCurrentUrl, "_blank", "noopener,noreferrer");
    }
  };

  const handleInspectElement = () => {
    if (isPickingElement) return;
    setIsPickingElement(true);
    setError(null);
    setInfoMessage(t("browser.messages.pickElementHint"));
    void browserPickElement(sessionId)
      .then((res) => {
        setInfoMessage(null);
        if (res?.picked && res.selector) {
          onInspectElement?.({
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            tag: res.tag || "element",
            selector: res.selector,
            text: res.text || "",
            url: res.url || resolvedCurrentUrl,
            title: res.title || state.title || "",
            comment: res.comment || "",
            screenshotBase64: res.screenshotBase64,
          });
        }
      })
      .catch((err) => {
        setInfoMessage(null);
        setError(String(err));
      })
      .finally(() => setIsPickingElement(false));
  };

  const handleAddScreenshot = () => {
    setIsBusy(true);
    setError(null);
    void browserScreenshot(sessionId)
      .then((next) => {
        if (!useNativeWebview) {
          onStateChange(next);
        }
        if (next.screenshotBase64) {
          onAttachScreenshot?.({
            kind: "image",
            data: next.screenshotBase64,
            mimeType: "image/png",
            name: "browser-screenshot.png",
          });
        }
      })
      .catch((err) => setError(String(err)))
      .finally(() => setIsBusy(false));
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0 bg-background text-foreground">
      <div className="px-2 py-1.5 border-b border-border space-y-1.5">
        <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-1 min-w-0">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("browser.controls.backAria")}
            title={t("browser.controls.backTitle")}
            disabled={isBusy || (useNativeWebview && !isNativeOpen)}
            onClick={() => {
              if (useNativeWebview && sessionId) {
                void nativeBrowserNav(sessionId, "back").catch((err) =>
                  setError(String(err)),
                );
              } else {
                void runAction(() => browserBack(sessionId));
              }
            }}
            className="h-9 w-9 sm:h-7 sm:w-7 shrink-0 text-foreground/80 hover:text-foreground"
          >
            <ArrowLeft className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("browser.controls.forwardAria")}
            title={t("browser.controls.forwardTitle")}
            disabled={isBusy || (useNativeWebview && !isNativeOpen)}
            onClick={() => {
              if (useNativeWebview && sessionId) {
                void nativeBrowserNav(sessionId, "forward").catch((err) =>
                  setError(String(err)),
                );
              } else {
                void runAction(() => browserForward(sessionId));
              }
            }}
            className="h-9 w-9 sm:h-7 sm:w-7 shrink-0 text-foreground/80 hover:text-foreground"
          >
            <ArrowRight className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("browser.controls.reloadAria")}
            title={t("browser.controls.reloadTitle")}
            disabled={isBusy || (useNativeWebview && !isNativeOpen)}
            onClick={() => {
              if (useNativeWebview && sessionId) {
                void nativeBrowserNav(sessionId, "reload").catch((err) =>
                  setError(String(err)),
                );
              } else {
                void runAction(() => browserReload(sessionId));
              }
            }}
            className="h-9 w-9 sm:h-7 sm:w-7 shrink-0 text-foreground/80 hover:text-foreground"
          >
            <RotateCw className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </Button>

          <form
            onSubmit={handleNavigate}
            className="order-first sm:order-none w-full sm:w-auto sm:flex-1 flex items-center gap-1.5 min-w-0 h-9 sm:h-7 px-3 sm:px-2.5 rounded-full bg-muted/60 border border-border focus-within:border-primary/50 transition-colors"
          >
            <Globe
              className="h-3.5 w-3.5 text-muted-foreground shrink-0"
              aria-hidden="true"
            />
            <input
              aria-label={t("browser.controls.urlAria")}
              value={isUrlFocused ? urlInput : formatDisplayUrl(urlInput)}
              onFocus={(e) => {
                setIsUrlFocused(true);
                e.currentTarget.select();
              }}
              onBlur={() => setIsUrlFocused(false)}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder={t("browser.controls.urlPlaceholder")}
              className="flex-1 min-w-0 bg-transparent text-base sm:text-xs text-foreground placeholder:text-muted-foreground focus:outline-none truncate"
            />
            <button
              type="submit"
              disabled={isBusy}
              aria-label={t("browser.controls.go")}
              className="text-xs sm:text-[10px] font-medium text-muted-foreground hover:text-foreground px-2 sm:px-1.5 py-1 sm:py-0.5 rounded-full hover:bg-accent transition-colors shrink-0 disabled:opacity-40"
            >
              {t("browser.controls.go")}
            </button>
          </form>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("browser.controls.inspectElement")}
            title={t("browser.controls.inspectElement")}
            disabled={
              isBusy ||
              isPickingElement ||
              !(useNativeWebview ? isNativeOpen : state.isOpen)
            }
            onClick={handleInspectElement}
            className={
              isPickingElement
                ? "h-9 w-9 sm:h-7 sm:w-7 shrink-0 text-primary bg-primary/15 ml-auto sm:ml-0"
                : "h-9 w-9 sm:h-7 sm:w-7 shrink-0 text-foreground/80 hover:text-foreground ml-auto sm:ml-0"
            }
          >
            <MousePointerClick className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("browser.controls.addScreenshot")}
            title={t("browser.controls.addScreenshot")}
            disabled={isBusy || !(useNativeWebview ? isNativeOpen : state.isOpen)}
            onClick={handleAddScreenshot}
            className="h-9 w-9 sm:h-7 sm:w-7 shrink-0 text-foreground/80 hover:text-foreground"
          >
            <Camera className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("browser.controls.openExternal")}
            title={t("browser.controls.openExternal")}
            disabled={!resolvedCurrentUrl}
            onClick={handleOpenExternal}
            className="h-9 w-9 sm:h-7 sm:w-7 shrink-0 text-foreground/80 hover:text-foreground"
          >
            <ExternalLink className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
          </Button>

          {onClose && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("browser.controls.closeBrowser")}
              title={t("browser.controls.closeBrowser")}
              onClick={() => {
                if (useNativeWebview && sessionId) {
                  closeNativeBrowserForSession(sessionId);
                  setNativeOpenMap((prev) =>
                    prev[sessionId] ? { ...prev, [sessionId]: false } : prev,
                  );
                }
                onClose();
              }}
              className="h-9 w-9 sm:h-7 sm:w-7 shrink-0 text-foreground/80 hover:text-foreground"
            >
              <X className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
            </Button>
          )}
        </div>

        {!useNativeWebview && (
          <div className="flex items-center justify-between gap-1 pt-0.5">
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("browser.controls.scrollUpAria")}
                title={t("browser.controls.scrollUpTitle")}
                disabled={isBusy || !state.isOpen}
                onClick={() =>
                  void runAction(() => browserScroll("up", 350, sessionId))
                }
                className="h-8 w-8 sm:h-6 sm:w-6 text-foreground/80 hover:text-foreground"
              >
                <ArrowUp className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t("browser.controls.scrollDownAria")}
                title={t("browser.controls.scrollDownTitle")}
                disabled={isBusy || !state.isOpen}
                onClick={() =>
                  void runAction(() => browserScroll("down", 350, sessionId))
                }
                className="h-8 w-8 sm:h-6 sm:w-6 text-foreground/80 hover:text-foreground"
              >
                <ArrowDown className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
              </Button>
            </div>
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-label={t("browser.controls.signInAria")}
              title={t("browser.controls.signInTitle")}
              disabled={isBusy}
              onClick={() => {
                const rawTarget = (state.url || urlInput || "").trim();
                const target =
                  rawTarget && rawTarget !== "https://" ? rawTarget : undefined;
                setError(null);
                void browserManualLogin(target, sessionId)
                  .then((msg) => {
                    setInfoMessage(msg);
                    onStateChange({ ...state, isOpen: false });
                  })
                  .catch((err) => setError(String(err)));
              }}
              className="h-8 sm:h-6 px-2.5 sm:px-2 text-xs sm:text-[11px] border-border bg-muted/60 text-foreground/90 hover:bg-accent"
            >
              <LogIn className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
              {t("browser.controls.signIn")}
            </Button>
          </div>
        )}
      </div>

      {error && (
        <div className="px-2.5 py-1.5 bg-red-950/60 border-b border-red-900 text-red-200 text-[11px]">
          {error}
        </div>
      )}

      {infoMessage && (
        <div className="px-2.5 py-1.5 bg-sky-950/60 border-b border-sky-900 text-sky-200 text-[11px] flex items-start justify-between gap-2">
          <span>{infoMessage}</span>
          <button
            type="button"
            onClick={() => setInfoMessage(null)}
            className="text-sky-300 hover:text-foreground shrink-0"
          >
            ✕
          </button>
        </div>
      )}

      {showNativeViewport ? (
        <div
          ref={nativeContainerRef}
          data-testid="native-browser-host"
          className="flex-1 relative min-h-0 flex items-center justify-center p-4"
        >
          {!isNativeOpen && (
            <div className="rounded border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
              {t("browser.messages.nativeEmptyHint")}
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 overflow-auto p-2.5 space-y-2">
        {state.title && (
          <div className="text-[11px] text-muted-foreground truncate">
            {state.title}
          </div>
        )}
        {state.screenshotBase64 ? (
          <div className="space-y-1.5">
            <div
              data-testid="browser-viewport"
              tabIndex={0}
              onClick={(e) => {
                if (!state.isOpen || isBusy) return;
                e.currentTarget.focus();
                const img = e.currentTarget.querySelector("img");
                const rect = (img ?? e.currentTarget).getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return;
                const xRatio = Math.min(
                  1,
                  Math.max(0, (e.clientX - rect.left) / rect.width),
                );
                const yRatio = Math.min(
                  1,
                  Math.max(0, (e.clientY - rect.top) / rect.height),
                );
                void browserClickAt(xRatio, yRatio, sessionId)
                  .then((next) => onStateChange(next))
                  .catch((err) => setError(String(err)));
              }}
              onKeyDown={(e) => {
                if (!state.isOpen) return;
                const controlKeys = new Set([
                  "Enter",
                  "Backspace",
                  "Tab",
                  "Escape",
                  "Delete",
                  "ArrowUp",
                  "ArrowDown",
                  "ArrowLeft",
                  "ArrowRight",
                ]);
                const isPrintable =
                  e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
                if (!isPrintable && !controlKeys.has(e.key)) return;
                e.preventDefault();
                keyQueueRef.current.push({
                  key: e.key,
                  text: isPrintable ? e.key : undefined,
                });
                void flushKeyQueue();
              }}
              onWheel={(e) => {
                if (!state.isOpen || scrollBusyRef.current) return;
                e.preventDefault();
                const dir = e.deltaY >= 0 ? "down" : "up";
                const amount = Math.min(
                  800,
                  Math.max(150, Math.abs(Math.round(e.deltaY)) * 2),
                );
                scrollBusyRef.current = true;
                void browserScroll(dir, amount, sessionId)
                  .then((next) => onStateChange(next))
                  .catch((err) => setError(String(err)))
                  .finally(() => {
                    scrollBusyRef.current = false;
                  });
              }}
              className="relative w-full overflow-hidden rounded border border-border bg-black cursor-pointer focus:outline-none focus:ring-1 focus:ring-primary"
            >
              <img
                src={`data:image/png;base64,${state.screenshotBase64}`}
                alt={state.title || state.url || t("browser.messages.viewportAlt")}
                className="w-full block object-contain select-none"
                draggable={false}
              />
              {state.cursor &&
                state.cursor.viewportWidth > 0 &&
                state.cursor.viewportHeight > 0 && (
                  <div
                    data-testid="browser-agent-cursor"
                    style={{
                      left: `${(state.cursor.x / state.cursor.viewportWidth) * 100}%`,
                      top: `${(state.cursor.y / state.cursor.viewportHeight) * 100}%`,
                    }}
                    className="pointer-events-none absolute transition-[left,top] duration-200 ease-out"
                  >
                    <div className="relative w-0 h-0">
                      {cursorMode === "acting" ? (
                        <>
                          <span className="absolute -left-3 -top-3 h-7 w-7 rounded-full bg-gradient-to-br from-purple-500/45 via-indigo-500/30 to-sky-500/20 blur-[4px]" />
                          <span
                            key={`ripple-a-${cursorBurstKey}`}
                            className="helix-cursor-ripple absolute left-0 top-0 h-6 w-6 rounded-full border-2 border-violet-600 shadow-[0_0_12px_rgba(56,189,248,0.65)]"
                          />
                          <span
                            key={`ripple-b-${cursorBurstKey}`}
                            className="helix-cursor-ripple-delayed absolute left-0 top-0 h-6 w-6 rounded-full border-2 border-sky-400 shadow-[0_0_12px_rgba(124,58,237,0.55)]"
                          />
                          <svg
                            width="28"
                            height="28"
                            viewBox="0 0 24 24"
                            fill="none"
                            aria-hidden="true"
                            className="absolute -left-[3px] -top-[3px] drop-shadow-[0_2px_5px_rgba(15,23,42,0.55)]"
                          >
                            <defs>
                              <linearGradient
                                id="helixPanelCursorGrad"
                                x1="0"
                                y1="0"
                                x2="22"
                                y2="22"
                                gradientUnits="userSpaceOnUse"
                              >
                                <stop offset="0%" stopColor="#9333ea" />
                                <stop offset="52%" stopColor="#4f46e5" />
                                <stop offset="100%" stopColor="#0284c7" />
                              </linearGradient>
                            </defs>
                            <path
                              d="M4 3L19.5 11.2L12.6 13.1L10.2 20L4 3Z"
                              fill="none"
                              stroke="#0f172a"
                              strokeWidth="3.4"
                              strokeLinejoin="round"
                            />
                            <path
                              d="M4 3L19.5 11.2L12.6 13.1L10.2 20L4 3Z"
                              fill="url(#helixPanelCursorGrad)"
                              stroke="#ffffff"
                              strokeWidth="1.4"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </>
                      ) : (
                        <div
                          data-testid="browser-agent-cursor-thinking"
                          className="absolute -left-2 -top-2 grid grid-cols-2 gap-1 drop-shadow-[0_1px_4px_rgba(15,23,42,0.45)]"
                          aria-hidden="true"
                        >
                          <span className="helix-cursor-diamond h-1.5 w-1.5 rounded-[1.5px] bg-purple-500 border border-white/85" />
                          <span
                            className="helix-cursor-diamond h-1.5 w-1.5 rounded-[1.5px] bg-sky-400 border border-white/85"
                            style={{ animationDelay: "180ms" }}
                          />
                          <span
                            className="helix-cursor-diamond h-1.5 w-1.5 rounded-[1.5px] bg-indigo-500 border border-white/85"
                            style={{ animationDelay: "360ms" }}
                          />
                          <span
                            className="helix-cursor-diamond h-1.5 w-1.5 rounded-[1.5px] bg-purple-400 border border-white/85"
                            style={{ animationDelay: "540ms" }}
                          />
                        </div>
                      )}
                      <span
                        data-testid="browser-agent-cursor-label"
                        className={`absolute inline-flex items-center px-2.5 py-0.5 rounded-full bg-gradient-to-br from-slate-950/92 via-indigo-950/90 to-cyan-950/85 backdrop-blur-md text-slate-50 text-[10px] font-semibold border border-violet-400/75 whitespace-nowrap shadow-[0_4px_14px_rgba(15,23,42,0.4)] transition-all duration-200 ${
                          cursorMode === "acting"
                            ? "left-5 top-4"
                            : "left-4 -top-2.5"
                        }`}
                      >
                        {cursorMode === "acting"
                          ? state.cursor.label
                          : t("browser.messages.thinking")}
                      </span>
                    </div>
                  </div>
                )}
            </div>
            <p className="text-[10px] text-muted-foreground">
              {t("browser.messages.interactHint")}
            </p>
          </div>
        ) : (
          <div className="rounded border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            {t("browser.messages.emptyState")}
          </div>
        )}

        {actionLogs.length > 0 && (
          <details className="rounded border border-border bg-muted/30 p-2 text-[11px]">
            <summary className="cursor-pointer text-foreground/80 font-medium">
              {t("browser.messages.actionLog", { count: actionLogs.length })}
            </summary>
            <div className="mt-1.5 space-y-1 max-h-40 overflow-auto font-mono">
              {actionLogs.map((log, idx) => (
                <div key={idx} className="text-muted-foreground truncate">
                  <span className="text-muted-foreground">{log.timestamp}</span>{" "}
                  <span className="text-sky-400">[{log.action}]</span>{" "}
                  <span>{log.detail}</span>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
      )}
    </div>
  );
}
