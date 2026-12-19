import { startTransition, useCallback, useEffect, useRef, useState } from "react";
import { listen as tauriListen } from "@tauri-apps/api/event";
import {
  Bot,
  Download,
  FolderKanban,
  GripVertical,
  MessageSquarePlus,
  Plus,
  Server,
  Users,
  X,
} from "lucide-react";
import {
  createAgentConnection,
  createMessage,
  createProject,
  createSession,
  createSessionWorktree,
  deleteSession,
  disconnectSessionAcp,
  focusSessionWindow,
  getCustomThemes,
  getSession,
  getVoiceLiveConfig,
  listActiveSessions,
  listAgentConnections,
  listProjects,
  listSessionsForProject,
  listStandaloneSessions,
  openSessionWindow,
  respondAppControl,
  saveCustomThemes,
  saveVoiceLiveConfig,
  sendPrompt,
  updateProject,
  updateProjectMcpServers,
  updateProjectMemory,
  updateSessionProject,
  updateSessionTitle,
} from "./api";
import {
  backendListen,
  extractPairingParams,
  getActiveBackendId,
  getActiveRemoteBackend,
  isTauriEnv,
  pairRemoteBackend,
  removeRemoteBackend,
} from "./backend";
import type {
  AgentConnection,
  AppControlRequestEvent,
  PermissionRequestEvent,
  Project,
  Session,
  TeamworkRun,
} from "./types";
import {
  APP_CONTROL_REQUEST_EVENT,
  createDefaultAppControlDispatcher,
  SessionControlRegistry,
  type AppModalName,
  type AppShellControlContext,
  type SessionControlHandle,
} from "./appControl";
import {
  DEFAULT_APPEARANCE,
  applyThemeToDocument,
  loadAppearance,
  loadCustomThemes,
  resetAppearance,
  resolvePolarity,
  sanitizeAppearance,
  sanitizeCustomThemes,
  saveAppearance,
  saveCustomThemesToStorage,
  subscribeToSystemTheme,
  systemPrefersDark,
  type AppearanceSettings,
  type CustomTheme,
  type CustomThemeId,
} from "./themes";
import { cn } from "./lib/utils";
import { useAnimatedPresence } from "./utils/useAnimatedPresence";
import BackendSwitcherPanel from "./components/BackendSwitcherPanel";
import AppTooltipLayer from "./components/AppTooltipLayer";
import CommandPalette from "./components/CommandPalette";
import AppContextMenu from "./components/AppContextMenu";
import FileDownloadsTray from "./components/FileDownloadsTray";
import McpServerPanel from "./components/McpServerPanel";
import MemoryModal from "./components/MemoryModal";
import ProjectCreateModal, {
  type ProjectCreatePayload,
} from "./components/ProjectCreateModal";
import ProjectDetail from "./components/ProjectDetail";
import ProjectSidebar, {
  isTeamworkStatusWorking,
  type SessionActivity,
} from "./components/ProjectSidebar";
import SessionTabBar from "./components/SessionTabBar";
import SessionView from "./components/SessionView";
import { clearSessionDraft } from "./utils/sessionDrafts";
import { clearSessionScrollState } from "./utils/sessionScrollState";
import SettingsModal, { type SettingsTab } from "./components/SettingsModal";
import UsageReportModal from "./components/UsageReportModal";
import TitleBar, { type LayoutMode } from "./components/TitleBar";
import VoiceLivePill from "./components/VoiceLivePill";
import {
  applyVoiceLiveUiAction,
  VoiceLiveController,
  type VoiceLiveSnapshot,
} from "./voiceLive";
import { getPreferredMicrophoneId } from "./utils/voiceRecorder";
import { usePwaInstallPrompt } from "./pwa";
import { checkForAppUpdate, type UpdateInfo } from "./updater";
import {
  clearPersistedWorkspace,
  DEFAULT_SETTINGS,
  loadPersistedWorkspace,
  loadSettings,
  savePersistedWorkspace,
  saveSettings,
  type AppSettings,
} from "./settings";
import { Button } from "./components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./components/ui/card";
import { Input } from "./components/ui/input";

const LAST_NEW_CHAT_PROJECT_STORAGE_KEY = "helix_last_new_chat_project_id";
const LAST_NEW_CHAT_NO_PROJECT_SENTINEL = "__none__";

function readLastNewChatProjectId(): string | null {
  try {
    const raw = localStorage.getItem(LAST_NEW_CHAT_PROJECT_STORAGE_KEY);
    if (!raw || raw === LAST_NEW_CHAT_NO_PROJECT_SENTINEL) return null;
    return raw;
  } catch {
    return null;
  }
}

function writeLastNewChatProjectId(projectId: string | null) {
  try {
    localStorage.setItem(
      LAST_NEW_CHAT_PROJECT_STORAGE_KEY,
      projectId ?? LAST_NEW_CHAT_NO_PROJECT_SENTINEL,
    );
  } catch {
    // Ignore storage failures
  }
}

function App() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [sessionsByProject, setSessionsByProject] = useState<
    Record<string, Session[]>
  >({});
  const [standaloneSessions, setStandaloneSessions] = useState<Session[]>([]);
  const [ephemeralQuickChatIds, setEphemeralQuickChatIds] = useState<string[]>(
    [],
  );
  const creatingSessionRef = useRef(false);
  const lastSessionCreatedAtRef = useRef(0);
  const [isCreatingSession, setIsCreatingSession] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{
    sessionId: string;
    token: number;
  } | null>(null);
  const requestComposerFocus = (sessionId: string) => {
    setFocusRequest((prev) => ({
      sessionId,
      token: (prev?.token ?? 0) + 1,
    }));
  };
  const [agentConnections, setAgentConnections] = useState<AgentConnection[]>(
    [],
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null,
  );
  const [openSessions, setOpenSessions] = useState<Session[]>([]);
  const detachedSessionIdsRef = useRef<Set<string>>(new Set());
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(
    null,
  );
  const [layoutMode, setLayoutMode] = useState<LayoutMode>("single");
  const [sessionActivity, setSessionActivity] = useState<
    Record<string, SessionActivity>
  >({});
  const [btwDrafts, setBtwDrafts] = useState<
    Record<
      string,
      {
        quote?: string;
        parentTitle?: string;
        parentContext?: string;
        initialTeamwork?: boolean;
      }
    >
  >({});

  const [showBackends, setShowBackends] = useState(false);
  const [showPalette, setShowPalette] = useState(false);
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [pendingNewProjectForSessionId, setPendingNewProjectForSessionId] =
    useState<string | null>(null);
  const [showMcpServers, setShowMcpServers] = useState(false);
  const [showMemory, setShowMemory] = useState(false);
  const [showUsageReport, setShowUsageReport] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] =
    useState<SettingsTab>("chat");
  const openSettings = (tab: SettingsTab = "chat") => {
    setSettingsInitialTab(tab);
    setShowSettings(true);
  };
  const [availableUpdate, setAvailableUpdate] = useState<UpdateInfo | null>(
    null,
  );
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [isInstallingUpdate, setIsInstallingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(max-width: 767px)").matches;
  });
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => !isMobile);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const sidebarPresence = useAnimatedPresence(sidebarOpen, 400);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    if (typeof window === "undefined") return 288;
    const saved = Number(localStorage.getItem("helix_sidebar_width"));
    return Number.isFinite(saved) && saved >= 200 && saved <= 480 ? saved : 288;
  });
  const tilesContainerRef = useRef<HTMLDivElement>(null);
  const [splitColRatio, setSplitColRatio] = useState<number>(() => {
    if (typeof window === "undefined") return 50;
    const saved = Number(localStorage.getItem("helix_split_col_ratio"));
    return Number.isFinite(saved) && saved >= 20 && saved <= 80 ? saved : 50;
  });
  const [splitRowRatio, setSplitRowRatio] = useState<number>(() => {
    if (typeof window === "undefined") return 50;
    const saved = Number(localStorage.getItem("helix_split_row_ratio"));
    return Number.isFinite(saved) && saved >= 20 && saved <= 80 ? saved : 50;
  });
  const [customThemes, setCustomThemes] = useState<CustomTheme[]>(() =>
    loadCustomThemes(),
  );
  const [appearance, setAppearance] = useState<AppearanceSettings>(() =>
    loadAppearance(),
  );
  const [systemPrefersDarkState, setSystemPrefersDarkState] =
    useState<boolean>(() => systemPrefersDark());
  const darkMode =
    resolvePolarity(appearance, systemPrefersDarkState) === "dark";
  const updateAppearance = useCallback((patch: Partial<AppearanceSettings>) => {
    setAppearance((prev) => ({ ...prev, ...patch }));
  }, []);
  const setDarkMode = useCallback(
    (dark: boolean) => {
      setAppearance((prev) => ({ ...prev, colorMode: dark ? "dark" : "light" }));
    },
    [],
  );
  const [activeBackendId, setActiveBackendState] = useState<string>(() =>
    getActiveBackendId(),
  );

  // Web pairing state when running in a browser with no paired remote backend
  const [pairCode, setPairCode] = useState("");
  const [pairDeviceName, setPairDeviceName] = useState("Mobile / Web Browser");
  const [pairError, setPairError] = useState<string | null>(null);
  const [isPairing, setIsPairing] = useState(false);
  const autoPairAttemptedRef = useRef(false);

  // Must run unconditionally before the needsWebPairing early return below:
  // hook order must not change across pairing transitions (React error #310).
  const { canInstall: canInstallPwa, promptInstall: promptPwaInstall } =
    usePwaInstallPrompt();

  const needsWebPairing = !isTauriEnv() && !getActiveRemoteBackend();

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(max-width: 767px)");
    const update = (matches: boolean) => {
      setIsMobile(matches);
      if (matches) {
        setSidebarOpen(false);
      }
    };
    const handler = (e: MediaQueryListEvent) => update(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  useEffect(() => {
    if (isTauriEnv() || autoPairAttemptedRef.current) return;
    const params = extractPairingParams(window.location.search);
    if (!params) return;
    autoPairAttemptedRef.current = true;
    setPairCode(params.code);
    window.history.replaceState({}, "", window.location.pathname);
    setPairError(null);
    setIsPairing(true);
    pairRemoteBackend(
      params.url || window.location.origin,
      params.code,
      pairDeviceName,
    )
      .then(() => {
        setPairCode("");
        setActiveBackendState(getActiveBackendId());
      })
      .catch((err) => {
        setPairError(String(err));
      })
      .finally(() => {
        setIsPairing(false);
      });
  }, [needsWebPairing]);

  useEffect(() => {
    if (typeof window === "undefined" || isTauriEnv()) return;
    const onAuthExpired = (event: Event) => {
      const detail = (event as CustomEvent<{ backendId?: string }>).detail;
      const targetId = detail?.backendId || getActiveBackendId();
      if (targetId && targetId !== "local") {
        removeRemoteBackend(targetId);
      }
      setPairError(
        "Session expired or server database changed (401). Please re-pair this browser with a fresh pairing code.",
      );
      setActiveBackendState(getActiveBackendId());
    };
    window.addEventListener("helix-remote-auth-expired", onAuthExpired);
    return () =>
      window.removeEventListener("helix-remote-auth-expired", onAuthExpired);
  }, []);

  useEffect(() => {
    localStorage.setItem("helix_sidebar_width", String(sidebarWidth));
  }, [sidebarWidth]);

  useEffect(() => {
    localStorage.setItem("helix_split_col_ratio", String(splitColRatio));
  }, [splitColRatio]);

  useEffect(() => {
    localStorage.setItem("helix_split_row_ratio", String(splitRowRatio));
  }, [splitRowRatio]);

  const [draggedTileId, setDraggedTileId] = useState<string | null>(null);
  const [dragOverTileId, setDragOverTileId] = useState<string | null>(null);
  const [tileDragCursor, setTileDragCursor] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const dragOverTileIdRef = useRef<string | null>(null);
  const pendingTileDragRef = useRef<{
    sessionId: string;
    title: string;
    startX: number;
    startY: number;
    hasButtons?: boolean;
  } | null>(null);

  const sidebarResizeActiveRef = useRef(false);

  const startSidebarResize = (
    e: React.PointerEvent<HTMLDivElement> | React.MouseEvent<HTMLDivElement>,
  ) => {
    if (sidebarResizeActiveRef.current) return;
    if ("pointerType" in e) {
      if (e.button !== 0 && e.pointerType === "mouse") return;
    } else if (e.button !== 0) {
      return;
    }
    e.preventDefault();
    sidebarResizeActiveRef.current = true;
    setIsResizingSidebar(true);
    const isPointer = "pointerId" in e;
    const target = e.currentTarget;
    const pointerId = isPointer ? e.pointerId : null;
    if (isPointer && pointerId !== null) {
      try {
        target.setPointerCapture(pointerId);
      } catch {
        // Ignore if pointer capture is unavailable (e.g. synthetic events in tests)
      }
    }
    const startX = e.clientX;
    const startWidth = sidebarWidth;
    const onMove = (ev: PointerEvent | MouseEvent) => {
      const next = Math.min(480, Math.max(200, startWidth + (ev.clientX - startX)));
      setSidebarWidth(next);
    };
    const onEnd = () => {
      sidebarResizeActiveRef.current = false;
      setIsResizingSidebar(false);
      if (isPointer && pointerId !== null) {
        try {
          if (target.hasPointerCapture?.(pointerId)) {
            target.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release errors
        }
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onEnd);
    };
    if (isPointer) {
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    } else {
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onEnd);
    }
  };

  const startSplitColResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startRatio = splitColRatio;
    const rect = tilesContainerRef.current?.getBoundingClientRect();
    const totalWidth = rect && rect.width > 0 ? rect.width : 1000;
    const onMove = (ev: MouseEvent) => {
      const deltaPct = ((ev.clientX - startX) / totalWidth) * 100;
      setSplitColRatio(Math.min(80, Math.max(20, startRatio + deltaPct)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const startSplitRowResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startRatio = splitRowRatio;
    const rect = tilesContainerRef.current?.getBoundingClientRect();
    const totalHeight = rect && rect.height > 0 ? rect.height : 800;
    const onMove = (ev: MouseEvent) => {
      const deltaPct = ((ev.clientY - startY) / totalHeight) * 100;
      setSplitRowRatio(Math.min(80, Math.max(20, startRatio + deltaPct)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const handleSaveCustomTheme = useCallback(
    (theme: CustomTheme) => {
      setCustomThemes((prev) => {
        const exists = prev.some((t) => t.id === theme.id);
        const updated = exists
          ? prev.map((t) => (t.id === theme.id ? theme : t))
          : [...prev, theme];
        const sanitized = saveCustomThemesToStorage(updated);
        if (!needsWebPairing) {
          saveCustomThemes(sanitized).catch(() => {});
        }
        return sanitized;
      });
    },
    [needsWebPairing],
  );

  const handleDeleteCustomTheme = useCallback(
    (id: CustomThemeId) => {
      setCustomThemes((prev) => {
        const next = saveCustomThemesToStorage(prev.filter((t) => t.id !== id));
        if (!needsWebPairing) {
          saveCustomThemes(next).catch(() => {});
        }
        return next;
      });
      setAppearance((prev) => {
        const nextDark =
          prev.darkPreset === id ? DEFAULT_APPEARANCE.darkPreset : prev.darkPreset;
        const nextLight =
          prev.lightPreset === id ? DEFAULT_APPEARANCE.lightPreset : prev.lightPreset;
        if (nextDark === prev.darkPreset && nextLight === prev.lightPreset) {
          return prev;
        }
        return { ...prev, darkPreset: nextDark, lightPreset: nextLight };
      });
    },
    [needsWebPairing],
  );

  useEffect(() => {
    applyThemeToDocument(appearance, {
      prefersDark: systemPrefersDarkState,
      customThemes,
    });
    saveAppearance(appearance);
  }, [appearance, systemPrefersDarkState, customThemes]);

  useEffect(() => {
    if (needsWebPairing) return;
    let cancelled = false;
    getCustomThemes()
      .then((remote) => {
        if (cancelled) return;
        const sanitizedRemote = sanitizeCustomThemes(remote);
        if (sanitizedRemote.length > 0) {
          saveCustomThemesToStorage(sanitizedRemote);
          setCustomThemes(sanitizedRemote);
          setAppearance((prev) => sanitizeAppearance(prev, sanitizedRemote) ?? prev);
        } else {
          const local = loadCustomThemes();
          if (local.length > 0) {
            saveCustomThemes(local).catch(() => {});
          }
        }
      })
      .catch(() => {
        // Offline / unsupported backend — localStorage cache remains authoritative
      });
    return () => {
      cancelled = true;
    };
  }, [activeBackendId, needsWebPairing]);

  useEffect(() => {
    return subscribeToSystemTheme((prefersDark) =>
      setSystemPrefersDarkState(prefersDark),
    );
  }, []);

  useEffect(() => {
    saveSettings(settings);
  }, [settings]);

  const hasRestoredWorkspaceRef = useRef(false);
  const rememberOpenSessionsRef = useRef(settings.rememberOpenSessions);
  rememberOpenSessionsRef.current = settings.rememberOpenSessions;

  useEffect(() => {
    if (needsWebPairing || !hasRestoredWorkspaceRef.current) return;
    if (!settings.rememberOpenSessions) {
      clearPersistedWorkspace(activeBackendId);
      return;
    }
    savePersistedWorkspace(activeBackendId, {
      openSessionIds: openSessions.map((s) => s.id),
      focusedSessionId,
      layoutMode,
    });
  }, [
    openSessions,
    focusedSessionId,
    layoutMode,
    settings.rememberOpenSessions,
    activeBackendId,
    needsWebPairing,
  ]);

  useEffect(() => {
    if (!isTauriEnv()) return;
    let active = true;
    checkForAppUpdate()
      .then((info) => {
        if (active && info) setAvailableUpdate(info);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const handleCheckForUpdates = async () => {
    const info = await checkForAppUpdate();
    if (info) {
      setAvailableUpdate(info);
      setUpdateBannerDismissed(false);
    }
    return info;
  };

  const handleQuitApp = () => {
    void import("@tauri-apps/plugin-process")
      .then(({ exit }) => exit(0))
      .catch(() => {});
  };

  const handleInstallUpdate = () => {
    if (!availableUpdate || isInstallingUpdate) return;
    setIsInstallingUpdate(true);
    setUpdateError(null);
    setUpdateProgress(null);
    availableUpdate
      .install((pct) => setUpdateProgress(pct))
      .catch((err) => {
        setUpdateError(String(err));
        setIsInstallingUpdate(false);
      });
  };

  const quickChatShortcutRef = useRef<() => void>(() => {});
  const teamworkShortcutRef = useRef<() => void>(() => {});

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowPalette((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.key === ",") {
        e.preventDefault();
        setShowSettings((v) => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        if (e.repeat) return;
        if (e.shiftKey) {
          teamworkShortcutRef.current();
        } else {
          quickChatShortcutRef.current();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    hasRestoredWorkspaceRef.current = false;
    if (!needsWebPairing) {
      loadProjects();
    } else {
      setProjects([]);
      setSessionsByProject({});
      setStandaloneSessions([]);
      setEphemeralQuickChatIds([]);
    }
  }, [activeBackendId, needsWebPairing]);

  const markQuickChatActive = (sessionId: string) => {
    setEphemeralQuickChatIds((prev) =>
      prev.includes(sessionId) ? prev.filter((id) => id !== sessionId) : prev,
    );
  };

  const discardEphemeralQuickChats = (sessionIds: string[]) => {
    const doomed = sessionIds.filter((id) =>
      ephemeralQuickChatIds.includes(id),
    );
    if (doomed.length === 0) return;
    const doomedSet = new Set(doomed);
    setEphemeralQuickChatIds((prev) =>
      prev.filter((id) => !doomedSet.has(id)),
    );
    setStandaloneSessions((prev) => prev.filter((s) => !doomedSet.has(s.id)));
    setSessionsByProject((prev) => {
      let changed = false;
      const next: Record<string, Session[]> = {};
      for (const [pid, list] of Object.entries(prev)) {
        const filtered = list.filter((s) => !doomedSet.has(s.id));
        if (filtered.length !== list.length) changed = true;
        next[pid] = filtered;
      }
      return changed ? next : prev;
    });
    for (const id of doomed) {
      void deleteSession(id).catch(() => {});
    }
  };

  const handleSessionUpdated = (updated: Session) => {
    setOpenSessions((prev) =>
      prev.map((item) => (item.id === updated.id ? updated : item)),
    );
    const lowerTitle = updated.title.trim().toLowerCase();
    if (
      lowerTitle !== "quick chat" &&
      lowerTitle !== "new chat" &&
      lowerTitle !== "team session"
    ) {
      markQuickChatActive(updated.id);
    }
    if (updated.project_id) {
      const pid = updated.project_id;
      setStandaloneSessions((prev) => prev.filter((item) => item.id !== updated.id));
      setSessionsByProject((prev) => {
        const next: Record<string, Session[]> = {};
        for (const [existingPid, list] of Object.entries(prev)) {
          if (existingPid === pid) continue;
          next[existingPid] = list.filter((item) => item.id !== updated.id);
        }
        const current = prev[pid] ?? [];
        next[pid] = current.some((item) => item.id === updated.id)
          ? current.map((item) => (item.id === updated.id ? updated : item))
          : [updated, ...current];
        return next;
      });
    } else {
      setSessionsByProject((prev) => {
        let changed = false;
        const next: Record<string, Session[]> = {};
        for (const [existingPid, list] of Object.entries(prev)) {
          const filtered = list.filter((item) => item.id !== updated.id);
          if (filtered.length !== list.length) changed = true;
          next[existingPid] = filtered;
        }
        return changed ? next : prev;
      });
      setStandaloneSessions((prev) =>
        prev.some((item) => item.id === updated.id)
          ? prev.map((item) => (item.id === updated.id ? updated : item))
          : [updated, ...prev],
      );
    }
  };

  const touchSessionTimestamp = (sessionId: string) => {
    const nowIso = new Date().toISOString();
    setOpenSessions((prev) =>
      prev.some((item) => item.id === sessionId)
        ? prev.map((item) =>
            item.id === sessionId ? { ...item, updated_at: nowIso } : item,
          )
        : prev,
    );
    setStandaloneSessions((prev) =>
      prev.some((item) => item.id === sessionId)
        ? prev.map((item) =>
            item.id === sessionId ? { ...item, updated_at: nowIso } : item,
          )
        : prev,
    );
    setSessionsByProject((prev) => {
      let changed = false;
      const next: Record<string, Session[]> = {};
      for (const [pid, list] of Object.entries(prev)) {
        if (list.some((item) => item.id === sessionId)) {
          changed = true;
          next[pid] = list.map((item) =>
            item.id === sessionId ? { ...item, updated_at: nowIso } : item,
          );
        } else {
          next[pid] = list;
        }
      }
      return changed ? next : prev;
    });
  };

  useEffect(() => {
    if (needsWebPairing) return;
    let active = true;
    const touchedInFlightTurns = new Set<string>();
    const unlisteners: Array<() => void> = [];
    const register = (promise: Promise<() => void>) => {
      promise
        .then((fn) => {
          if (!active) {
            fn();
          } else {
            unlisteners.push(fn);
          }
        })
        .catch(() => {});
    };

    register(
      backendListen<Session>("session-updated", (event) => {
        handleSessionUpdated(event.payload);
      }),
    );

    register(
      backendListen<{
        session_id?: string;
        type?: string;
        subagent?: { status?: string };
      }>("prompt-update", (event) => {
        const payload = event.payload;
        if (!payload?.session_id) return;
        const sessionId = payload.session_id;
        const subagentStatus = (payload.subagent?.status ?? "").toLowerCase();
        const isTerminalSubagentUpdate =
          payload.type === "subagentUpdate" &&
          subagentStatus !== "" &&
          subagentStatus !== "running" &&
          subagentStatus !== "pending" &&
          subagentStatus !== "in_progress";
        const startsOrStreams =
          payload.type === "delta" ||
          payload.type === "thoughtDelta" ||
          payload.type === "toolCall" ||
          payload.type === "plan" ||
          (payload.type === "subagentUpdate" &&
            subagentStatus === "running");
        const ends =
          payload.type === "stop" ||
          payload.type === "error" ||
          (isTerminalSubagentUpdate && !touchedInFlightTurns.has(sessionId));
        if (payload.type === "compactionUpdate") {
          touchSessionTimestamp(sessionId);
        }
        if (!startsOrStreams && !ends) return;

        if (startsOrStreams && !touchedInFlightTurns.has(sessionId)) {
          touchedInFlightTurns.add(sessionId);
          touchSessionTimestamp(sessionId);
        } else if (ends) {
          touchedInFlightTurns.delete(sessionId);
          touchSessionTimestamp(sessionId);
        }

        setSessionActivity((prev) => {
          const existing = prev[sessionId];
          const nextPromptLoading = startsOrStreams;
          const nextTeamworkRunning = Boolean(existing?.isTeamworkRunning);
          return {
            ...prev,
            [sessionId]: {
              hasPendingPermission: existing?.hasPendingPermission ?? false,
              mode: existing?.mode,
              model: existing?.model,
              isPromptLoading: nextPromptLoading,
              isTeamworkRunning: existing?.isTeamworkRunning,
              isLoading: nextPromptLoading || nextTeamworkRunning,
            },
          };
        });
      }),
    );

    register(
      backendListen<TeamworkRun>("teamwork:run_updated", (event) => {
        const run = event.payload;
        if (!run?.session_id) return;
        touchSessionTimestamp(run.session_id);
        const working = isTeamworkStatusWorking(run.status);
        setSessionActivity((prev) => {
          const existing = prev[run.session_id];
          const nextPromptLoading = Boolean(existing?.isPromptLoading);
          return {
            ...prev,
            [run.session_id]: {
              hasPendingPermission: existing?.hasPendingPermission ?? false,
              mode: existing?.mode,
              model: existing?.model,
              isPromptLoading: existing?.isPromptLoading,
              isTeamworkRunning: working,
              isLoading: nextPromptLoading || working,
            },
          };
        });
      }),
    );

    register(
      backendListen<PermissionRequestEvent>(
        "acp-permission-request",
        (event) => {
          const payload = event.payload;
          if (!payload) return;
          const targetIds = [payload.parentSessionId, payload.sessionId].filter(
            (id): id is string => Boolean(id),
          );
          if (targetIds.length === 0) return;
          setSessionActivity((prev) => {
            const next = { ...prev };
            for (const id of targetIds) {
              const existing = next[id];
              next[id] = {
                isLoading: existing?.isLoading ?? false,
                isPromptLoading: existing?.isPromptLoading,
                isTeamworkRunning: existing?.isTeamworkRunning,
                mode: existing?.mode,
                model: existing?.model,
                hasPendingPermission: true,
              };
            }
            return next;
          });
        },
      ),
    );

    const syncActiveSessions = async () => {
      try {
        const summary = await listActiveSessions?.();
        if (!active || !summary) return;
        const promptSet = new Set(summary.promptSessionIds ?? []);
        const teamworkSet = new Set(summary.teamworkSessionIds ?? []);
        const permSet = new Set(summary.pendingPermissionSessionIds ?? []);
        setSessionActivity((prev) => {
          const next: Record<string, SessionActivity> = {};
          const allIds = new Set([
            ...Object.keys(prev),
            ...promptSet,
            ...teamworkSet,
            ...permSet,
          ]);
          for (const id of allIds) {
            const existing = prev[id];
            const isPromptLoading = promptSet.has(id);
            const isTeamworkRunning = teamworkSet.has(id);
            const isLoading = isPromptLoading || isTeamworkRunning;
            const hasPendingPermission = summary.pendingPermissionSessionIds
              ? permSet.has(id)
              : (existing?.hasPendingPermission ?? false);
            if (
              !isLoading &&
              !hasPendingPermission &&
              !existing?.mode &&
              !existing?.model
            ) {
              continue;
            }
            next[id] = {
              hasPendingPermission,
              mode: existing?.mode,
              model: existing?.model,
              isPromptLoading,
              isTeamworkRunning,
              isLoading,
            };
          }
          return next;
        });
      } catch {
        // ignore if unsupported or offline
      }
    };

    void syncActiveSessions();

    register(
      backendListen("ws-connected", () => {
        void syncActiveSessions();
      }),
    );

    register(
      backendListen("ws-reconnected", () => {
        void syncActiveSessions();
      }),
    );

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [activeBackendId, needsWebPairing]);

  const loadProjects = async () => {
    try {
      const data = await listProjects();
      setProjects(data);
      const entries = await Promise.all(
        data.map(async (p) => {
          try {
            const list = await listSessionsForProject(p.id);
            return [p.id, list] as const;
          } catch {
            return [p.id, []] as const;
          }
        }),
      );
      const projectSessionMap: Record<string, Session[]> =
        Object.fromEntries(entries);
      setSessionsByProject(projectSessionMap);
      let standaloneList: Session[] = [];
      try {
        standaloneList = await listStandaloneSessions();
        setStandaloneSessions(standaloneList);
      } catch {
        setStandaloneSessions([]);
      setEphemeralQuickChatIds([]);
      }
      if (!hasRestoredWorkspaceRef.current) {
        hasRestoredWorkspaceRef.current = true;
        if (rememberOpenSessionsRef.current) {
          const saved = loadPersistedWorkspace(activeBackendId);
          if (saved && saved.openSessionIds.length > 0) {
            const sessionMap = new Map<string, Session>();
            for (const list of Object.values(projectSessionMap)) {
              for (const s of list) sessionMap.set(s.id, s);
            }
            for (const s of standaloneList) {
              sessionMap.set(s.id, s);
            }
            const restored = saved.openSessionIds
              .map((id) => sessionMap.get(id))
              .filter((s): s is Session => Boolean(s));
            if (restored.length > 0) {
              setOpenSessions(restored);
              const focused =
                restored.find((s) => s.id === saved.focusedSessionId) ??
                restored[0];
              setFocusedSessionId(focused.id);
              setSelectedProjectId(focused.project_id);
              setLayoutMode(
                restored.length <= 1 ? "single" : saved.layoutMode,
              );
            }
          }
        }
      }
      try {
        const agents = await listAgentConnections();
        setAgentConnections(agents);
      } catch {
        setAgentConnections([]);
      }
    } catch (err) {
      console.error("Failed to load projects:", err);
      setProjects([]);
    }
  };

  const refreshProjectSessions = async (projectId: string) => {
    try {
      const list = await listSessionsForProject(projectId);
      setSessionsByProject((prev) => ({ ...prev, [projectId]: list }));
      setOpenSessions((prev) =>
        prev
          .filter((s) => s.project_id !== projectId || list.some((n) => n.id === s.id))
          .map((s) => list.find((n) => n.id === s.id) ?? s),
      );
    } catch {
      // ignore
    }
  };

  const handleWebPair = async (e: React.FormEvent) => {
    e.preventDefault();
    setPairError(null);
    if (!pairCode.trim()) {
      setPairError("Pairing code is required.");
      return;
    }
    setIsPairing(true);
    try {
      await pairRemoteBackend(
        window.location.origin,
        pairCode,
        pairDeviceName,
      );
      setPairCode("");
      setActiveBackendState(getActiveBackendId());
    } catch (err) {
      setPairError(String(err));
    } finally {
      setIsPairing(false);
    }
  };

  const handleCreateProject = async (
    name: string,
    description: string,
    workingDir: string,
  ) => {
    const project = await createProject(name, description, "", workingDir);
    await loadProjects();
    setSelectedProjectId(project.id);
    setFocusedSessionId(null);
  };

  const handleCreateProjectFromModal = async (
    payload: ProjectCreatePayload,
  ) => {
    const created = await createProject(
      payload.name,
      payload.description,
      payload.instructions,
      payload.workingDir,
    );
    if (
      payload.defaultAgentConnectionId !== null ||
      Object.keys(payload.defaultConfigOptions).length > 0 ||
      payload.permissionPolicy !== "ask"
    ) {
      await updateProject(
        created.id,
        payload.name,
        payload.description,
        payload.instructions,
        payload.workingDir,
        payload.defaultAgentConnectionId,
        JSON.stringify(payload.defaultConfigOptions),
        payload.permissionPolicy,
      );
    }
    if (payload.enabledMcpServerIds.length > 0) {
      await updateProjectMcpServers(created.id, payload.enabledMcpServerIds);
    }
    if (payload.memoryProvider || payload.memoryBankId) {
      await updateProjectMemory(
        created.id,
        payload.memoryProvider,
        payload.memoryBankId,
      );
    }
    await loadProjects();
    const targetSessionId = pendingNewProjectForSessionId;
    setPendingNewProjectForSessionId(null);
    setShowCreateProject(false);
    if (targetSessionId) {
      await handleChangeSessionProject(targetSessionId, created.id, {
        applyDefaultAgent: true,
      });
      return;
    }
    setSelectedProjectId(created.id);
    setFocusedSessionId(null);
  };

  const SESSION_CREATE_COOLDOWN_MS = 400;

  const runGuardedSessionCreate = async (
    action: () => Promise<void>,
  ): Promise<void> => {
    const now = Date.now();
    if (
      creatingSessionRef.current ||
      now - lastSessionCreatedAtRef.current < SESSION_CREATE_COOLDOWN_MS
    ) {
      return;
    }
    creatingSessionRef.current = true;
    setIsCreatingSession(true);
    try {
      await action();
      lastSessionCreatedAtRef.current = Date.now();
    } finally {
      creatingSessionRef.current = false;
      setIsCreatingSession(false);
    }
  };

  const handleStartProjectTeamwork = async (
    projectId: string,
    initialPrompt?: string,
  ) => {
    await runGuardedSessionCreate(async () => {
      try {
        const project = projects.find((p) => p.id === projectId);
        const created = await createSession(
          projectId,
          initialPrompt ? initialPrompt : "Team session",
          project?.default_agent_connection_id ?? undefined,
        );
        setBtwDrafts((prev) => ({
          ...prev,
          [created.id]: { initialTeamwork: true },
        }));
        await refreshProjectSessions(projectId);
        openSession(created, "focus");
      } catch (err) {
        console.error("Failed to create project team session:", err);
      }
    });
  };

  const handleProjectUpdated = (updated: Project) => {
    setProjects((prev) =>
      prev.map((p) => (p.id === updated.id ? updated : p)),
    );
  };

  const handleProjectDeleted = (id: string) => {
    setProjects((prev) => prev.filter((p) => p.id !== id));
    setOpenSessions((prev) => prev.filter((s) => s.project_id !== id));
    if (selectedProjectId === id) {
      setSelectedProjectId(null);
      setFocusedSessionId(null);
    }
  };

  const handleDelegateToAgent = async (
    parentSession: Session,
    opts: { agentConnectionId: string; prompt: string; useWorktree: boolean },
  ) => {
    const words = opts.prompt.trim().split(/\s+/).slice(0, 5).join(" ");
    const shortTitle =
      words.length > 40 ? `${words.slice(0, 39)}…` : words || "Delegated task";
    let child = await createSession(
      parentSession.project_id,
      shortTitle,
      opts.agentConnectionId,
    );
    if (opts.useWorktree) {
      child = await createSessionWorktree(child.id);
    }
    if (parentSession.project_id) {
      await refreshProjectSessions(parentSession.project_id);
    } else {
      await loadProjects();
    }
    openSession(child, "tile");
    await createMessage(child.id, "user", opts.prompt);
    void sendPrompt(child.id, opts.prompt).catch(() => {});
  };

  const handleBtwQuestion = async (
    parentSession: Session,
    opts: {
      question: string;
      agentConnectionId: string | null;
      context?: string;
      quote?: string;
    },
  ) => {
    const question = opts.question.trim();
    const quote = opts.quote?.trim() ?? "";
    const titleSource = question || quote;
    const words = titleSource.split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
    const shortTitle = words
      ? `BTW: ${words.length > 36 ? `${words.slice(0, 35)}…` : words}`
      : "BTW: Side question";
    const agentId =
      opts.agentConnectionId ?? parentSession.agent_connection_id ?? undefined;
    const child = await createSession(
      parentSession.project_id,
      shortTitle,
      agentId,
    );
    if (question) {
      await createMessage(child.id, "user", question);
    }
    if (parentSession.project_id) {
      await refreshProjectSessions(parentSession.project_id);
    } else {
      try {
        const standalone = await listStandaloneSessions();
        setStandaloneSessions(standalone);
      } catch {
        setStandaloneSessions((prev) => [child, ...prev]);
      }
    }
    if (!question && quote) {
      setBtwDrafts((prev) => ({
        ...prev,
        [child.id]: {
          quote,
          parentTitle: parentSession.title,
          parentContext: opts.context?.trim() || undefined,
        },
      }));
      openSession(child, "tile");
      return;
    }
    openSession(child, "tile");
    if (question) {
      const promptToSend = opts.context?.trim()
        ? `Context from the parent conversation "${parentSession.title}" (read-only background for this side question):\n\n${opts.context.trim()}\n\nSide question:\n${question}`
        : question;
      void sendPrompt(child.id, promptToSend).catch(() => {});
    }
  };

  const reorderSessions = (fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex) return;
    setOpenSessions((prev) => {
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prev.length ||
        toIndex >= prev.length
      ) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      return next;
    });
  };

  const swapSessions = (sourceId: string, targetId: string) => {
    if (sourceId === targetId) return;
    setOpenSessions((prev) => {
      const fromIdx = prev.findIndex((s) => s.id === sourceId);
      const toIdx = prev.findIndex((s) => s.id === targetId);
      if (fromIdx === -1 || toIdx === -1) return prev;
      const next = [...prev];
      const temp = next[fromIdx];
      next[fromIdx] = next[toIdx];
      next[toIdx] = temp;
      return next;
    });
  };

  const handleTileHeaderPointerDown = (
    sess: Session,
    e: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (e.button !== 0 || visibleSessions.length <= 1) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, [role="menu"]')) return;
    pendingTileDragRef.current = {
      sessionId: sess.id,
      title: sess.title,
      startX: e.clientX,
      startY: e.clientY,
      hasButtons: (e.buttons & 1) !== 0,
    };
  };

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      const pending = pendingTileDragRef.current;
      let activeId = draggedTileId;

      if ((pending || activeId) && pending?.hasButtons && (e.buttons & 1) === 0) {
        handlePointerEnd();
        return;
      }

      if (pending && !activeId) {
        const dx = e.clientX - pending.startX;
        const dy = e.clientY - pending.startY;
        if (Math.hypot(dx, dy) <= 5) return;
        activeId = pending.sessionId;
        dragOverTileIdRef.current = pending.sessionId;
        setDraggedTileId(pending.sessionId);
        setDragOverTileId(pending.sessionId);
        setTileDragCursor({ x: e.clientX, y: e.clientY });
      } else if (activeId) {
        setTileDragCursor({ x: e.clientX, y: e.clientY });
      }

      if (!activeId) return;
      const container = tilesContainerRef.current;
      if (!container) return;
      const tileEls = Array.from(
        container.querySelectorAll<HTMLElement>("[data-tile-session-id]"),
      );
      let matchedId: string | null = null;
      for (const el of tileEls) {
        const idAttr = el.getAttribute("data-tile-session-id");
        if (!idAttr) continue;
        const rect = el.getBoundingClientRect();
        if (
          e.clientX >= rect.left &&
          e.clientX <= rect.right &&
          e.clientY >= rect.top &&
          e.clientY <= rect.bottom
        ) {
          matchedId = idAttr;
          break;
        }
      }
      if (matchedId) {
        dragOverTileIdRef.current = matchedId;
        setDragOverTileId(matchedId);
      }
    };

    const handlePointerEnd = () => {
      const activeId = draggedTileId;
      const targetId = dragOverTileIdRef.current;
      if (activeId && targetId && targetId !== activeId) {
        swapSessions(activeId, targetId);
        setFocusedSessionId(activeId);
      }
      pendingTileDragRef.current = null;
      dragOverTileIdRef.current = null;
      setDraggedTileId(null);
      setDragOverTileId(null);
      setTileDragCursor(null);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("mouseup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    window.addEventListener("blur", handlePointerEnd);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("mouseup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
      window.removeEventListener("blur", handlePointerEnd);
    };
  }, [draggedTileId]);

  useEffect(() => {
    if (!draggedTileId) return;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = "grabbing";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
    };
  }, [draggedTileId]);

  const openSessionInMainWindow = (session: Session, mode: "focus" | "tile") => {
    startTransition(() => {
      setSelectedProjectId(session.project_id);
      setOpenSessions((prev) => {
        const exists = prev.some((s) => s.id === session.id);
        const next = exists ? prev : [...prev, session];
        if (mode === "tile") {
          if (next.length === 2 && layoutMode === "single") {
            setLayoutMode("split");
          } else if (next.length >= 3 && layoutMode !== "grid") {
            setLayoutMode("grid");
          }
        }
        return next;
      });
      setFocusedSessionId(session.id);
      if (mode === "focus") {
        requestComposerFocus(session.id);
      }
    });
    if (isMobile) {
      setSidebarOpen(false);
    }
  };

  const openSession = (session: Session, mode: "focus" | "tile") => {
    if (detachedSessionIdsRef.current.has(session.id)) {
      void focusSessionWindow(session.id).then((focused) => {
        if (!focused) {
          detachedSessionIdsRef.current.delete(session.id);
          openSessionInMainWindow(session, mode);
        }
      });
      if (isMobile) {
        setSidebarOpen(false);
      }
      return;
    }
    openSessionInMainWindow(session, mode);
  };

  const detachSessionToWindow = (session: Session) => {
    markQuickChatActive(session.id);
    detachedSessionIdsRef.current.add(session.id);
    void openSessionWindow(session.id, session.title).catch((err) => {
      detachedSessionIdsRef.current.delete(session.id);
      console.error("Failed to open detached session window:", err);
    });
    setOpenSessions((prev) => {
      const next = prev.filter((s) => s.id !== session.id);
      if (focusedSessionId === session.id) {
        setFocusedSessionId(next[next.length - 1]?.id ?? null);
      }
      if (next.length <= 1 && layoutMode !== "single") {
        setLayoutMode("single");
      }
      return next;
    });
  };

  const reattachHandlerRef = useRef<(sessionId: string) => void>(() => {});
  reattachHandlerRef.current = (sessionId: string) => {
    detachedSessionIdsRef.current.delete(sessionId);
    const selectReattached = (target: Session) => {
      setSelectedProjectId(target.project_id);
      setOpenSessions((prev) => {
        const exists = prev.some((s) => s.id === target.id);
        return exists ? prev : [...prev, target];
      });
      setFocusedSessionId(target.id);
      requestComposerFocus(target.id);
      if (isMobile) {
        setSidebarOpen(false);
      }
    };
    const localMatch =
      Object.values(sessionsByProject)
        .flat()
        .find((s) => s.id === sessionId) ??
      standaloneSessions.find((s) => s.id === sessionId);
    if (localMatch) {
      selectReattached(localMatch);
      return;
    }
    void getSession(sessionId)
      .then((fetched) => {
        selectReattached(fetched);
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (!isTauriEnv()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void tauriListen<{ sessionId?: string }>(
      "session-reattach",
      ({ payload }) => {
        if (!active || !payload?.sessionId) return;
        reattachHandlerRef.current(payload.sessionId);
      },
    ).then((fn) => {
      if (!active) fn();
      else unlisten = fn;
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const handleChangeSessionProject = async (
    sessionId: string,
    projectId: string | null,
    opts?: { applyDefaultAgent?: boolean },
  ): Promise<Session> => {
    const updated = await updateSessionProject(
      sessionId,
      projectId,
      opts?.applyDefaultAgent ?? true,
    );
    writeLastNewChatProjectId(projectId);
    handleSessionUpdated(updated);
    if (focusedSessionId === sessionId) {
      setSelectedProjectId(projectId);
    }
    return updated;
  };

  const handleQuickCreateSession = async (projectId: string) => {
    writeLastNewChatProjectId(projectId);
    await runGuardedSessionCreate(async () => {
      try {
        const proj = projects.find((p) => p.id === projectId);
        const created = await createSession(
          projectId,
          "New chat",
          proj?.default_agent_connection_id ?? undefined,
        );
        setEphemeralQuickChatIds((prev) =>
          prev.includes(created.id) ? prev : [...prev, created.id],
        );
        await refreshProjectSessions(projectId);
        openSession(created, "focus");
      } catch (err) {
        console.error("Failed to create project chat:", err);
      }
    });
  };

  const handleCreateQuickChat = async () => {
    writeLastNewChatProjectId(null);
    const existingEmptyQuickChat = openSessions.find(
      (s) =>
        s.project_id === null &&
        ephemeralQuickChatIds.includes(s.id) &&
        s.title.trim().toLowerCase() === "quick chat",
    );
    if (existingEmptyQuickChat) {
      openSession(existingEmptyQuickChat, "focus");
      return;
    }
    await runGuardedSessionCreate(async () => {
      try {
        const created = await createSession(null, "Quick chat");
        setEphemeralQuickChatIds((prev) =>
          prev.includes(created.id) ? prev : [...prev, created.id],
        );
        try {
          const standalone = await listStandaloneSessions();
          setStandaloneSessions(standalone);
        } catch {
          setStandaloneSessions((prev) => [created, ...prev]);
        }
        openSession(created, "focus");
      } catch (err) {
        console.error("Failed to create quick chat:", err);
      }
    });
  };

  const handleCreateStandaloneSession = async () => {
    const rememberedProjectId = readLastNewChatProjectId();
    const rememberedProject = rememberedProjectId
      ? projects.find((p) => p.id === rememberedProjectId) ?? null
      : null;
    const targetProjectId = rememberedProject?.id ?? null;

    const existingEmptyChat = openSessions.find(
      (s) =>
        s.project_id === targetProjectId &&
        ephemeralQuickChatIds.includes(s.id) &&
        (s.title.trim().toLowerCase() === "quick chat" ||
          s.title.trim().toLowerCase() === "new chat"),
    );
    if (existingEmptyChat) {
      openSession(existingEmptyChat, "focus");
      return;
    }

    if (rememberedProject) {
      await runGuardedSessionCreate(async () => {
        try {
          const created = await createSession(
            rememberedProject.id,
            "New chat",
            rememberedProject.default_agent_connection_id ?? undefined,
          );
          setEphemeralQuickChatIds((prev) =>
            prev.includes(created.id) ? prev : [...prev, created.id],
          );
          await refreshProjectSessions(rememberedProject.id);
          openSession(created, "focus");
        } catch (err) {
          console.error("Failed to create project chat:", err);
        }
      });
      return;
    }

    await runGuardedSessionCreate(async () => {
      try {
        const created = await createSession(null, "Quick chat");
        setEphemeralQuickChatIds((prev) =>
          prev.includes(created.id) ? prev : [...prev, created.id],
        );
        try {
          const standalone = await listStandaloneSessions();
          setStandaloneSessions(standalone);
        } catch {
          setStandaloneSessions((prev) => [created, ...prev]);
        }
        openSession(created, "focus");
      } catch (err) {
        console.error("Failed to create quick chat:", err);
      }
    });
  };

  const handleStartTeamworkSession = async () => {
    const existingEmptyTeamSession = openSessions.find(
      (s) =>
        s.project_id === null &&
        ephemeralQuickChatIds.includes(s.id) &&
        s.title.trim().toLowerCase() === "team session",
    );
    if (existingEmptyTeamSession) {
      openSession(existingEmptyTeamSession, "focus");
      return;
    }
    await runGuardedSessionCreate(async () => {
      try {
        const created = await createSession(null, "Team session");
        setEphemeralQuickChatIds((prev) =>
          prev.includes(created.id) ? prev : [...prev, created.id],
        );
        setBtwDrafts((prev) => ({
          ...prev,
          [created.id]: { initialTeamwork: true },
        }));
        try {
          const standalone = await listStandaloneSessions();
          setStandaloneSessions(standalone);
        } catch {
          setStandaloneSessions((prev) => [created, ...prev]);
        }
        openSession(created, "focus");
      } catch (err) {
        console.error("Failed to create team session:", err);
      }
    });
  };

  quickChatShortcutRef.current = () => {
    void handleCreateStandaloneSession();
  };
  teamworkShortcutRef.current = () => {
    void handleStartTeamworkSession();
  };

  const handleQuickConnectPreset = async (preset: {
    label: string;
    config: Record<string, unknown>;
  }) => {
    try {
      await createAgentConnection(
        preset.label,
        "stdio",
        JSON.stringify(preset.config, null, 2),
      );
      const agents = await listAgentConnections();
      setAgentConnections(agents);
    } catch {
      openSettings("agents");
    }
  };

  const handleDeleteSession = async (session: Session) => {
    await deleteSession(session.id);
    clearSessionDraft(session.id);
    clearSessionScrollState(session.id);
    setOpenSessions((prev) => {
      const next = prev.filter((s) => s.id !== session.id);
      if (focusedSessionId === session.id) {
        setFocusedSessionId(
          next.length > 0 ? next[next.length - 1].id : null,
        );
      }
      return next;
    });
    if (session.project_id) {
      const pid = session.project_id;
      setSessionsByProject((prev) => ({
        ...prev,
        [pid]: (prev[pid] ?? []).filter((s) => s.id !== session.id),
      }));
    } else {
      setStandaloneSessions((prev) => prev.filter((s) => s.id !== session.id));
    }
  };

  const closeSession = (sessionId: string) => {
    lastSessionCreatedAtRef.current = 0;
    discardEphemeralQuickChats([sessionId]);
    if (typeof disconnectSessionAcp === "function") {
      void disconnectSessionAcp(sessionId).catch(() => {});
    }
    setOpenSessions((prev) => {
      const next = prev.filter((s) => s.id !== sessionId);
      if (focusedSessionId === sessionId) {
        setFocusedSessionId(next[next.length - 1]?.id ?? null);
      }
      if (next.length <= 1 && layoutMode !== "single") {
        setLayoutMode("single");
      }
      return next;
    });
  };

  const closeManySessions = (sessionIds: string[]) => {
    if (sessionIds.length === 0) return;
    discardEphemeralQuickChats(sessionIds);
    if (typeof disconnectSessionAcp === "function") {
      for (const sid of sessionIds) {
        void disconnectSessionAcp(sid).catch(() => {});
      }
    }
    const toClose = new Set(sessionIds);
    setOpenSessions((prev) => {
      const next = prev.filter((s) => !toClose.has(s.id));
      if (focusedSessionId && toClose.has(focusedSessionId)) {
        setFocusedSessionId(next[next.length - 1]?.id ?? null);
      }
      if (next.length <= 1 && layoutMode !== "single") {
        setLayoutMode("single");
      }
      return next;
    });
  };

  const selectedProject = projects.find((p) => p.id === selectedProjectId);
  const visibleStandaloneSessions = standaloneSessions.filter(
    (s) => !ephemeralQuickChatIds.includes(s.id),
  );
  const visibleSessionsByProject: Record<string, Session[]> = Object.fromEntries(
    Object.entries(sessionsByProject).map(([pid, list]) => [
      pid,
      list.filter((s) => !ephemeralQuickChatIds.includes(s.id)),
    ]),
  );
  const allSessions = [
    ...Object.values(visibleSessionsByProject).flat(),
    ...visibleStandaloneSessions,
  ];
  const activeRemote = getActiveRemoteBackend();
  const activeBackendLabel = activeRemote ? activeRemote.name : "Local";

  const visibleSessions: Session[] = (() => {
    if (openSessions.length === 0) return [];
    if (isMobile || layoutMode === "single") {
      const focused = openSessions.find((s) => s.id === focusedSessionId);
      return focused ? [focused] : [];
    }
    const maxTiles = layoutMode === "split" ? 2 : 4;
    const base = openSessions.slice(0, maxTiles);
    if (!focusedSessionId || base.some((s) => s.id === focusedSessionId)) {
      return base;
    }
    const focused = openSessions.find((s) => s.id === focusedSessionId);
    if (!focused) return base;
    return [...base.slice(0, maxTiles - 1), focused];
  })();

  const showProjectDetail =
    Boolean(selectedProject) &&
    (focusedSessionId === null || visibleSessions.length === 0);

  const sessionControlRegistryRef = useRef<SessionControlRegistry>(
    new SessionControlRegistry(),
  );
  const appControlDispatcherRef = useRef(createDefaultAppControlDispatcher());
  const registerSessionControlHandle = useCallback(
    (sessionId: string, handle: SessionControlHandle) =>
      sessionControlRegistryRef.current.register(sessionId, handle),
    [],
  );

  const appControlContextRef = useRef<AppShellControlContext | null>(null);
  appControlContextRef.current = {
    getDarkMode: () => darkMode,
    getAppearance: () => appearance,
    getSidebarOpen: () => sidebarOpen,
    getSidebarWidth: () => sidebarWidth,
    getLayoutMode: () => layoutMode,
    getSplitColRatio: () => splitColRatio,
    getSplitRowRatio: () => splitRowRatio,
    getActiveModal: (): AppModalName => {
      if (showSettings) return "settings";
      if (showPalette) return "command_palette";
      if (showMemory) return "memory";
      if (showUsageReport) return "usage_report";
      if (showMcpServers) return "mcp_servers";
      if (showCreateProject) return "create_project";
      if (showBackends) return "backends";
      return "none";
    },
    getSelectedProjectId: () => selectedProjectId,
    getFocusedSessionId: () => focusedSessionId,
    getOpenSessions: () => openSessions,
    getAllSessions: () => allSessions,
    getProjects: () => projects,
    getSettings: () => settings,
    getSessionHandle: (sessionId: string) =>
      sessionControlRegistryRef.current.get(sessionId),

    setDarkMode: (dark: boolean) => setDarkMode(dark),
    setAppearance: (patch) => updateAppearance(patch),
    setSidebarOpen: (open: boolean) => setSidebarOpen(open),
    setSidebarWidth: (width: number) => setSidebarWidth(width),
    setLayoutMode: (mode: LayoutMode) => setLayoutMode(mode),
    setSplitColRatio: (ratio: number) => setSplitColRatio(ratio),
    setSplitRowRatio: (ratio: number) => setSplitRowRatio(ratio),
    openModal: (modal: AppModalName, settingsTab?: SettingsTab) => {
      setShowSettings(false);
      setShowPalette(false);
      setShowMemory(false);
      setShowUsageReport(false);
      setShowMcpServers(false);
      setShowCreateProject(false);
      setShowBackends(false);
      if (modal === "settings") {
        openSettings(settingsTab ?? "chat");
      } else if (modal === "command_palette") {
        setShowPalette(true);
      } else if (modal === "memory") {
        setShowMemory(true);
      } else if (modal === "usage_report") {
        setShowUsageReport(true);
      } else if (modal === "mcp_servers") {
        setShowMcpServers(true);
      } else if (modal === "create_project") {
        setShowCreateProject(true);
      } else if (modal === "backends") {
        setShowBackends(true);
      }
    },
    updateSettings: (patch: Partial<AppSettings>) => {
      const next = { ...settings, ...patch };
      setSettings(next);
      return next;
    },
    resetSettings: (patch?: Partial<AppSettings>) => {
      const next = { ...DEFAULT_SETTINGS, ...patch };
      setSettings(next);
      return next;
    },
    focusSession: (session: Session) => openSession(session, "focus"),
    tileSession: (session: Session) => openSession(session, "tile"),
    closeSession: (sessionId: string) => closeSession(sessionId),
    selectProject: (projectId: string) => {
      setSelectedProjectId(projectId);
      setFocusedSessionId(null);
      void refreshProjectSessions(projectId);
    },
    createQuickChat: async (title?: string) => {
      const created = await createSession(null, title ?? "Quick chat");
      if (!title) {
        setEphemeralQuickChatIds((prev) =>
          prev.includes(created.id) ? prev : [...prev, created.id],
        );
      }
      try {
        const standalone = await listStandaloneSessions();
        setStandaloneSessions(standalone);
      } catch {
        setStandaloneSessions((prev) => [created, ...prev]);
      }
      openSession(created, "focus");
      return created;
    },
    createProjectSession: async (projectId: string, title?: string) => {
      const proj = projects.find((p) => p.id === projectId);
      const created = await createSession(
        projectId,
        title ?? "New chat",
        proj?.default_agent_connection_id ?? undefined,
      );
      await refreshProjectSessions(projectId);
      openSession(created, "focus");
      return created;
    },
    renameSession: async (sessionId: string, title: string) => {
      const updated = await updateSessionTitle(sessionId, title);
      handleSessionUpdated(updated);
      return updated;
    },
  };

  useEffect(() => {
    if (needsWebPairing) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    backendListen<AppControlRequestEvent>(APP_CONTROL_REQUEST_EVENT, (event) => {
      if (!active || !appControlContextRef.current) return;
      void appControlDispatcherRef.current.handleEvent(
        event.payload,
        appControlContextRef.current,
        respondAppControl,
      );
    })
      .then((fn) => {
        if (active) {
          unlisten = fn;
        } else {
          fn();
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [activeBackendId, needsWebPairing]);

  const voiceLiveUiActionRef = useRef<
    (action: import("./types").VoiceLiveUiAction) => Promise<void>
  >(async () => {});
  voiceLiveUiActionRef.current = async (uiAction) => {
    const ctx = appControlContextRef.current;
    if (!ctx) return;

    if (uiAction.action === "switch_session") {
      const sid =
        typeof uiAction.sessionId === "string" ? uiAction.sessionId.trim() : "";
      if (!sid) return;
      const updatedTitle =
        typeof uiAction.title === "string" && uiAction.title.trim()
          ? uiAction.title.trim()
          : null;
      const existing =
        ctx.getOpenSessions().find((s) => s.id === sid) ??
        ctx.getAllSessions().find((s) => s.id === sid);
      if (existing) {
        const synced =
          updatedTitle && existing.title !== updatedTitle
            ? { ...existing, title: updatedTitle }
            : existing;
        if (synced !== existing) {
          setOpenSessions((prev) =>
            prev.map((s) => (s.id === sid ? synced : s)),
          );
          if (synced.project_id) {
            setSessionsByProject((prev) => {
              const list = prev[synced.project_id!];
              if (!list) return prev;
              return {
                ...prev,
                [synced.project_id!]: list.map((s) => (s.id === sid ? synced : s)),
              };
            });
          } else {
            setStandaloneSessions((prev) =>
              prev.map((s) => (s.id === sid ? synced : s)),
            );
          }
        }
        openSession(synced, "focus");
        return;
      }
      try {
        const fetched = await getSession(sid);
        if (fetched.project_id) {
          setSessionsByProject((prev) => {
            const list = prev[fetched.project_id!] ?? [];
            if (list.some((s) => s.id === fetched.id)) return prev;
            return { ...prev, [fetched.project_id!]: [fetched, ...list] };
          });
          void refreshProjectSessions(fetched.project_id);
        } else {
          setStandaloneSessions((prev) =>
            prev.some((s) => s.id === fetched.id) ? prev : [fetched, ...prev],
          );
          void listStandaloneSessions()
            .then(setStandaloneSessions)
            .catch(() => {});
        }
        openSession(fetched, "focus");
      } catch {
        applyVoiceLiveUiAction(uiAction, ctx);
      }
      return;
    }

    if (uiAction.action === "session_deleted") {
      const sid =
        typeof uiAction.sessionId === "string" ? uiAction.sessionId.trim() : "";
      if (sid) {
        setStandaloneSessions((prev) => prev.filter((s) => s.id !== sid));
        setSessionsByProject((prev) => {
          let changed = false;
          const next: Record<string, Session[]> = {};
          for (const [pid, list] of Object.entries(prev)) {
            const filtered = list.filter((s) => s.id !== sid);
            if (filtered.length !== list.length) changed = true;
            next[pid] = filtered;
          }
          return changed ? next : prev;
        });
      }
      applyVoiceLiveUiAction(uiAction, ctx);
      return;
    }

    applyVoiceLiveUiAction(uiAction, ctx);
  };

  const voiceLiveControllerRef = useRef<VoiceLiveController | null>(null);
  if (!voiceLiveControllerRef.current) {
    voiceLiveControllerRef.current = new VoiceLiveController({
      getAppControlContext: () => appControlContextRef.current,
      onUiAction: (action) => voiceLiveUiActionRef.current(action),
    });
  }
  const [voiceLiveSnapshot, setVoiceLiveSnapshot] = useState<VoiceLiveSnapshot>(
    () => voiceLiveControllerRef.current!.getSnapshot(),
  );
  const [voiceLiveEnabled, setVoiceLiveEnabled] = useState(false);

  const subscribeVoiceLiveAudioLevel = useCallback(
    (listener: (level: number) => void) =>
      voiceLiveControllerRef.current!.subscribeAudioLevel(listener),
    [],
  );

  useEffect(() => {
    const controller = voiceLiveControllerRef.current!;
    const unsub = controller.subscribe(setVoiceLiveSnapshot);
    return () => {
      unsub();
      void controller.stop();
    };
  }, []);

  useEffect(() => {
    if (needsWebPairing) return;
    let cancelled = false;
    getVoiceLiveConfig()
      .then((cfg) => {
        if (cancelled) return;
        setVoiceLiveEnabled(Boolean(cfg.enabled));
        voiceLiveControllerRef.current?.updateConfig(cfg);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [needsWebPairing]);

  const handleStartVoiceLive = useCallback(() => {
    const controller = voiceLiveControllerRef.current;
    if (!controller) return;
    const micId = getPreferredMicrophoneId();
    void controller
      .start({ micDeviceId: micId || undefined })
      .catch(() => {
        // Controller already records lastError and transitions to "error" state
      });
  }, []);

  const handleStopVoiceLive = useCallback(() => {
    void voiceLiveControllerRef.current?.stop();
  }, []);

  const handleSleepVoiceLive = useCallback(() => {
    void voiceLiveControllerRef.current?.sleep();
  }, []);

  const handleWakeVoiceLive = useCallback(() => {
    void voiceLiveControllerRef.current?.wake().catch(() => {
      // Controller already records lastError and transitions to "error" state
    });
  }, []);

  const handleToggleVoiceLive = useCallback(() => {
    const state = voiceLiveSnapshot.state;
    if (state === "idle" || state === "error") {
      handleStartVoiceLive();
    } else if (state === "sleeping") {
      handleWakeVoiceLive();
    } else {
      handleStopVoiceLive();
    }
  }, [
    voiceLiveSnapshot.state,
    handleStartVoiceLive,
    handleWakeVoiceLive,
    handleStopVoiceLive,
  ]);

  const handleToggleVoiceLiveMute = useCallback(() => {
    const controller = voiceLiveControllerRef.current;
    if (!controller) return;
    controller.setMuted(!voiceLiveSnapshot.muted);
  }, [voiceLiveSnapshot.muted]);

  const handleToggleVoiceLiveInputMode = useCallback(() => {
    const controller = voiceLiveControllerRef.current;
    const currentConfig = voiceLiveSnapshot.config;
    if (!controller || !currentConfig) return;
    const nextMode =
      currentConfig.inputMode === "push_to_talk" ? "continuous" : "push_to_talk";
    const nextConfig = {
      ...currentConfig,
      inputMode: nextMode,
    } as const;
    void saveVoiceLiveConfig(nextConfig).catch(() => {});
    void controller.setInputMode(nextMode).catch(() => {});
  }, [voiceLiveSnapshot.config]);

  const handleVoiceLivePushToTalkChange = useCallback((active: boolean) => {
    voiceLiveControllerRef.current?.setPushToTalkActive(active);
  }, []);

  const handleVoiceLiveInterrupt = useCallback(() => {
    voiceLiveControllerRef.current?.interrupt();
  }, []);

  const handleVoiceLiveConfirmAction = useCallback(
    (callId: string, approved: boolean) => {
      void voiceLiveControllerRef.current?.confirmPendingAction(
        callId,
        approved,
      );
    },
    [],
  );

  if (needsWebPairing) {
    return (
      <div className="h-dvh w-full flex flex-col overflow-hidden bg-background text-foreground pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
        <AppTooltipLayer />
        <TitleBar showWorkspaceControls={false} />
        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col items-center p-4">
          <Card className="w-full max-w-md my-auto">
          <CardHeader>
            <CardTitle className="text-2xl">Pair with Helix Server</CardTitle>
            <p className="text-sm text-muted-foreground">
              Enter the one-time pairing code printed by{" "}
              <code className="font-mono">helix-server</code> to lock this
              browser to a device token.
            </p>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleWebPair} className="space-y-4">
              {pairError && (
                <div className="p-2.5 text-sm rounded-md bg-destructive/15 text-destructive">
                  {pairError}
                </div>
              )}
              <div>
                <label className="block text-xs font-medium mb-1">
                  Pairing code
                </label>
                <Input
                  className="font-mono uppercase"
                  placeholder="XXXX-XXXX"
                  value={pairCode}
                  onChange={(e) => setPairCode(e.target.value)}
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">
                  Device name
                </label>
                <Input
                  value={pairDeviceName}
                  onChange={(e) => setPairDeviceName(e.target.value)}
                />
              </div>
              <Button type="submit" disabled={isPairing} className="w-full">
                {isPairing ? "Pairing…" : "Pair This Device"}
              </Button>
            </form>
          </CardContent>
        </Card>
        </div>
      </div>
    );
  }

  const closeSidebarOnMobile = () => {
    if (isMobile) setSidebarOpen(false);
  };

  const sidebarNode = (
    <ProjectSidebar
      width={isMobile ? 288 : sidebarWidth}
      projects={projects}
      sessionsByProject={visibleSessionsByProject}
      standaloneSessions={visibleStandaloneSessions}
      agentConnections={agentConnections}
      selectedProjectId={selectedProjectId}
      openSessionIds={openSessions.map((s) => s.id)}
      focusedSessionId={focusedSessionId}
      sessionActivity={sessionActivity}
      onSelectProject={(id) => {
        setSelectedProjectId(id);
        setFocusedSessionId(null);
        refreshProjectSessions(id);
        closeSidebarOnMobile();
      }}
      onCreateProject={handleCreateProject}
      onOpenCreateProject={() => {
        closeSidebarOnMobile();
        setShowCreateProject(true);
      }}
      onCreateSession={handleQuickCreateSession}
      onCreateStandaloneSession={handleCreateStandaloneSession}
      onCreateQuickChat={handleCreateQuickChat}
      isCreatingSession={isCreatingSession}
      onDeleteSession={handleDeleteSession}
      onOpenSession={openSession}
      onRenameSession={async (sess, newTitle) => {
        const updated = await updateSessionTitle(sess.id, newTitle);
        handleSessionUpdated(updated);
      }}
      onOpenAgents={() => {
        closeSidebarOnMobile();
        openSettings("agents");
      }}
      onOpenBackends={() => {
        closeSidebarOnMobile();
        setShowBackends(true);
      }}
      onOpenMcpServers={() => {
        closeSidebarOnMobile();
        setShowMcpServers(true);
      }}
      onOpenMemory={() => {
        closeSidebarOnMobile();
        setShowMemory(true);
      }}
      onOpenUsageReport={() => {
        closeSidebarOnMobile();
        setShowUsageReport(true);
      }}
      onOpenSettings={() => {
        closeSidebarOnMobile();
        openSettings("chat");
      }}
      activeBackendLabel={activeBackendLabel}
      darkMode={darkMode}
      onToggleDarkMode={() => setDarkMode(!darkMode)}
    />
  );

  return (
    <div className="fixed inset-0 flex flex-col h-dvh w-full overflow-hidden bg-background helix-glass-canvas text-foreground pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
      <AppTooltipLayer />
      <TitleBar
        layoutMode={layoutMode}
        onChangeLayoutMode={setLayoutMode}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        onOpenCommandPalette={() => setShowPalette(true)}
        onNewQuickChat={() => void handleCreateStandaloneSession()}
        onNewProject={() => setShowCreateProject(true)}
        onOpenSettings={() => openSettings("chat")}
        onOpenBackends={() => setShowBackends(true)}
        activeBackendLabel={activeBackendLabel}
        darkMode={darkMode}
        onToggleDarkMode={() => setDarkMode(!darkMode)}
        availableUpdate={availableUpdate}
        isInstallingUpdate={isInstallingUpdate}
        updateProgress={updateProgress}
        onInstallUpdate={handleInstallUpdate}
        onCheckForUpdates={handleCheckForUpdates}
        onQuitApp={handleQuitApp}
        canInstallPwa={canInstallPwa}
        onInstallPwa={() => {
          void promptPwaInstall();
        }}
        voiceLiveEnabled={voiceLiveEnabled}
        voiceLiveState={voiceLiveSnapshot.state}
        voiceLiveMuted={voiceLiveSnapshot.muted}
        onToggleVoiceLive={handleToggleVoiceLive}
      />
      {availableUpdate && !updateBannerDismissed && (
        <div
          role="status"
          className="px-3 py-1.5 bg-primary/10 border-b border-primary/30 text-xs flex items-center justify-between gap-3 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Download className="h-3.5 w-3.5 text-primary shrink-0" />
            <span className="font-medium text-foreground truncate">
              Helix v{availableUpdate.version} is available
            </span>
            {updateError && (
              <span className="text-destructive truncate">{updateError}</span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="xs"
              disabled={isInstallingUpdate}
              onClick={handleInstallUpdate}
            >
              {isInstallingUpdate
                ? updateProgress !== null
                  ? `Updating… ${updateProgress}%`
                  : "Updating…"
                : "Update & Restart"}
            </Button>
            <button
              type="button"
              aria-label="Dismiss update notification"
              onClick={() => setUpdateBannerDismissed(true)}
              className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
      <div className="flex-1 flex min-h-0 overflow-hidden relative">
        {sidebarPresence.shouldRender &&
          (isMobile ? (
            <div
              aria-hidden={!sidebarOpen || undefined}
              data-state={sidebarPresence.isVisible ? "open" : "closed"}
              className={cn(
                "fixed inset-0 z-40 flex pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]",
                !sidebarOpen && "pointer-events-none",
              )}
            >
              <div
                className={cn(
                  "relative z-10 h-full max-w-[85vw] bg-background shadow-2xl will-change-transform transition-transform duration-[380ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
                  sidebarPresence.isVisible
                    ? "translate-x-0"
                    : "-translate-x-full",
                )}
              >
                {sidebarNode}
              </div>
              <button
                type="button"
                aria-label="Close sidebar backdrop"
                onClick={() => setSidebarOpen(false)}
                className={cn(
                  "flex-1 bg-black/50 backdrop-blur-[1px] transition-opacity duration-[380ms] ease-out motion-reduce:transition-none",
                  sidebarPresence.isVisible ? "opacity-100" : "opacity-0",
                )}
              />
            </div>
          ) : (
            <>
              <div
                aria-hidden={!sidebarOpen || undefined}
                data-state={sidebarPresence.isVisible ? "open" : "closed"}
                style={{
                  width: sidebarPresence.isVisible
                    ? `${sidebarWidth}px`
                    : "0px",
                }}
                className={cn(
                  "h-full shrink-0 overflow-hidden motion-reduce:transition-none",
                  !isResizingSidebar &&
                    "transition-[width,opacity] duration-[380ms] ease-[cubic-bezier(0.22,1,0.36,1)]",
                  sidebarPresence.isVisible
                    ? "opacity-100"
                    : "opacity-0 pointer-events-none",
                )}
              >
                <div
                  style={{ width: `${sidebarWidth}px` }}
                  className={cn(
                    "h-full motion-reduce:transition-none",
                    !isResizingSidebar &&
                      "transition-transform duration-[380ms] ease-[cubic-bezier(0.22,1,0.36,1)]",
                    sidebarPresence.isVisible
                      ? "translate-x-0"
                      : "-translate-x-3",
                  )}
                >
                  {sidebarNode}
                </div>
              </div>
              {sidebarOpen && (
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="Resize workspace sidebar"
                  aria-valuemin={200}
                  aria-valuemax={480}
                  aria-valuenow={sidebarWidth}
                  onPointerDown={startSidebarResize}
                  onMouseDown={startSidebarResize}
                  className="relative w-1 cursor-col-resize touch-none select-none hover:bg-primary/50 active:bg-primary transition-colors shrink-0 before:content-[''] before:absolute before:inset-y-0 before:-left-2 before:-right-2"
                />
              )}
            </>
          ))}

      <div className="flex-1 flex flex-col min-w-0 min-h-0 h-full overflow-hidden">
        {(visibleSessions.length <= 1 ||
          openSessions.length > visibleSessions.length) && (
          <SessionTabBar
            openSessions={openSessions}
            focusedSessionId={focusedSessionId}
            visibleSessionIds={visibleSessions.map((s) => s.id)}
            projects={projects}
            agentConnections={agentConnections}
            sessionActivity={sessionActivity}
            onSelectSession={(s) => {
              startTransition(() => {
                setSelectedProjectId(s.project_id);
                setFocusedSessionId(s.id);
                requestComposerFocus(s.id);
              });
            }}
            onCloseSession={closeSession}
            onCloseManySessions={closeManySessions}
            onReorderSessions={reorderSessions}
            onDetachSession={detachSessionToWindow}
            onNewTab={handleCreateStandaloneSession}
            isCreatingSession={isCreatingSession}
          />
        )}

        <main className="flex-1 min-h-0 overflow-hidden">
          {showProjectDetail && selectedProject ? (
            <ProjectDetail
              project={selectedProject}
              onProjectUpdated={handleProjectUpdated}
              onProjectDeleted={handleProjectDeleted}
              onSessionSelected={async (id) => {
                await refreshProjectSessions(selectedProject.id);
                const list = await listSessionsForProject(selectedProject.id);
                const found = list.find((s) => s.id === id);
                if (found) openSession(found, "focus");
              }}
              onSessionTiled={(session) => openSession(session, "tile")}
              onSessionDeleted={(id) => {
                clearSessionDraft(id);
                clearSessionScrollState(id);
                setOpenSessions((prev) => prev.filter((s) => s.id !== id));
                if (focusedSessionId === id) {
                  setFocusedSessionId(null);
                }
                refreshProjectSessions(selectedProject.id);
              }}
              onOpenMemory={(pid) => {
                setSelectedProjectId(pid);
                setShowMemory(true);
              }}
              onStartTeamwork={(pid, initialPrompt) =>
                void handleStartProjectTeamwork(pid, initialPrompt)
              }
              isCreatingSession={isCreatingSession}
            />
          ) : visibleSessions.length > 0 ? (() => {
            const renderSessionPane = (
              sess: Session,
              style?: React.CSSProperties,
              extraClass?: string,
            ) => {
              const isFocused = focusedSessionId === sess.id;
              const isDraggingThisTile = draggedTileId === sess.id;
              const isTileDropTarget =
                draggedTileId !== null &&
                dragOverTileId === sess.id &&
                draggedTileId !== sess.id;
              return (
                <div
                  key={sess.id}
                  data-tile-session-id={sess.id}
                  onClick={() => setFocusedSessionId(sess.id)}
                  onFocusCapture={() => setFocusedSessionId(sess.id)}
                  style={style}
                  className={cn(
                    "relative min-h-0 min-w-0 bg-background helix-glass-canvas overflow-hidden flex flex-col",
                    visibleSessions.length > 1 &&
                      (isFocused
                        ? "relative z-10 border border-primary/45 shadow-[0_0_0_1px_hsl(var(--primary)/0.12),0_0_18px_-4px_hsl(var(--primary)/0.22),inset_0_1px_0_0_hsl(var(--primary)/0.12)] transition-[border-color,box-shadow] duration-150"
                        : "border border-transparent transition-[border-color,box-shadow] duration-150"),
                    isDraggingThisTile && "opacity-50",
                    extraClass,
                  )}
                >
                  {isTileDropTarget && (
                    <div
                      aria-hidden="true"
                      className="absolute inset-0 z-30 pointer-events-none bg-primary/10 border-2 border-dashed border-primary/70 flex items-center justify-center"
                    >
                      <span className="px-3 py-1 rounded-full bg-background/95 border border-primary/40 text-xs font-medium text-primary shadow-lg">
                        Swap with {sess.title}
                      </span>
                    </div>
                  )}
                  <SessionView
                    session={sess}
                    projects={projects}
                    onChangeSessionProject={(projectId, opts) =>
                      handleChangeSessionProject(sess.id, projectId, opts)
                    }
                    onRequestCreateProject={() => {
                      setPendingNewProjectForSessionId(sess.id);
                      setShowCreateProject(true);
                    }}
                    projectName={
                      sess.project_id
                        ? projects.find((p) => p.id === sess.project_id)?.name
                        : undefined
                    }
                    onOpenProject={
                      sess.project_id
                        ? () => {
                            setSelectedProjectId(sess.project_id);
                            setFocusedSessionId(null);
                          }
                        : undefined
                    }
                    onSessionUpdated={handleSessionUpdated}
                    onTeamworkStarted={() => {
                      markQuickChatActive(sess.id);
                      setSidebarOpen(false);
                    }}
                    compact={visibleSessions.length > 1}
                    isFocused={isFocused}
                    focusRequestToken={
                      isFocused && focusRequest?.sessionId === sess.id
                        ? focusRequest.token
                        : 0
                    }
                    onTileHeaderPointerDown={
                      visibleSessions.length > 1
                        ? (e) => handleTileHeaderPointerDown(sess, e)
                        : undefined
                    }
                    onExpandTile={
                      visibleSessions.length > 1
                        ? () => {
                            setFocusedSessionId(sess.id);
                            setLayoutMode("single");
                          }
                        : undefined
                    }
                    onDetachWindow={() => detachSessionToWindow(sess)}
                    settings={settings}
                    onUpdateSettings={(patch) =>
                      setSettings((prev) => ({ ...prev, ...patch }))
                    }
                    onDelegateToAgent={(opts) =>
                      handleDelegateToAgent(sess, opts)
                    }
                    onBtwQuestion={(opts) => handleBtwQuestion(sess, opts)}
                    onNewSession={() =>
                      sess.project_id
                        ? handleQuickCreateSession(sess.project_id)
                        : handleCreateStandaloneSession()
                    }
                    resumableSessions={allSessions}
                    onResumeSession={(target) => {
                      if (target.project_id) {
                        const pid = target.project_id;
                        setSessionsByProject((prev) => {
                          const existing = prev[pid] ?? [];
                          if (existing.some((s) => s.id === target.id)) {
                            return prev;
                          }
                          return { ...prev, [pid]: [target, ...existing] };
                        });
                      } else {
                        setStandaloneSessions((prev) =>
                          prev.some((s) => s.id === target.id)
                            ? prev
                            : [target, ...prev],
                        );
                      }
                      openSession(target, "focus");
                    }}
                    initialQuote={btwDrafts[sess.id]?.quote ?? null}
                    initialParentContext={
                      btwDrafts[sess.id]?.parentContext
                        ? {
                            title:
                              btwDrafts[sess.id]?.parentTitle ?? "Parent chat",
                            context: btwDrafts[sess.id]!.parentContext!,
                          }
                        : null
                    }
                    initialTeamwork={Boolean(btwDrafts[sess.id]?.initialTeamwork)}
                    onConsumeInitialDraft={() =>
                      setBtwDrafts((prev) => {
                        if (!prev[sess.id]) return prev;
                        const next = { ...prev };
                        delete next[sess.id];
                        return next;
                      })
                    }
                    onClose={() => closeSession(sess.id)}
                    onDraftActivity={() => markQuickChatActive(sess.id)}
                    onOpenAgents={() => openSettings("agents")}
                    onRegisterControlHandle={registerSessionControlHandle}
                    initialIsLoading={Boolean(
                      sessionActivity[sess.id]?.isPromptLoading,
                    )}
                    onActivityChange={(status) =>
                      setSessionActivity((prev) => {
                        const existing = prev[sess.id];
                        const nextPromptLoading =
                          status.isPromptLoading ?? status.isLoading;
                        const nextTeamworkRunning =
                          status.isTeamworkRunning ??
                          Boolean(existing?.isTeamworkRunning);
                        return {
                          ...prev,
                          [sess.id]: {
                            ...status,
                            isPromptLoading: nextPromptLoading,
                            isTeamworkRunning: nextTeamworkRunning,
                            isLoading:
                              nextPromptLoading || nextTeamworkRunning,
                          },
                        };
                      })
                    }
                  />
                </div>
              );
            };

            const isSinglePane =
              layoutMode === "single" || visibleSessions.length === 1;
            const paneCount = isSinglePane ? 1 : visibleSessions.length;
            const hasTwoCols = paneCount >= 2;
            const hasTwoRows = paneCount >= 3;

            const gridStyle: React.CSSProperties = {
              gridTemplateColumns: hasTwoCols
                ? `minmax(0, ${splitColRatio}fr) 4px minmax(0, ${100 - splitColRatio}fr)`
                : "minmax(0, 1fr)",
              gridTemplateRows: hasTwoRows
                ? `minmax(0, ${splitRowRatio}fr) 4px minmax(0, ${100 - splitRowRatio}fr)`
                : "minmax(0, 1fr)",
            };

            const getPaneGridStyle = (index: number): React.CSSProperties => {
              if (paneCount === 1) {
                return { gridColumn: "1", gridRow: "1" };
              }
              if (paneCount === 2) {
                return {
                  gridColumn: index === 0 ? "1" : "3",
                  gridRow: "1",
                };
              }
              if (index === 0) return { gridColumn: "1", gridRow: "1" };
              if (index === 1) return { gridColumn: "3", gridRow: "1" };
              if (index === 2) {
                return {
                  gridColumn: paneCount >= 4 ? "1" : "1 / -1",
                  gridRow: "3",
                };
              }
              return { gridColumn: "3", gridRow: "3" };
            };

            const renderColSeparator = (key: string, gridRow: string) => (
              <div
                key={key}
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize chat panes"
                title="Drag to resize (double-click to reset)"
                onMouseDown={startSplitColResize}
                onDoubleClick={() => setSplitColRatio(50)}
                style={{ gridColumn: "2", gridRow }}
                className="w-1 h-full cursor-col-resize bg-border hover:bg-primary/60 active:bg-primary transition-colors"
              />
            );

            const rowSeparator = (
              <div
                key="__tile-row-sep"
                role="separator"
                aria-orientation="horizontal"
                aria-label="Resize chat rows"
                title="Drag to resize (double-click to reset)"
                onMouseDown={startSplitRowResize}
                onDoubleClick={() => setSplitRowRatio(50)}
                style={{ gridColumn: "1 / -1", gridRow: "2" }}
                className="h-1 w-full cursor-row-resize bg-border hover:bg-primary/60 active:bg-primary transition-colors"
              />
            );

            return (
              <div
                ref={tilesContainerRef}
                style={gridStyle}
                className={cn(
                  "h-full w-full grid min-h-0 min-w-0 bg-background helix-glass-canvas",
                  layoutMode !== "single" &&
                    visibleSessions.length > 1 &&
                    "p-0.5",
                )}
              >
                {visibleSessions.map((sess, idx) =>
                  renderSessionPane(sess, getPaneGridStyle(idx)),
                )}
                {hasTwoCols && renderColSeparator("__tile-col-sep-top", "1")}
                {hasTwoRows && rowSeparator}
                {paneCount >= 4 &&
                  renderColSeparator("__tile-col-sep-bottom", "3")}
                {draggedTileId && tileDragCursor && (
                  <div
                    aria-hidden="true"
                    style={{
                      left: tileDragCursor.x + 12,
                      top: tileDragCursor.y + 12,
                    }}
                    className="fixed pointer-events-none z-50 px-3 py-1.5 rounded-lg bg-card/95 border border-primary/50 shadow-xl text-xs font-medium text-foreground flex items-center gap-1.5"
                  >
                    <GripVertical className="h-3.5 w-3.5 text-muted-foreground" />
                    <span className="truncate max-w-[180px]">
                      {openSessions.find((s) => s.id === draggedTileId)?.title ??
                        "Move tile"}
                    </span>
                  </div>
                )}
              </div>
            );
          })() : (() => {
            const defaultAgent =
              agentConnections.find((a) => a.is_default) ??
              agentConnections[0] ??
              null;
            return agentConnections.length === 0 ? (
              <div className="h-full overflow-y-auto flex flex-col items-center p-4 sm:p-8 text-center">
                <div className="w-full max-w-[560px] my-auto flex flex-col items-center">
                  <div className="h-12 w-12 rounded-2xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center text-xl font-bold mb-4">
                    H
                  </div>
                  <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mb-2">
                    Welcome to Helix
                  </h1>
                  <p className="text-sm text-muted-foreground mb-6 max-w-md">
                    Connect your first ACP-compatible agent to start chatting,
                    browsing, or coordinating a multi-agent team.
                  </p>

                  <div className="w-full border-y border-border/60 divide-y divide-border/60 text-left mb-5">
                    <div className="flex items-start gap-3 py-3">
                      <span className="h-5 w-5 rounded-full bg-primary/15 border border-primary/35 text-primary text-[11px] font-semibold flex items-center justify-center shrink-0 mt-0.5">
                        1
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-foreground">
                          Connect an ACP Agent
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Antigravity, Devin CLI, Claude Code, DeepSeek Harness,
                          or custom stdio/HTTP.
                        </p>
                      </div>
                    </div>
                    <div className="flex items-start gap-3 py-3">
                      <span className="h-5 w-5 rounded-full bg-muted/40 border border-border text-muted-foreground text-[11px] font-semibold flex items-center justify-center shrink-0 mt-0.5">
                        2
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-foreground/80">
                          Start a Quick Chat or Multi-Agent Team
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Chat single-pane, tile up to 4 windows, or run a
                          multi-agent team.
                        </p>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap justify-center gap-2 mb-5">
                    <Button onClick={() => openSettings("agents")}>
                      <Bot className="h-4 w-4" />
                      Configure your first ACP agent
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => setShowBackends(true)}
                    >
                      <Server className="h-4 w-4" />
                      Servers ({activeBackendLabel})
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs">
                    <span className="text-[11px] text-muted-foreground mr-1">
                      Quick connect:
                    </span>
                    {[
                      {
                        label: "Antigravity",
                        config: { command: "agy", args: ["acp"] },
                      },
                      {
                        label: "Devin CLI",
                        config: { command: "devin", args: ["acp"] },
                      },
                      {
                        label: "Claude Code",
                        config: {
                          command: "npx",
                          args: ["-y", "@agentclientprotocol/claude-agent-acp"],
                        },
                      },
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => void handleQuickConnectPreset(preset)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-border/80 bg-card/60 hover:bg-accent text-xs text-foreground transition-colors"
                      >
                        <Plus className="h-3 w-3 text-muted-foreground" />
                        <span>{preset.label}</span>
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => openSettings("agents")}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-border/80 bg-card/60 hover:bg-accent text-xs text-muted-foreground hover:text-foreground transition-colors"
                    >
                      <Plus className="h-3 w-3" />
                      <span>DeepSeek Harness</span>
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="h-full overflow-y-auto flex flex-col items-center p-4 sm:p-8">
                <div className="w-full max-w-[680px] my-auto flex flex-col items-center text-center">
                  <div className="h-12 w-12 rounded-2xl bg-primary/15 border border-primary/25 text-primary flex items-center justify-center text-xl font-bold mb-3">
                    H
                  </div>
                  <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mb-1.5">
                    Helix
                  </h1>
                  <p className="text-sm text-muted-foreground mb-6 max-w-lg">
                    Start a quick chat, orchestrate a multi-agent team, or open
                    a workspace project.
                  </p>

                  <div className="w-full grid grid-cols-1 sm:grid-cols-3 gap-3 text-left mb-6">
                    <button
                      type="button"
                      disabled={isCreatingSession}
                      onClick={handleCreateStandaloneSession}
                      className="group text-left items-stretch rounded-xl border border-border/80 bg-card/40 hover:bg-card/80 hover:border-primary/40 p-4 transition-all flex flex-col gap-3 cursor-pointer disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <div className="w-full flex items-center justify-between gap-2">
                        <div className="h-8 w-8 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0">
                          <MessageSquarePlus className="h-4 w-4" />
                        </div>
                        <kbd className="hidden sm:inline-block text-[10px] font-mono text-muted-foreground/80 px-1.5 py-0.5 rounded bg-muted/60 shrink-0">
                          Ctrl+N
                        </kbd>
                      </div>
                      <div className="w-full text-left">
                        <div className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors">
                          New Quick Chat
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">
                          Chat one-on-one with {defaultAgent?.name ?? "your default agent"} in a focused single pane.
                        </p>
                      </div>
                    </button>

                    <button
                      type="button"
                      disabled={isCreatingSession}
                      onClick={handleStartTeamworkSession}
                      className="group text-left items-stretch rounded-xl border border-border/80 bg-card/40 hover:bg-card/80 hover:border-violet-500/40 p-4 transition-all flex flex-col gap-3 cursor-pointer disabled:opacity-60 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                    >
                      <div className="w-full flex items-center justify-between gap-2">
                        <div className="h-8 w-8 rounded-lg bg-violet-500/15 text-violet-400 flex items-center justify-center shrink-0">
                          <Users className="h-4 w-4" />
                        </div>
                        <kbd className="hidden sm:inline-block text-[10px] font-mono text-muted-foreground/80 px-1.5 py-0.5 rounded bg-muted/60 shrink-0">
                          Ctrl+Shift+N
                        </kbd>
                      </div>
                      <div className="w-full text-left">
                        <div className="text-sm font-semibold text-foreground group-hover:text-violet-400 transition-colors">
                          Orchestrate a Team
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">
                          Break work into tasks and run a multi-agent team in parallel.
                        </p>
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setShowPalette(true)}
                      className="group text-left items-stretch rounded-xl border border-border/80 bg-card/40 hover:bg-card/80 hover:border-emerald-500/40 p-4 transition-all flex flex-col gap-3 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/60"
                    >
                      <div className="w-full flex items-center justify-between gap-2">
                        <div className="h-8 w-8 rounded-lg bg-emerald-500/15 text-emerald-400 flex items-center justify-center shrink-0">
                          <FolderKanban className="h-4 w-4" />
                        </div>
                        <kbd className="hidden sm:inline-block text-[10px] font-mono text-muted-foreground/80 px-1.5 py-0.5 rounded bg-muted/60 shrink-0">
                          Ctrl+K
                        </kbd>
                      </div>
                      <div className="w-full text-left">
                        <div className="text-sm font-semibold text-foreground group-hover:text-emerald-400 transition-colors">
                          Workspace &amp; Projects
                        </div>
                        <p className="text-xs text-muted-foreground mt-0.5 line-clamp-2">
                          Jump to a project, switch chats, or run commands from anywhere.
                        </p>
                      </div>
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-xs text-muted-foreground">
                    <button
                      type="button"
                      onClick={() => openSettings("agents")}
                      className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-border/70 bg-card/40 hover:bg-accent/60 hover:text-foreground transition-colors"
                    >
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      <span>
                        {defaultAgent?.name ?? "Agent"} ready ·{" "}
                        {agentConnections.length}{" "}
                        {agentConnections.length === 1 ? "agent" : "agents"}{" "}
                        configured · {activeBackendLabel}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowBackends(true)}
                      className="hover:text-foreground transition-colors"
                    >
                      Manage servers
                    </button>
                    <span className="hidden sm:inline text-muted-foreground/60">
                      <kbd className="font-mono">Ctrl+K</kbd> Palette ·{" "}
                      <kbd className="font-mono">Ctrl+,</kbd> Settings
                    </span>
                  </div>
                </div>
              </div>
            );
          })()}
        </main>
      </div>
      </div>

      {showCreateProject && (
        <ProjectCreateModal
          onCreate={handleCreateProjectFromModal}
          onClose={() => {
            setPendingNewProjectForSessionId(null);
            setShowCreateProject(false);
          }}
        />
      )}

      {showSettings && (
        <SettingsModal
          settings={settings}
          appearance={appearance}
          customThemes={customThemes}
          systemPrefersDark={systemPrefersDarkState}
          initialTab={settingsInitialTab}
          onAgentsChanged={() => {
            listAgentConnections()
              .then(setAgentConnections)
              .catch(() => {});
          }}
          onVoiceLiveConfigChanged={(cfg) => {
            const enabled = Boolean(cfg.enabled);
            setVoiceLiveEnabled(enabled);
            voiceLiveControllerRef.current?.updateConfig(cfg);
            if (!enabled) {
              void voiceLiveControllerRef.current?.stop();
            }
          }}
          onUpdateSettings={(patch) =>
            setSettings((prev) => ({ ...prev, ...patch }))
          }
          onResetSettings={() => setSettings({ ...DEFAULT_SETTINGS })}
          onUpdateAppearance={updateAppearance}
          onResetAppearance={() => setAppearance(resetAppearance())}
          onSaveCustomTheme={handleSaveCustomTheme}
          onDeleteCustomTheme={handleDeleteCustomTheme}
          onOpenMemoryExplorer={() => {
            setShowSettings(false);
            setShowMemory(true);
          }}
          availableUpdate={availableUpdate}
          isInstallingUpdate={isInstallingUpdate}
          updateProgress={updateProgress}
          updateError={updateError}
          onInstallUpdate={handleInstallUpdate}
          onUpdateFound={(info) => {
            setAvailableUpdate(info);
            setUpdateBannerDismissed(false);
          }}
          onClose={() => setShowSettings(false)}
        />
      )}

      {showMemory && (
        <MemoryModal
          projects={projects}
          initialProjectId={selectedProjectId}
          onClose={() => setShowMemory(false)}
        />
      )}

      {showUsageReport && (
        <UsageReportModal
          onClose={() => setShowUsageReport(false)}
          onOpenSessionById={(sid) => {
            const target = allSessions.find((s) => s.id === sid);
            if (target) openSession(target, "focus");
          }}
        />
      )}

      {showMcpServers && (
        <McpServerPanel onClose={() => setShowMcpServers(false)} />
      )}

      {showBackends && (
        <BackendSwitcherPanel
          onClose={() => setShowBackends(false)}
          onBackendChanged={() => {
            setSelectedProjectId(null);
            setOpenSessions([]);
            setFocusedSessionId(null);
            setSessionActivity({});
            setBtwDrafts({});
            setActiveBackendState(getActiveBackendId());
          }}
        />
      )}

      {showPalette && (
        <CommandPalette
          projects={projects}
          sessionsByProject={sessionsByProject}
          standaloneSessions={visibleStandaloneSessions}
          onSelectProject={(id) => {
            setSelectedProjectId(id);
            setFocusedSessionId(null);
            refreshProjectSessions(id);
          }}
          onSelectSession={(sess) => openSession(sess, "focus")}
          onNewQuickChat={handleCreateStandaloneSession}
          onOpenAgents={() => openSettings("agents")}
          onOpenBackends={() => setShowBackends(true)}
          onOpenMemory={() => setShowMemory(true)}
          onOpenMcpServers={() => setShowMcpServers(true)}
          onOpenSettings={() => openSettings("chat")}
          appearance={appearance}
          customThemes={customThemes}
          systemPrefersDark={systemPrefersDarkState}
          onUpdateAppearance={updateAppearance}
          onOpenAppearanceSettings={() => openSettings("appearance")}
          onClose={() => setShowPalette(false)}
        />
      )}
      {voiceLiveEnabled && (
        <VoiceLivePill
          snapshot={voiceLiveSnapshot}
          subscribeAudioLevel={subscribeVoiceLiveAudioLevel}
          onStart={handleStartVoiceLive}
          onStop={handleStopVoiceLive}
          onSleep={handleSleepVoiceLive}
          onWake={handleWakeVoiceLive}
          onToggleMute={handleToggleVoiceLiveMute}
          onToggleInputMode={handleToggleVoiceLiveInputMode}
          onPushToTalkChange={handleVoiceLivePushToTalkChange}
          onInterrupt={handleVoiceLiveInterrupt}
          onConfirmAction={handleVoiceLiveConfirmAction}
          onOpenSettings={() => openSettings("voice")}
        />
      )}
      <FileDownloadsTray />
      <AppContextMenu />
    </div>
  );
}

export default App;
