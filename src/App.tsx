import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { listen as tauriListen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Bot,
  GripVertical,
  Plus,
  Server,
  X,
} from "lucide-react";
import {
  addTagToSession,
  createAgentConnection,
  createMessage,
  createProject,
  createSession,
  createSessionWorktree,
  createTag,
  delegateRemoteTask,
  deleteSession,
  deleteTag,
  disconnectSessionAcp,
  dismissInterruptedSessions,
  focusSessionWindow,
  getCustomThemes,
  getInboxSummary,
  getProjectActivityRollup,
  getSession,
  getUiPreferences,
  getUiSettings,
  getWorkflow,
  listActedCaptainCards,
  listActiveSessions,
  listAgentConnections,
  listAllPullRequests,
  listAllSessionTags,
  listInterruptedSessions,
  listNotifications,
  listProjects,
  listSessionsForProject,
  listStandaloneSessions,
  listTags,
  listTeamPresets,
  listWorkerNodes,
  nativeBrowserClose,
  nativeBrowserHide,
  onCaptainCardActed,
  onInboxUpdated,
  onInterruptedSessionsUpdated,
  onNotificationCreated,
  onNotificationUpdated,
  onProjectActivityUpdated,
  onSessionSnoozeUpdated,
  onWorkflowGateAwaiting,
  onWorkflowGateResolved,
  onWorkstreamQueueUpdated,
  openSessionWindow,
  openWorkspaceWindow,
  removeTagFromSession,
  respondAppControl,
  resumeInterruptedSessions,
  rolloverCaptainSession,
  saveCustomThemes,
  sendPrompt,
  setPinnedSessions,
  setProjectGroup,
  setProjectLifecycleStatus,
  setProjectPinned,
  snoozeSession,
  togglePinSession as apiTogglePinSession,
  unsnoozeSession,
  updateProject,
  updateProjectMcpServers,
  updateProjectMemory,
  updateSessionProject,
  updateSessionTitle,
  updateTag,
  updateUiAppearance,
  updateUiSettings,
} from "./api";
import {
  backendListen,
  extractPairingParams,
  getActiveBackendId,
  getActiveRemoteBackend,
  isTauriEnv,
  listRemoteBackends,
  pairRemoteBackend,
  removeRemoteBackend,
  setActiveBackendId,
  validateServerUrl,
} from "./backend";
import type {
  ActionNeededItem,
  InterruptedSessionInfo,
  AgentConnection,
  AppControlChangedEvent,
  AppControlRequestEvent,
  CaptainMemorySavedEvent,
  CaptainMessageEvent,
  ForkSessionResult,
  InboxSummary,
  NativeBrowserAgentOpenPayload,
  Notification as HelixNotification,
  PermissionRequestEvent,
  Project,
  ProjectActivitySummary,
  ProjectLifecycleStatus,
  Session,
  SessionSearchHit,
  Tag,
  TeamPreset,
  TeamworkNote,
  TeamworkRun,
  TeamworkTask,
  UiPreferencesUpdatedEvent,
  WorkflowRecord,
  WorkflowSummary,
} from "./types";
import {
  APP_CONTROL_CHANGED_EVENT,
  APP_CONTROL_REQUEST_EVENT,
  createDefaultAppControlDispatcher,
  SessionControlRegistry,
  type AppModalName,
  type AppShellControlContext,
  type SessionControlHandle,
} from "./appControl";
import { getNextCaptainTitle } from "./utils/captainTitle";
import {
  applyActedCaptainCardRecord,
  mergeActedCaptainCardsBySession,
  removeActedCaptainCard,
} from "./utils/actedCaptainCards";
import {
  DEFAULT_APPEARANCE,
  applyThemeToDocument,
  getLastResolvedTheme,
  hasStoredAppearance,
  hasStoredCustomThemes,
  loadAppearance,
  loadCustomThemes,
  resetAppearance,
  resolvePolarity,
  sanitizeAppearance,
  sanitizeCustomThemes,
  saveAppearance,
  saveCustomThemesToStorage,
  subscribeToSystemTheme,
  subscribeToThemeChanges,
  systemPrefersDark,
  type AppearanceSettings,
  type CustomTheme,
  type CustomThemeId,
} from "./themes";
import { syncDocumentBackgroundImage } from "./themeBackground";
import { cn } from "./lib/utils";
import { useAnimatedPresence } from "./utils/useAnimatedPresence";
import BackendSwitcherPanel from "./components/BackendSwitcherPanel";
import AppTooltipLayer from "./components/AppTooltipLayer";
import CommandPalette from "./components/CommandPalette";
import KeyboardShortcutsModal from "./components/KeyboardShortcutsModal";
import {
  hasOpenModalDialog,
  isComposingEvent,
  isEditableElement,
  isMacPlatform,
  isShortcutRecorderActive,
  isTerminalFocused,
} from "./utils/keyboard";
import AppContextMenu from "./components/AppContextMenu";
import FileDownloadsTray from "./components/FileDownloadsTray";
import DeleteRunningSessionModal, {
  getRunningSessionDeleteContext,
  type RunningSessionDeleteContext,
} from "./components/DeleteRunningSessionModal";
import McpServerPanel from "./components/McpServerPanel";
import MemoryModal from "./components/MemoryModal";
import ImportSessionsModal from "./components/ImportSessionsModal";
import PanelErrorBoundary from "./components/PanelErrorBoundary";
import ProjectCreateModal, {
  type ProjectCreatePayload,
} from "./components/ProjectCreateModal";
import ProjectWorkerSyncModal from "./components/ProjectWorkerSyncModal";
import PullRemoteProjectModal from "./components/PullRemoteProjectModal";
import ProjectDetail from "./components/ProjectDetail";
import MissionControlView, {
  type MissionControlTab,
} from "./components/MissionControlView";
import UnifiedInboxView from "./components/UnifiedInboxView";
import WorkflowLibraryView from "./components/workflows/WorkflowLibraryView";
import WorkflowEditorModal from "./components/workflows/WorkflowEditorModal";
import { extractWorkflowFromRun } from "./utils/extractWorkflowFromRun";
import {
  loadDismissedActionItemIds,
  parseCaptainMilestoneActionPayload,
  reconcileProjectActivitySummary,
  subscribeDismissedActionItemIds,
  syncDismissedActionItemIdsFromSummary,
  type OpenSessionTargetOptions,
} from "./components/ActionNeededCard";
import ProjectSidebar, {
  isTeamworkStatusWorking,
  type SessionActivity,
} from "./components/ProjectSidebar";
import SessionTabBar, {
  type CloseableTabRef,
  type IssueWorkspaceTab,
  type PullRequestWorkspaceTab,
} from "./components/SessionTabBar";
import {
  buildWorkspaceWindowDescriptor,
  parseDetachedWorkspaceParams,
  type DetachedWorkspaceParams,
} from "./components/DetachedWorkspaceWindow";
import AllIssuesView, {
  type InitialIssueProjectFilter,
  type OpenIssueTabTarget,
} from "./components/sourceControl/AllIssuesView";
import IssueDetailView from "./components/sourceControl/IssueDetailView";
import AllPullRequestsView, {
  type OpenPullRequestTabTarget,
} from "./components/sourceControl/AllPullRequestsView";
import { matchesPrQueue } from "./components/sourceControl/prUi";
import PullRequestDetailView from "./components/sourceControl/PullRequestDetailView";
import SessionView from "./components/SessionView";
import {
  clearNativeBrowserCacheForSession,
  clearPendingBrowserTransferOpen,
  isNativeBrowserPanelVisibleForSession,
  markPendingBrowserAutoOpen,
  markPendingBrowserTransferOpen,
  notifyNativeBrowserLayoutChanged,
} from "./components/BrowserPanel";
import { appendSessionDraft, clearSessionDraft } from "./utils/sessionDrafts";
import type { CaptainPlanPrefill } from "./utils/plannerHandoff";
import { stripMarkdown } from "./utils/stripMarkdown";
import { clearSessionScrollState } from "./utils/sessionScrollState";
import {
  clearAllCachedSessionMessages,
  clearCachedSessionMessages,
} from "./utils/sessionMessagesCache";
import { clearSessionSidePanelState } from "./utils/sessionSidePanelState";
import { clearSessionTeamworkCanvasTab } from "./utils/sessionTeamworkViewState";
import { clearPendingMessages } from "./utils/pendingMessages";
import { evictInlineImageCacheForSession } from "./components/MarkdownMessage";
import { pruneWorkerStreamSession } from "./components/teamwork/workerStreamStore";
import { playSoundAlert, type SoundAlertEvent } from "./utils/soundAlerts";
import { showSessionNotification } from "./utils/desktopNotifications";
import SettingsModal, { type SettingsTab } from "./components/SettingsModal";
import FirstRunWizardModal, {
  type FirstRunWizardCompletePayload,
} from "./components/FirstRunWizardModal";
import UsageReportModal from "./components/UsageReportModal";
import TitleBar, { type LayoutMode } from "./components/TitleBar";
import ConnectionStatusBanner from "./components/ConnectionStatusBanner";
import InterruptedSessionsBanner from "./components/InterruptedSessionsBanner";
import WorkspaceBootstrapState from "./components/WorkspaceBootstrapState";
import { useRemoteConnectionStatus } from "./hooks/useRemoteConnectionStatus";
import SimpleModeBar, {
  SimpleModeBottomNav,
  type SimpleModeNavView,
} from "./components/SimpleModeBar";
import CaptainSwitcher, {
  type CaptainUnreadKind,
} from "./components/CaptainSwitcher";
import NeedsAttentionDrawer from "./components/NeedsAttentionDrawer";
import { usePendingActions } from "./hooks/usePendingActions";
import {
  BrowserHistoryProvider,
  useBrowserNavigationHistory,
  useHistoryOverlay,
  type HelixRouteSnapshot,
} from "./hooks/useBrowserNavigationHistory";
import AdvancedModeBottomNav, {
  MobileAdvancedMoreSheet,
  MobileTabSwitcherSheet,
  type AdvancedBottomDestination,
  type TabActivityTone,
} from "./components/AdvancedModeBottomNav";
import { disambiguateCaptainTabTitles } from "./utils/captainTitle";
import { usePwaInstallPrompt } from "./pwa";
import {
  checkForAppUpdate,
  type UpdateInfo,
  type UpdateInstallStage,
} from "./updater";
import {
  clearPersistedWorkspace,
  DEFAULT_SETTINGS,
  hasStoredPinnedSessions,
  hasStoredSettings,
  loadPersistedWorkspace,
  loadPinnedSessions,
  loadSettings,
  matchesShortcut,
  sanitizePinnedSessionIds,
  sanitizeSettings,
  savePersistedWorkspace,
  savePinnedSessionsToStorage,
  saveSettings,
  type AppSettings,
  type UiMode,
  type WorkspaceShortcuts,
} from "./settings";
import { Button } from "./components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./components/ui/card";
import { Input } from "./components/ui/input";

const LAST_NEW_CHAT_PROJECT_STORAGE_KEY = "helix_last_new_chat_project_id";
const LAST_NEW_CHAT_NO_PROJECT_SENTINEL = "__none__";
const COMPLETION_PULSE_MS = 6000;
const ATTENTION_JUMP_SHORTCUT_LABEL = "Ctrl+Shift+A";
const UI_PREFERENCES_UPDATED_EVENT = "ui-preferences-updated";

function isAutomationRunNotification(notif: {
  actionPayloadJson?: string | null;
}): boolean {
  if (!notif.actionPayloadJson) return false;
  try {
    const payload = JSON.parse(notif.actionPayloadJson) as Record<
      string,
      unknown
    > | null;
    if (!payload || typeof payload !== "object") return false;
    const automationId = payload.automationId;
    const runId = payload.runId;
    return (
      typeof automationId === "string" &&
      automationId.trim().length > 0 &&
      typeof runId === "string" &&
      runId.trim().length > 0
    );
  } catch {
    return false;
  }
}

function computeWindowFocused(): boolean {
  if (typeof document === "undefined") return true;
  if (document.visibilityState === "hidden") return false;
  if (typeof document.hasFocus === "function") {
    return document.hasFocus();
  }
  return true;
}

function getAttentionPriority(activity?: SessionActivity): 1 | 2 | 3 | null {
  if (!activity) return null;
  if (activity.hasPendingPermission) return 1;
  if (activity.completionState === "error") return 2;
  if (activity.completionState === "finished") return 3;
  return null;
}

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
  const { t } = useTranslation([
    "missionControl",
    "navigation",
    "common",
    "workflows",
  ]);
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
  const [bootstrapStatus, setBootstrapStatus] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const bootstrapStatusRef = useRef<"loading" | "ready" | "error">("loading");
  bootstrapStatusRef.current = bootstrapStatus;
  const loadProjectsGenerationRef = useRef(0);
  const loadProjectsRef = useRef<
    (options?: { isInitial?: boolean }) => Promise<void>
  >(async () => {});
  const {
    status: remoteConnectionStatus,
    retry: retryRemoteConnectionAction,
  } = useRemoteConnectionStatus();
  const [workerNodes, setWorkerNodes] = useState<
    import("./types").WorkerNode[]
  >([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null,
  );
  const [openSessions, setOpenSessions] = useState<Session[]>([]);
  const [openProjectTabIds, setOpenProjectTabIds] = useState<string[]>([]);
  const [focusedProjectTabId, setFocusedProjectTabId] = useState<string | null>(
    null,
  );
  const [openPrTabs, setOpenPrTabs] = useState<PullRequestWorkspaceTab[]>([]);
  const [prReviewBadgeCount, setPrReviewBadgeCount] = useState<number>(0);
  const [focusedPrTabId, setFocusedPrTabId] = useState<string | null>(null);
  const [openIssueTabs, setOpenIssueTabs] = useState<IssueWorkspaceTab[]>([]);
  const [focusedIssueTabId, setFocusedIssueTabId] = useState<string | null>(
    null,
  );
  const [initialIssueProjectFilter, setInitialIssueProjectFilter] =
    useState<InitialIssueProjectFilter | null>(null);
  const [openMissionControlTab, setOpenMissionControlTab] =
    useState<boolean>(true);
  const [showMissionControl, setShowMissionControl] = useState<boolean>(false);
  const [missionControlNavTarget, setMissionControlNavTarget] = useState<{
    tab: MissionControlTab;
    taskStatusFilter: "active" | "needs_review" | "running" | "queued" | "all";
    taskProjectFilter: string;
    nonce: number;
  } | null>(null);
  const [openInboxTab, setOpenInboxTab] = useState<boolean>(false);
  const [showInbox, setShowInbox] = useState<boolean>(false);
  const [showWorkflows, setShowWorkflows] = useState<boolean>(false);
  const [workflowsLibraryProjectId, setWorkflowsLibraryProjectId] = useState<
    string | null
  >(null);
  const [workflowsRefreshKey, setWorkflowsRefreshKey] = useState<number>(0);
  const [teamPresets, setTeamPresets] = useState<TeamPreset[]>([]);
  const [workflowEditorState, setWorkflowEditorState] = useState<{
    open: boolean;
    initialRecord: WorkflowRecord | null;
    initialYaml: string | null;
    initialSlug: string | null;
    initialTitle: string | null;
    projectId: string | null;
    initialAiBuilderOpen: boolean;
  }>({
    open: false,
    initialRecord: null,
    initialYaml: null,
    initialSlug: null,
    initialTitle: null,
    projectId: null,
    initialAiBuilderOpen: false,
  });
  const [pendingWorkflowSelection, setPendingWorkflowSelection] = useState<{
    sessionId: string;
    workflow: WorkflowSummary;
    nonce: number;
  } | null>(null);
  const [needsAttentionDrawerOpen, setNeedsAttentionDrawerOpen] =
    useState<boolean>(false);
  const [inboxSummary, setInboxSummary] = useState<InboxSummary | null>(null);
  const inboxSummarySeqRef = useRef(0);
  const [unreadNotifications, setUnreadNotifications] = useState<
    HelixNotification[]
  >([]);
  const unreadNotificationsSeqRef = useRef(0);
  const [dismissedActionIds, setDismissedActionIds] = useState<Set<string>>(() =>
    loadDismissedActionItemIds(),
  );

  useEffect(() => subscribeDismissedActionItemIds(setDismissedActionIds), []);

  // Global Alt+A shortcut toggles the Needs Attention Slide-Over Drawer (Concept B)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isComposingEvent(e)) return;
      if (
        isEditableElement(e.target) ||
        isEditableElement(document.activeElement)
      ) {
        return;
      }
      if (isTerminalFocused(e.target)) return;
      if (isShortcutRecorderActive()) return;
      if (
        e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey &&
        (e.key.toLowerCase() === "a" || e.code === "KeyA")
      ) {
        // Allow Alt+A to close our own drawer, but do not open over another modal
        const isOurDrawerOpen = Boolean(
          document.querySelector('[data-needs-attention-drawer="true"]'),
        );
        if (!isOurDrawerOpen && hasOpenModalDialog()) return;
        e.preventDefault();
        setNeedsAttentionDrawerOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  const [projectActivityById, setProjectActivityById] = useState<
    Record<string, ProjectActivitySummary>
  >({});
  const detachedSessionIdsRef = useRef<Set<string>>(new Set());
  const detachingSessionIdsRef = useRef<Set<string>>(new Set());
  const [detachingSessionIds, setDetachingSessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const detachingWorkspaceKeysRef = useRef<Set<string>>(new Set());
  const pendingIdleCloseNativeBrowserIdsRef = useRef<Set<string>>(new Set());
  const visibleSessionIdsRef = useRef<Set<string>>(new Set());
  const [focusedSessionId, setFocusedSessionId] = useState<string | null>(
    null,
  );
  const [layoutMode, setLayoutMode] = useState<LayoutMode>("single");
  const layoutModeRef = useRef<LayoutMode>(layoutMode);
  layoutModeRef.current = layoutMode;
  const [splitPair, setSplitPair] = useState<{
    parentId: string;
    childId: string;
    returnToSingleOnClose: boolean;
  } | null>(null);
  const splitPairRef = useRef<{
    parentId: string;
    childId: string;
    returnToSingleOnClose: boolean;
  } | null>(null);
  splitPairRef.current = splitPair;
  const updateLayoutMode = (next: LayoutMode) => {
    layoutModeRef.current = next;
    setLayoutMode(next);
  };
  const handleChangeLayoutMode = (next: LayoutMode) => {
    splitPairRef.current = null;
    setSplitPair(null);
    updateLayoutMode(next);
  };
  const hadInitialStoredSettingsRef = useRef<boolean>(hasStoredSettings());
  const hadInitialStoredAppearanceRef = useRef<boolean>(hasStoredAppearance());
  const hadInitialStoredCustomThemesRef = useRef<boolean>(
    hasStoredCustomThemes(),
  );
  const hadInitialStoredPinnedSessionsRef = useRef<boolean>(
    hasStoredPinnedSessions(),
  );
  const [pinnedSessionIds, setPinnedSessionIds] = useState<string[]>(() =>
    loadPinnedSessions(),
  );
  useEffect(() => {
    savePinnedSessionsToStorage(pinnedSessionIds);
  }, [pinnedSessionIds]);
  const [sessionActivity, setSessionActivity] = useState<
    Record<string, SessionActivity>
  >({});
  const [captainInitialSavedMemories, setCaptainInitialSavedMemories] =
    useState<Record<string, CaptainMemorySavedEvent[]>>({});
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
  const [workerSyncProject, setWorkerSyncProject] = useState<Project | null>(null);
  const [showPullRemoteProject, setShowPullRemoteProject] = useState(false);
  const [showImportSessions, setShowImportSessions] = useState(false);
  const [pendingNewProjectForSessionId, setPendingNewProjectForSessionId] =
    useState<string | null>(null);
  const [showMcpServers, setShowMcpServers] = useState(false);
  const [showMemory, setShowMemory] = useState(false);
  const [showUsageReport, setShowUsageReport] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] =
    useState<SettingsTab>("chat");
  const openSettings = (tab: SettingsTab = "chat") => {
    setSettingsInitialTab(tab);
    setShowSettings(true);
  };
  const [availableUpdate, setAvailableUpdate] = useState<UpdateInfo | null>(
    null,
  );
  const [isInstallingUpdate, setIsInstallingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  const [updateStage, setUpdateStage] = useState<UpdateInstallStage | null>(
    null,
  );
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [interruptedSessions, setInterruptedSessions] = useState<
    InterruptedSessionInfo[]
  >([]);
  const [popoutError, setPopoutError] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [uiPreferencesHydrated, setUiPreferencesHydrated] = useState(false);
  const uiPreferencesHydratedRef = useRef(false);
  uiPreferencesHydratedRef.current = uiPreferencesHydrated;
  const [preferencesRetryNonce, setPreferencesRetryNonce] = useState(0);
  const [manualOnboardingOpen, setManualOnboardingOpen] = useState(false);
  const isSimpleMode = settings.uiMode === "simple";
  type SimpleOverlayEntry =
    | { kind: "session"; session: Session; backLabel: string }
    | { kind: "project"; projectId: string; backLabel: string };
  const [simpleOverlayStack, setSimpleOverlayStack] = useState<
    SimpleOverlayEntry[]
  >([]);
  const topSimpleOverlay =
    simpleOverlayStack[simpleOverlayStack.length - 1] ?? null;
  const [simpleShowInbox, setSimpleShowInbox] = useState(false);
  useEffect(() => {
    if (!isSimpleMode) {
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
    }
  }, [isSimpleMode]);
  const [unreadCaptainSessions, setUnreadCaptainSessions] = useState<
    Record<string, CaptainUnreadKind>
  >({});
  const [pendingPlanPrefill, setPendingPlanPrefill] = useState<{
    sessionId: string;
    prefill: CaptainPlanPrefill;
  } | null>(null);
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(max-width: 767px)").matches;
  });
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => !isMobile);
  const handleTeamworkDrawerOpened = useCallback(() => {
    if (typeof window !== "undefined" && window.innerWidth < 1280) {
      setSidebarOpen(false);
    }
  }, []);
  const [mobileTabSwitcherOpen, setMobileTabSwitcherOpen] = useState(false);
  const [mobileMoreSheetOpen, setMobileMoreSheetOpen] = useState(false);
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
  const customThemesRef = useRef<CustomTheme[]>(customThemes);
  customThemesRef.current = customThemes;
  const [appearance, setAppearance] = useState<AppearanceSettings>(() =>
    loadAppearance(),
  );
  const [systemPrefersDarkState, setSystemPrefersDarkState] =
    useState<boolean>(() => systemPrefersDark());
  const darkMode =
    resolvePolarity(appearance, systemPrefersDarkState) === "dark";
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

  const commitSettings = useCallback(
    (updater: AppSettings | ((prev: AppSettings) => AppSettings)) => {
      setSettings((prev) => {
        const next = sanitizeSettings(
          typeof updater === "function" ? updater(prev) : updater,
        );
        saveSettings(next);
        if (!needsWebPairing && typeof updateUiSettings === "function") {
          void Promise.resolve(updateUiSettings(next)).catch(() => {});
        }
        return next;
      });
    },
    [needsWebPairing],
  );

  const commitAppearance = useCallback(
    (
      updater:
        | AppearanceSettings
        | ((prev: AppearanceSettings) => AppearanceSettings),
    ) => {
      setAppearance((prev) => {
        const rawNext = typeof updater === "function" ? updater(prev) : updater;
        const next =
          sanitizeAppearance(rawNext, customThemesRef.current) ?? rawNext;
        saveAppearance(next);
        if (!needsWebPairing && typeof updateUiAppearance === "function") {
          void Promise.resolve(updateUiAppearance(next)).catch(() => {});
        }
        return next;
      });
    },
    [needsWebPairing],
  );

  const updateAppearance = useCallback(
    (patch: Partial<AppearanceSettings>) => {
      commitAppearance((prev) => ({ ...prev, ...patch }));
    },
    [commitAppearance],
  );

  const setDarkMode = useCallback(
    (dark: boolean) => {
      commitAppearance((prev) => ({
        ...prev,
        colorMode: dark ? "dark" : "light",
      }));
    },
    [commitAppearance],
  );

  const togglePinSession = useCallback(
    (sessionId: string) => {
      const trimmed = sessionId.trim();
      if (!trimmed) return;
      setPinnedSessionIds((prev) => {
        const next = prev.includes(trimmed)
          ? prev.filter((id) => id !== trimmed)
          : [trimmed, ...prev];
        savePinnedSessionsToStorage(next);
        return next;
      });
      if (!needsWebPairing && typeof apiTogglePinSession === "function") {
        void Promise.resolve(apiTogglePinSession(trimmed))
          .then((updated) => {
            if (!Array.isArray(updated)) return;
            const sanitized = sanitizePinnedSessionIds(updated);
            savePinnedSessionsToStorage(sanitized);
            setPinnedSessionIds(sanitized);
          })
          .catch(() => {});
      }
    },
    [needsWebPairing],
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(max-width: 767px)");
    const update = (matches: boolean) => {
      setIsMobile(matches);
      if (matches) {
        setSidebarOpen(false);
      } else {
        setMobileTabSwitcherOpen(false);
        setMobileMoreSheetOpen(false);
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
        customThemesRef.current = next;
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
        const next = { ...prev, darkPreset: nextDark, lightPreset: nextLight };
        saveAppearance(next);
        if (!needsWebPairing && typeof updateUiAppearance === "function") {
          void Promise.resolve(updateUiAppearance(next)).catch(() => {});
        }
        return next;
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

  // Keep the document background image in sync for both committed themes and
  // live previews in CustomThemeEditorModal across local and remote backends.
  useEffect(() => {
    const syncCurrent = () => {
      if (needsWebPairing) {
        syncDocumentBackgroundImage(undefined, activeBackendId);
        return;
      }
      const resolved = getLastResolvedTheme();
      syncDocumentBackgroundImage(
        resolved?.preset.backgroundImage,
        activeBackendId,
      );
    };
    syncCurrent();
    return subscribeToThemeChanges(syncCurrent);
  }, [activeBackendId, needsWebPairing]);

  const reloadCustomThemes = useCallback(async (): Promise<CustomTheme[]> => {
    if (needsWebPairing) return loadCustomThemes();
    try {
      const remote = await getCustomThemes();
      const sanitizedRemote = sanitizeCustomThemes(remote);
      saveCustomThemesToStorage(sanitizedRemote);
      setCustomThemes(sanitizedRemote);
      setAppearance((prev) => sanitizeAppearance(prev, sanitizedRemote) ?? prev);
      return sanitizedRemote;
    } catch {
      return loadCustomThemes();
    }
  }, [needsWebPairing]);

  useEffect(() => {
    if (needsWebPairing) {
      setUiPreferencesHydrated(false);
      return;
    }
    let cancelled = false;
    let hydratedSuccessfully = false;

    const fallbackCustomThemesOnly = () => {
      if (typeof getCustomThemes !== "function") return;
      Promise.resolve(getCustomThemes())
        .then((remote) => {
          if (cancelled || !Array.isArray(remote)) return;
          const sanitizedRemote = sanitizeCustomThemes(remote);
          if (sanitizedRemote.length > 0) {
            saveCustomThemesToStorage(sanitizedRemote);
            customThemesRef.current = sanitizedRemote;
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
    };

    if (typeof getUiPreferences !== "function") {
      fallbackCustomThemesOnly();
      setUiPreferencesHydrated(true);
      return () => {
        cancelled = true;
      };
    }

    Promise.resolve(getUiPreferences())
      .then((snapshot) => {
        if (cancelled) return;
        hydratedSuccessfully = true;
        if (!snapshot || typeof snapshot !== "object") {
          fallbackCustomThemesOnly();
          return;
        }

        // 1. Custom themes (hydrate first so appearance customThemeId validation succeeds)
        let effectiveThemes: CustomTheme[];
        if (snapshot.hasSavedCustomThemes) {
          effectiveThemes = sanitizeCustomThemes(snapshot.customThemes);
          saveCustomThemesToStorage(effectiveThemes);
          customThemesRef.current = effectiveThemes;
          setCustomThemes(effectiveThemes);
        } else {
          effectiveThemes = loadCustomThemes();
          if (
            effectiveThemes.length > 0 ||
            hadInitialStoredCustomThemesRef.current
          ) {
            void Promise.resolve(saveCustomThemes(effectiveThemes)).catch(() => {});
          }
        }

        // 2. UI Settings
        if (snapshot.hasSavedSettings) {
          const remoteSettings = sanitizeSettings(snapshot.settings);
          saveSettings(remoteSettings);
          setSettings(remoteSettings);
        } else if (hadInitialStoredSettingsRef.current) {
          const localSettings = loadSettings();
          if (typeof updateUiSettings === "function") {
            void Promise.resolve(updateUiSettings(localSettings)).catch(() => {});
          }
        }

        // 3. Appearance
        if (snapshot.hasSavedAppearance) {
          const remoteAppearance =
            sanitizeAppearance(snapshot.appearance, effectiveThemes) ?? {
              ...DEFAULT_APPEARANCE,
            };
          saveAppearance(remoteAppearance);
          setAppearance(remoteAppearance);
        } else if (hadInitialStoredAppearanceRef.current) {
          const localAppearance = loadAppearance(effectiveThemes);
          if (typeof updateUiAppearance === "function") {
            void Promise.resolve(updateUiAppearance(localAppearance)).catch(
              () => {},
            );
          }
        } else if (snapshot.hasSavedCustomThemes) {
          setAppearance((prev) => sanitizeAppearance(prev, effectiveThemes) ?? prev);
        }

        // 4. Pinned sessions
        if (snapshot.hasSavedPinnedSessions) {
          const remotePinned = sanitizePinnedSessionIds(snapshot.pinnedSessionIds);
          savePinnedSessionsToStorage(remotePinned);
          setPinnedSessionIds(remotePinned);
        } else if (hadInitialStoredPinnedSessionsRef.current) {
          const localPinned = loadPinnedSessions();
          if (typeof setPinnedSessions === "function") {
            void Promise.resolve(setPinnedSessions(localPinned)).catch(() => {});
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          fallbackCustomThemesOnly();
        }
      })
      .finally(() => {
        if (!cancelled && hydratedSuccessfully) {
          setUiPreferencesHydrated(true);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeBackendId, needsWebPairing, preferencesRetryNonce]);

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

  const isWindowFocusedRef = useRef<boolean>(computeWindowFocused());
  const focusedSessionIdRef = useRef<string | null>(focusedSessionId);
  focusedSessionIdRef.current = focusedSessionId;
  const isOnChatSurface =
    !simpleShowInbox &&
    !topSimpleOverlay &&
    !showInbox &&
    !showMissionControl &&
    !focusedPrTabId &&
    !focusedIssueTabId &&
    !focusedProjectTabId &&
    openSessions.length > 0;
  const isOnChatSurfaceRef = useRef<boolean>(isOnChatSurface);
  isOnChatSurfaceRef.current = isOnChatSurface;

  useEffect(() => {
    if (!isOnChatSurface || !focusedSessionId) return;
    setUnreadCaptainSessions((prev) => {
      if (!(focusedSessionId in prev)) return prev;
      const next = { ...prev };
      delete next[focusedSessionId];
      return next;
    });
  }, [isOnChatSurface, focusedSessionId]);
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const openSessionsRef = useRef<Session[]>(openSessions);
  openSessionsRef.current = openSessions;
  const allSessionsRef = useRef<Session[]>([]);
  const openSessionRef = useRef<
    (
      session: Session,
      mode: "focus" | "tile" | "split",
      options?: { parentSessionId?: string; focusComposer?: boolean },
    ) => void
  >(() => {});

  const clearSessionCompletion = useCallback(
    (sessionIds: string | string[]) => {
      const ids = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
      if (ids.length === 0) return;
      setSessionActivity((prev) => {
        let changed = false;
        let next: Record<string, SessionActivity> | null = null;
        for (const id of ids) {
          const existing = prev[id];
          if (
            !existing ||
            (existing.completionState == null &&
              existing.completionPulseUntil == null)
          ) {
            continue;
          }
          if (!next) next = { ...prev };
          next[id] = {
            ...existing,
            completionState: null,
            completionPulseUntil: null,
          };
          changed = true;
        }
        return changed && next ? next : prev;
      });
    },
    [],
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }
    const syncFocusAndClear = (focused: boolean) => {
      isWindowFocusedRef.current = focused;
      if (focused && focusedSessionIdRef.current) {
        clearSessionCompletion(focusedSessionIdRef.current);
      }
    };
    const handleFocus = () => {
      syncFocusAndClear(document.visibilityState !== "hidden");
    };
    const handleBlur = () => {
      isWindowFocusedRef.current = false;
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        isWindowFocusedRef.current = false;
      } else {
        const hasFocus =
          typeof document.hasFocus === "function" ? document.hasFocus() : true;
        syncFocusAndClear(hasFocus);
      }
    };
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [clearSessionCompletion]);

  useEffect(() => {
    if (focusedSessionId) {
      clearSessionCompletion(focusedSessionId);
    }
  }, [focusedSessionId, clearSessionCompletion]);

  const triggerSessionAlert = useCallback(
    (sessionId: string, event: SoundAlertEvent) => {
      const curSettings = settingsRef.current;
      const isBackgroundTab = focusedSessionIdRef.current !== sessionId;
      const isWindowUnfocused = !isWindowFocusedRef.current;
      const isAttentionUnfocused = isBackgroundTab || isWindowUnfocused;

      if (curSettings.soundAlertsEnabled) {
        const eventEnabled =
          event === "finished"
            ? curSettings.soundAlertOnFinish
            : event === "error"
              ? curSettings.soundAlertOnError
              : curSettings.soundAlertOnPermission;
        if (
          eventEnabled &&
          (!curSettings.soundAlertOnlyWhenUnfocused || isAttentionUnfocused)
        ) {
          playSoundAlert(event, {
            preset: curSettings.soundAlertPreset,
            volume: curSettings.soundAlertVolume,
          });
        }
      }

      if (curSettings.desktopNotificationsEnabled && isWindowUnfocused) {
        const session =
          openSessionsRef.current.find((s) => s.id === sessionId) ??
          allSessionsRef.current.find((s) => s.id === sessionId);
        const sessionTitle = session?.title || "Helix session";
        const title =
          event === "finished"
            ? "Run finished"
            : event === "error"
              ? "Run failed"
              : "Permission required";
        showSessionNotification({
          title,
          body: sessionTitle,
          tag: `helix-session-${sessionId}`,
          onClick: () => {
            const latest =
              openSessionsRef.current.find((s) => s.id === sessionId) ??
              allSessionsRef.current.find((s) => s.id === sessionId);
            if (latest) {
              openSessionRef.current(latest, "focus");
            } else {
              setFocusedSessionId(sessionId);
              clearSessionCompletion(sessionId);
            }
          },
        });
      }
    },
    [clearSessionCompletion],
  );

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
      openMissionControlTab,
      openInboxTab,
      focusedWorkspaceTab: showInbox
        ? "inbox"
        : showMissionControl
          ? "mission_control"
          : null,
    });
  }, [
    openSessions,
    focusedSessionId,
    layoutMode,
    openMissionControlTab,
    openInboxTab,
    showMissionControl,
    showInbox,
    settings.rememberOpenSessions,
    activeBackendId,
    needsWebPairing,
  ]);

  const prevActiveBackendIdForCacheRef = useRef<string>(activeBackendId);
  useEffect(() => {
    if (prevActiveBackendIdForCacheRef.current !== activeBackendId) {
      prevActiveBackendIdForCacheRef.current = activeBackendId;
      clearAllCachedSessionMessages();
    }
  }, [activeBackendId]);

  useEffect(() => {
    if (!isTauriEnv() && !getActiveRemoteBackend()) {
      setAvailableUpdate(null);
      return;
    }
    let active = true;
    setAvailableUpdate(null);
    checkForAppUpdate()
      .then((info) => {
        if (active && info) setAvailableUpdate(info);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeBackendId]);

  const handleCheckForUpdates = async () => {
    const info = await checkForAppUpdate();
    if (info) {
      setAvailableUpdate(info);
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
    setUpdateStage("downloading");
    availableUpdate
      .install(
        (pct) => setUpdateProgress(pct),
        (status) => setUpdateStage(status.stage),
      )
      .catch((err) => {
        setUpdateError(err instanceof Error ? err.message : String(err));
        setIsInstallingUpdate(false);
        setUpdateStage(null);
      });
  };

  const quickChatShortcutRef = useRef<() => void>(() => {});
  const teamworkShortcutRef = useRef<() => void>(() => {});
  const jumpAttentionShortcutRef = useRef<() => void>(() => {});
  const workspaceShortcutsRef = useRef<{
    shortcuts: WorkspaceShortcuts;
    openMissionControl: () => void;
    openInbox: () => void;
    openPullRequests: () => void;
    openIssues: () => void;
    toggleSidebar: () => void;
    stepTab: (delta: -1 | 1) => void;
    jumpToTabIndex: (index: number) => void;
    toggleShortcutsModal: () => void;
    openShortcutsModal: () => void;
    restoreActiveComposerFocus: () => void;
    isDesktopApp: boolean;
  }>({
    shortcuts: settings.workspaceShortcuts,
    openMissionControl: () => {},
    openInbox: () => {},
    openPullRequests: () => {},
    openIssues: () => {},
    toggleSidebar: () => {},
    stepTab: () => {},
    jumpToTabIndex: () => {},
    toggleShortcutsModal: () => {},
    openShortcutsModal: () => {},
    restoreActiveComposerFocus: () => {},
    isDesktopApp: isTauriEnv(),
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isComposingEvent(e)) return;
      if (isShortcutRecorderActive()) return;

      const ws = workspaceShortcutsRef.current;

      // Yield global shortcuts while the interactive terminal has focus (e.g. Ctrl+B for tmux on Win/Linux).
      // On macOS, Cmd+B does not collide with terminal Ctrl+B so allow toggling sidebar via Meta.
      if (isTerminalFocused(e.target)) {
        if (
          isMacPlatform() &&
          e.metaKey &&
          !e.ctrlKey &&
          matchesShortcut(e, ws.shortcuts.toggleSidebar)
        ) {
          e.preventDefault();
          if (e.repeat) return;
          ws.toggleSidebar();
        }
        return;
      }

      if (matchesShortcut(e, ws.shortcuts.missionControl)) {
        e.preventDefault();
        if (e.repeat) return;
        ws.openMissionControl();
        return;
      }
      if (matchesShortcut(e, ws.shortcuts.inbox)) {
        e.preventDefault();
        if (e.repeat) return;
        ws.openInbox();
        return;
      }
      if (matchesShortcut(e, ws.shortcuts.pullRequests)) {
        e.preventDefault();
        if (e.repeat) return;
        ws.openPullRequests();
        return;
      }
      if (matchesShortcut(e, ws.shortcuts.issues)) {
        e.preventDefault();
        if (e.repeat) return;
        ws.openIssues();
        return;
      }
      if (matchesShortcut(e, ws.shortcuts.toggleSidebar)) {
        e.preventDefault();
        if (e.repeat) return;
        ws.toggleSidebar();
        return;
      }
      if (matchesShortcut(e, ws.shortcuts.previousTab)) {
        e.preventDefault();
        if (e.repeat) return;
        ws.stepTab(-1);
        return;
      }
      if (matchesShortcut(e, ws.shortcuts.nextTab)) {
        e.preventDefault();
        if (e.repeat) return;
        ws.stepTab(1);
        return;
      }
      if (matchesShortcut(e, ws.shortcuts.openShortcutsModal)) {
        e.preventDefault();
        if (e.repeat) return;
        ws.toggleShortcutsModal();
        return;
      }
      if (
        e.key === "?" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !isEditableElement(e.target) &&
        !hasOpenModalDialog()
      ) {
        e.preventDefault();
        if (e.repeat) return;
        ws.openShortcutsModal();
        return;
      }
      // Desktop-only Mod+1..9 direct tab jump (avoid hijacking web browser tabs)
      if (
        ws.isDesktopApp &&
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey
      ) {
        let digit: number | null = null;
        if (/^[1-9]$/.test(e.key)) {
          digit = Number(e.key);
        } else if (e.code && /^Digit[1-9]$/.test(e.code)) {
          digit = Number(e.code.slice(5));
        }
        if (digit !== null) {
          e.preventDefault();
          if (e.repeat) return;
          ws.jumpToTabIndex(digit - 1);
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowPalette((prev) => {
          if (prev) {
            ws.restoreActiveComposerFocus();
          }
          return !prev;
        });
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === ",") {
        e.preventDefault();
        setShowSettings((v) => !v);
      } else if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "a"
      ) {
        e.preventDefault();
        if (e.repeat) return;
        jumpAttentionShortcutRef.current();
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
    setUiPreferencesHydrated(false);
    setBootstrapStatus("loading");
    setProjects([]);
    setSessionsByProject({});
    setStandaloneSessions([]);
    setAgentConnections([]);
    setEphemeralQuickChatIds([]);
    if (!needsWebPairing) {
      void loadProjects({ isInitial: true });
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
      clearCachedSessionMessages(id);
      cleanupSessionNativeBrowser(id);
      pruneWorkerStreamSession(id);
      void deleteSession(id).catch(() => {});
    }
  };

  const [tags, setTags] = useState<Tag[]>([]);
  const [sessionTagIds, setSessionTagIds] = useState<Record<string, string[]>>(
    {},
  );
  const [scrollToMessageRequest, setScrollToMessageRequest] = useState<{
    sessionId: string;
    messageId?: string | null;
    notificationId?: string | null;
    token: number;
  } | null>(null);

  const queueScrollToMessage = useCallback(
    (sessionId: string, options?: OpenSessionTargetOptions) => {
      const messageId = options?.messageId?.trim() || null;
      const notificationId = options?.notificationId?.trim() || null;
      if (!messageId && !notificationId) return;
      setScrollToMessageRequest((prev) => ({
        sessionId,
        messageId,
        notificationId,
        token: (prev?.token ?? 0) + 1,
      }));
    },
    [],
  );

  const handleScrollToMessageHandled = useCallback((token: number) => {
    setScrollToMessageRequest((prev) =>
      prev && prev.token === token ? null : prev,
    );
  }, []);

  const handleCreateTag = async (name: string, color: string): Promise<Tag> => {
    const created = await createTag(name, color);
    setTags((prev) =>
      [...prev, created].sort((a, b) => a.name.localeCompare(b.name)),
    );
    return created;
  };

  const handleUpdateTag = async (
    id: string,
    name: string,
    color: string,
  ): Promise<Tag> => {
    const updated = await updateTag(id, name, color);
    setTags((prev) =>
      prev
        .map((t) => (t.id === updated.id ? updated : t))
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
    return updated;
  };

  const handleDeleteTag = async (id: string): Promise<void> => {
    await deleteTag(id);
    setTags((prev) => prev.filter((t) => t.id !== id));
    setSessionTagIds((prev) => {
      const next: Record<string, string[]> = {};
      for (const [sid, ids] of Object.entries(prev)) {
        const filtered = ids.filter((tid) => tid !== id);
        if (filtered.length > 0) next[sid] = filtered;
      }
      return next;
    });
  };

  const handleToggleSessionTag = async (
    sessionId: string,
    tagId: string,
  ): Promise<void> => {
    const current = sessionTagIds[sessionId] ?? [];
    const hasTag = current.includes(tagId);
    const updatedTags = hasTag
      ? await removeTagFromSession(sessionId, tagId)
      : await addTagToSession(sessionId, tagId);
    setSessionTagIds((prev) => ({
      ...prev,
      [sessionId]: updatedTags.map((t) => t.id),
    }));
  };

  const handleSessionForked = (
    sourceSessionId: string,
    result: ForkSessionResult,
  ) => {
    const forked = result.session;
    handleSessionUpdated(forked);
    const inheritedTags = sessionTagIds[sourceSessionId];
    if (inheritedTags && inheritedTags.length > 0) {
      setSessionTagIds((prev) => ({
        ...prev,
        [forked.id]: [...inheritedTags],
      }));
    }
    openSession(forked, "focus");
  };

  const handleSelectSearchHit = async (hit: SessionSearchHit) => {
    let target = allSessions.find((s) => s.id === hit.sessionId);
    if (!target) {
      try {
        target = await getSession(hit.sessionId);
        handleSessionUpdated(target);
      } catch {
        return;
      }
    }
    openSession(target, "focus");
    if (hit.messageId) {
      const messageId = hit.messageId;
      setScrollToMessageRequest((prev) => ({
        sessionId: target!.id,
        messageId,
        token: (prev?.token ?? 0) + 1,
      }));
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
    const activeTeamworkSessions = new Set<string>();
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
      backendListen<CaptainMessageEvent>("captain-message", (event) => {
        const payload = event.payload;
        if (!payload?.sessionId || !payload.message) return;
        const msg = payload.message;
        if (msg.visibility === "internal" || msg.role === "user") return;
        const sid = payload.sessionId;
        if (isOnChatSurfaceRef.current && focusedSessionIdRef.current === sid) {
          return;
        }
        let unreadKind: CaptainUnreadKind = "update";
        if (msg.metadata_json) {
          try {
            const meta = JSON.parse(msg.metadata_json) as {
              captainMessageKind?: string;
            };
            if (meta?.captainMessageKind === "milestone") {
              unreadKind = "milestone";
            }
          } catch {
            // ignore malformed metadata
          }
        }
        setUnreadCaptainSessions((prev) => {
          const existing = prev[sid];
          if (existing === "milestone" || existing === unreadKind) {
            return prev;
          }
          return { ...prev, [sid]: unreadKind };
        });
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

        const completionKind: "finished" | "error" | null =
          payload.type === "error"
            ? "error"
            : payload.type === "stop"
              ? "finished"
              : null;
        const shouldMarkCompletion =
          completionKind !== null &&
          (focusedSessionIdRef.current !== sessionId ||
            !isWindowFocusedRef.current);
        const completionPulseUntil = shouldMarkCompletion
          ? Date.now() + COMPLETION_PULSE_MS
          : null;

        setSessionActivity((prev) => {
          const existing = prev[sessionId];
          const nextPromptLoading = startsOrStreams;
          const nextTeamworkRunning = Boolean(existing?.isTeamworkRunning);
          const nextCompletionState = startsOrStreams
            ? null
            : completionKind !== null
              ? shouldMarkCompletion
                ? completionKind
                : null
              : (existing?.completionState ?? null);
          const nextCompletionPulseUntil = startsOrStreams
            ? null
            : completionKind !== null
              ? completionPulseUntil
              : (existing?.completionPulseUntil ?? null);
          return {
            ...prev,
            [sessionId]: {
              hasPendingPermission: existing?.hasPendingPermission ?? false,
              mode: existing?.mode,
              model: existing?.model,
              isPromptLoading: nextPromptLoading,
              isTeamworkRunning: existing?.isTeamworkRunning,
              isLoading: nextPromptLoading || nextTeamworkRunning,
              completionState: nextCompletionState,
              completionPulseUntil: nextCompletionPulseUntil,
            },
          };
        });

        if (completionKind !== null) {
          triggerSessionAlert(sessionId, completionKind);
        }
      }),
    );

    register(
      backendListen<TeamworkRun>("teamwork:run_updated", (event) => {
        const run = event.payload;
        if (!run?.session_id) return;
        const sessionId = run.session_id;
        touchSessionTimestamp(sessionId);
        const working = isTeamworkStatusWorking(run.status);
        const wasWorking = activeTeamworkSessions.has(sessionId);
        if (working) {
          activeTeamworkSessions.add(sessionId);
        } else {
          activeTeamworkSessions.delete(sessionId);
        }

        const completionKind: "finished" | "error" | null =
          !working && wasWorking
            ? run.status === "completed"
              ? "finished"
              : run.status === "failed" || run.status === "cancelled"
                ? "error"
                : null
            : null;
        const shouldMarkCompletion =
          completionKind !== null &&
          (focusedSessionIdRef.current !== sessionId ||
            !isWindowFocusedRef.current);
        const completionPulseUntil = shouldMarkCompletion
          ? Date.now() + COMPLETION_PULSE_MS
          : null;

        setSessionActivity((prev) => {
          const existing = prev[sessionId];
          const nextPromptLoading = Boolean(existing?.isPromptLoading);
          const nextTaskRunning = Boolean(existing?.isTaskRunning);
          const nextCompletionState = working
            ? null
            : completionKind !== null
              ? shouldMarkCompletion
                ? completionKind
                : null
              : (existing?.completionState ?? null);
          const nextCompletionPulseUntil = working
            ? null
            : completionKind !== null
              ? completionPulseUntil
              : (existing?.completionPulseUntil ?? null);
          return {
            ...prev,
            [sessionId]: {
              hasPendingPermission: existing?.hasPendingPermission ?? false,
              mode: existing?.mode,
              model: existing?.model,
              isPromptLoading: existing?.isPromptLoading,
              isTeamworkRunning: working,
              isTaskRunning: nextTaskRunning,
              isLoading: nextPromptLoading || working || nextTaskRunning,
              completionState: nextCompletionState,
              completionPulseUntil: nextCompletionPulseUntil,
            },
          };
        });

        if (completionKind !== null) {
          triggerSessionAlert(sessionId, completionKind);
        }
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
                isTaskRunning: existing?.isTaskRunning,
                mode: existing?.mode,
                model: existing?.model,
                completionState: existing?.completionState ?? null,
                completionPulseUntil: existing?.completionPulseUntil ?? null,
                hasPendingPermission: true,
              };
            }
            return next;
          });
          triggerSessionAlert(targetIds[0], "permission");
        },
      ),
    );

    register(
      backendListen<{
        projectId?: string;
        taskId?: string;
        status?: string;
        sessionId?: string | null;
      }>("task-queue-updated", (event) => {
        const payload = event.payload;
        const sessionId = payload?.sessionId;
        const status = payload?.status;
        if (!sessionId || !status) return;
        const isRunning = status === "running";
        setSessionActivity((prev) => {
          const existing = prev[sessionId];
          const wasLoading = Boolean(existing?.isLoading);
          const isPromptLoading = Boolean(existing?.isPromptLoading);
          const isTeamworkRunning = Boolean(
            existing?.isTeamworkRunning || activeTeamworkSessions.has(sessionId),
          );
          const nextIsLoading = isPromptLoading || isTeamworkRunning || isRunning;
          let nextCompletionState = existing?.completionState ?? null;
          let nextCompletionPulseUntil = existing?.completionPulseUntil ?? null;
          if (nextIsLoading) {
            nextCompletionState = null;
            nextCompletionPulseUntil = null;
          } else if (wasLoading) {
            if (status === "failed") {
              nextCompletionState = "error";
              nextCompletionPulseUntil = Date.now() + 8000;
            } else if (status === "needs_review" || status === "done") {
              nextCompletionState = "finished";
              nextCompletionPulseUntil = Date.now() + 8000;
            }
          }
          return {
            ...prev,
            [sessionId]: {
              ...existing,
              hasPendingPermission: existing?.hasPendingPermission ?? false,
              isPromptLoading,
              isTeamworkRunning,
              isTaskRunning: isRunning,
              isLoading: nextIsLoading,
              completionState: nextCompletionState,
              completionPulseUntil: nextCompletionPulseUntil,
            },
          };
        });
      }),
    );

    const syncActiveSessions = async () => {
      try {
        const summary = await listActiveSessions?.();
        if (!active || !summary) return;
        const promptSet = new Set(summary.promptSessionIds ?? []);
        const teamworkSet = new Set(summary.teamworkSessionIds ?? []);
        const taskSet = new Set(summary.taskSessionIds ?? []);
        const permSet = new Set(summary.pendingPermissionSessionIds ?? []);
        activeTeamworkSessions.clear();
        for (const id of teamworkSet) {
          activeTeamworkSessions.add(id);
        }
        setSessionActivity((prev) => {
          const next: Record<string, SessionActivity> = {};
          const allIds = new Set([
            ...Object.keys(prev),
            ...promptSet,
            ...teamworkSet,
            ...taskSet,
            ...permSet,
          ]);
          for (const id of allIds) {
            const existing = prev[id];
            const isPromptLoading = promptSet.has(id);
            const isTeamworkRunning = teamworkSet.has(id);
            const isTaskRunning = taskSet.has(id);
            const isLoading = isPromptLoading || isTeamworkRunning || isTaskRunning;
            const hasPendingPermission = summary.pendingPermissionSessionIds
              ? permSet.has(id)
              : (existing?.hasPendingPermission ?? false);
            const completionState = isLoading
              ? null
              : (existing?.completionState ?? null);
            const completionPulseUntil = isLoading
              ? null
              : (existing?.completionPulseUntil ?? null);
            if (
              !isLoading &&
              !hasPendingPermission &&
              !existing?.mode &&
              !existing?.model &&
              !completionState
            ) {
              continue;
            }
            next[id] = {
              hasPendingPermission,
              mode: existing?.mode,
              model: existing?.model,
              isPromptLoading,
              isTeamworkRunning,
              isTaskRunning,
              isLoading,
              completionState,
              completionPulseUntil,
            };
          }
          return next;
        });
      } catch {
        // ignore if unsupported or offline
      }
    };

    const syncInterruptedSessions = async () => {
      try {
        const list = await listInterruptedSessions?.();
        if (!active || !Array.isArray(list)) return;
        setInterruptedSessions(list);
      } catch {
        // ignore if unsupported or offline
      }
    };

    void syncActiveSessions();
    void syncInterruptedSessions();

    register(
      onInterruptedSessionsUpdated?.(() => {
        void syncInterruptedSessions();
      }) ?? Promise.resolve(() => {}),
    );

    // A queued resume can be cancelled from the workstream queue UI; refresh the banner
    // list so a still-interrupted session reappears as recoverable.
    register(
      onWorkstreamQueueUpdated?.(() => {
        void syncInterruptedSessions();
      }) ?? Promise.resolve(() => {}),
    );

    register(
      backendListen("ws-connected", () => {
        void syncActiveSessions();
        void syncInterruptedSessions();
        if (bootstrapStatusRef.current === "error") {
          setBootstrapStatus("loading");
          void loadProjectsRef.current({ isInitial: true });
        }
        if (!uiPreferencesHydratedRef.current) {
          setPreferencesRetryNonce((n) => n + 1);
        }
      }),
    );

    register(
      backendListen("ws-reconnected", () => {
        void syncActiveSessions();
        void syncInterruptedSessions();
        const needsInitialBootstrap = bootstrapStatusRef.current !== "ready";
        if (needsInitialBootstrap) {
          setBootstrapStatus("loading");
        }
        void loadProjectsRef.current({ isInitial: needsInitialBootstrap });
        if (!uiPreferencesHydratedRef.current) {
          setPreferencesRetryNonce((n) => n + 1);
        }
      }),
    );

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [activeBackendId, needsWebPairing, triggerSessionAlert]);

  const loadProjects = async (options?: { isInitial?: boolean }) => {
    const generation = ++loadProjectsGenerationRef.current;
    const isInitialBootstrap =
      options?.isInitial === true || bootstrapStatusRef.current !== "ready";
    try {
      const safeOptionalCall = <T,>(
        invoke: () => Promise<T> | undefined,
      ): Promise<T | null> => {
        try {
          const result = invoke();
          return result ? Promise.resolve(result).catch(() => null) : Promise.resolve(null);
        } catch {
          return Promise.resolve(null);
        }
      };

      const [
        projectsResult,
        agentsResult,
        standaloneResult,
        tagsResult,
        tagAssignmentsResult,
        workerNodesResult,
        teamPresetsResult,
      ] = await Promise.allSettled([
        listProjects(),
        listAgentConnections(),
        listStandaloneSessions(),
        safeOptionalCall(() => listTags()),
        safeOptionalCall(() => listAllSessionTags()),
        safeOptionalCall(() => listWorkerNodes?.()),
        safeOptionalCall(() => listTeamPresets?.()),
      ]);

      if (generation !== loadProjectsGenerationRef.current) return;

      if (
        projectsResult.status === "rejected" ||
        agentsResult.status === "rejected"
      ) {
        const failure =
          projectsResult.status === "rejected"
            ? projectsResult.reason
            : agentsResult.status === "rejected"
              ? agentsResult.reason
              : new Error("Workspace bootstrap failed");
        console.error("Failed to load projects:", failure);
        if (isInitialBootstrap) {
          setBootstrapStatus("error");
        }
        return;
      }

      const data = projectsResult.value;
      const agents = agentsResult.value;

      const entries = await Promise.all(
        data.map(async (p) => {
          try {
            const list = await listSessionsForProject(p.id);
            return [p.id, list] as const;
          } catch {
            return [p.id, [] as Session[]] as const;
          }
        }),
      );
      if (generation !== loadProjectsGenerationRef.current) return;

      const projectSessionMap: Record<string, Session[]> =
        Object.fromEntries(entries);
      setProjects(data);
      setSessionsByProject(projectSessionMap);

      let standaloneList: Session[] = [];
      if (standaloneResult.status === "fulfilled") {
        standaloneList = standaloneResult.value;
        setStandaloneSessions(standaloneList);
      } else if (isInitialBootstrap) {
        setStandaloneSessions([]);
        setEphemeralQuickChatIds([]);
      }

      if (
        tagsResult.status === "fulfilled" &&
        tagAssignmentsResult.status === "fulfilled" &&
        Array.isArray(tagsResult.value) &&
        Array.isArray(tagAssignmentsResult.value)
      ) {
        setTags(tagsResult.value);
        const tagMap: Record<string, string[]> = {};
        for (const item of tagAssignmentsResult.value) {
          (tagMap[item.sessionId] ??= []).push(item.tagId);
        }
        setSessionTagIds(tagMap);
      }

      setAgentConnections(agents);
      if (workerNodesResult.status === "fulfilled") {
        setWorkerNodes(
          Array.isArray(workerNodesResult.value) ? workerNodesResult.value : [],
        );
      } else if (isInitialBootstrap) {
        setWorkerNodes([]);
      }
      if (teamPresetsResult.status === "fulfilled") {
        setTeamPresets(
          Array.isArray(teamPresetsResult.value) ? teamPresetsResult.value : [],
        );
      } else if (isInitialBootstrap) {
        setTeamPresets([]);
      }

      if (!hasRestoredWorkspaceRef.current) {
        hasRestoredWorkspaceRef.current = true;
        if (settingsRef.current.uiMode === "simple") {
          const existingWorkspaceCaptain =
            standaloneList.find((s) => s.session_kind === "captain") ??
            Object.values(projectSessionMap)
              .flat()
              .find((s) => s.session_kind === "captain") ??
            null;
          setShowMissionControl(false);
          setShowInbox(false);
          if (existingWorkspaceCaptain) {
            setOpenSessions([existingWorkspaceCaptain]);
            setFocusedSessionId(existingWorkspaceCaptain.id);
            setSelectedProjectId(existingWorkspaceCaptain.project_id);
          } else {
            void handleCreateCaptainSession(null);
          }
        } else if (rememberOpenSessionsRef.current) {
          const saved = loadPersistedWorkspace(activeBackendId);
          if (saved) {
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
            const restoredInbox = Boolean(saved.openInboxTab);
            const hasSavedWorkspaceTabs =
              saved.openMissionControlTab !== undefined ||
              saved.openInboxTab !== undefined;
            const restoredMc = hasSavedWorkspaceTabs
              ? Boolean(saved.openMissionControlTab)
              : restored.length === 0;
            const willHaveAnyTab =
              restored.length > 0 || restoredInbox || restoredMc;
            setOpenMissionControlTab(willHaveAnyTab ? restoredMc : true);
            setOpenInboxTab(restoredInbox);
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
            if (saved.focusedWorkspaceTab === "inbox" && restoredInbox) {
              setShowInbox(true);
              setShowMissionControl(false);
            } else if (
              saved.focusedWorkspaceTab === "mission_control" &&
              restoredMc
            ) {
              setShowMissionControl(true);
              setShowInbox(false);
            } else if (restored.length === 0 && restoredInbox && !restoredMc) {
              setShowInbox(true);
              setShowMissionControl(false);
            }
          }
        }
      } else {
        const refreshedMap = new Map<string, Session>();
        for (const list of Object.values(projectSessionMap)) {
          for (const s of list) refreshedMap.set(s.id, s);
        }
        for (const s of standaloneList) {
          refreshedMap.set(s.id, s);
        }
        if (refreshedMap.size > 0) {
          setOpenSessions((prev) =>
            prev.map((s) => refreshedMap.get(s.id) ?? s),
          );
        }
      }

      setBootstrapStatus("ready");
    } catch (err) {
      if (generation !== loadProjectsGenerationRef.current) return;
      console.error("Failed to load projects:", err);
      if (isInitialBootstrap) {
        setBootstrapStatus("error");
      }
    }
  };
  loadProjectsRef.current = loadProjects;

  const handleRetryConnection = useCallback(() => {
    retryRemoteConnectionAction();
    if (bootstrapStatusRef.current !== "ready") {
      setBootstrapStatus("loading");
      void loadProjectsRef.current({ isInitial: true });
    }
    if (!uiPreferencesHydratedRef.current) {
      setPreferencesRetryNonce((n) => n + 1);
    }
  }, [retryRemoteConnectionAction]);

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

  const getSimpleRootBackLabel = (): string => {
    if (simpleShowInbox) return t("simpleDrawer.backToInbox");
    if (focusedPrTabId) return t("simpleDrawer.backToPrs");
    if (focusedIssueTabId) return t("simpleDrawer.backToIssues");
    if (showMissionControl) return t("simpleDrawer.backToMissionControl");
    return t("simpleDrawer.backToCaptain");
  };

  const getNextSimpleBackLabel = (
    stack: SimpleOverlayEntry[],
    explicit?: string,
  ): string => {
    if (explicit) return explicit;
    const prevTop = stack[stack.length - 1];
    if (!prevTop) return getSimpleRootBackLabel();
    if (prevTop.kind === "project") {
      const pname =
        projects.find((p) => p.id === prevTop.projectId)?.name ??
        t("simpleDrawer.projectFallback");
      return t("simpleDrawer.backToTarget", { target: pname });
    }
    return `Back to ${prevTop.session.title || "Session"}`;
  };

  const pushSimpleOverlaySession = (
    session: Session,
    explicitBackLabel?: string,
  ) => {
    if (session.session_kind === "captain") {
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setShowMissionControl(false);
      setShowInbox(false);
      setFocusedProjectTabId(null);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      openSession(session, "focus");
      return;
    }
    setSimpleOverlayStack((prev) => {
      const top = prev[prev.length - 1];
      if (top && top.kind === "session" && top.session.id === session.id) {
        return [
          ...prev.slice(0, -1),
          {
            ...top,
            session,
            ...(explicitBackLabel ? { backLabel: explicitBackLabel } : {}),
          },
        ];
      }
      const filtered = prev.filter(
        (item) => !(item.kind === "session" && item.session.id === session.id),
      );
      return [
        ...filtered,
        {
          kind: "session",
          session,
          backLabel: getNextSimpleBackLabel(filtered, explicitBackLabel),
        },
      ];
    });
  };

  const pushSimpleOverlayProject = (
    projectId: string,
    explicitBackLabel?: string,
  ) => {
    setSelectedProjectId(projectId);
    void refreshProjectSessions(projectId);
    setSimpleOverlayStack((prev) => [
      ...prev,
      {
        kind: "project",
        projectId,
        backLabel: getNextSimpleBackLabel(prev, explicitBackLabel),
      },
    ]);
  };

  const openProjectTab = (projectId: string) => {
    if (isSimpleMode) {
      pushSimpleOverlayProject(projectId);
      return;
    }
    setSelectedProjectId(projectId);
    setOpenProjectTabIds((prev) =>
      prev.includes(projectId) ? prev : [...prev, projectId],
    );
    setFocusedProjectTabId(projectId);
    setFocusedPrTabId(null);
    setFocusedIssueTabId(null);
    setShowMissionControl(false);
    setShowInbox(false);
    setShowWorkflows(false);
    void refreshProjectSessions(projectId);
    if (isMobile) setSidebarOpen(false);
  };

  const closeProjectTab = (projectId: string) => {
    setOpenProjectTabIds((prev) => {
      const idx = prev.findIndex((id) => id === projectId);
      const next = prev.filter((id) => id !== projectId);
      setFocusedProjectTabId((cur) => {
        if (cur !== projectId) return cur;
        if (next.length === 0) {
          if (
            openSessions.length === 0 &&
            openPrTabs.length === 0 &&
            openIssueTabs.length === 0
          ) {
            if (openInboxTab) {
              setShowInbox(true);
            } else {
              setOpenMissionControlTab(true);
              setShowMissionControl(true);
            }
          }
          return null;
        }
        return next[Math.max(0, idx - 1)] ?? next[0];
      });
      return next;
    });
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
    openProjectTab(project.id);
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
    openProjectTab(created.id);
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

  const handleTogglePinProject = async (project: Project) => {
    try {
      const updated = await setProjectPinned(project.id, !project.pinned);
      handleProjectUpdated(updated);
    } catch {
      // ignore
    }
  };

  const handleSetProjectLifecycle = async (
    project: Project,
    status: ProjectLifecycleStatus,
  ) => {
    try {
      const updated = await setProjectLifecycleStatus(project.id, status);
      handleProjectUpdated(updated);
      refreshInboxSummary();
      refreshProjectActivityRollup();
    } catch {
      // ignore
    }
  };

  const handleSetProjectGroup = async (
    project: Project,
    groupName: string | null,
  ) => {
    try {
      const updated = await setProjectGroup(project.id, groupName);
      handleProjectUpdated(updated);
    } catch {
      // ignore
    }
  };

  const handleProjectDeleted = (id: string) => {
    const projectSessionIds = new Set<string>();
    for (const s of openSessions) {
      if (s.project_id === id) projectSessionIds.add(s.id);
    }
    for (const s of sessionsByProject[id] ?? []) {
      projectSessionIds.add(s.id);
    }
    for (const sid of projectSessionIds) {
      clearCachedSessionMessages(sid);
    }
    setProjects((prev) => prev.filter((p) => p.id !== id));
    setOpenSessions((prev) => prev.filter((s) => s.project_id !== id));
    setSessionsByProject((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setProjectActivityById((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    closeProjectTab(id);
    if (selectedProjectId === id) {
      setSelectedProjectId(null);
    }
    refreshInboxSummary();
    refreshProjectActivityRollup();
  };

  const handleDelegateToAgent = async (
    parentSession: Session,
    opts: {
      agentConnectionId: string;
      prompt: string;
      useWorktree: boolean;
      targetNodeId?: string | null;
      targetNodeIds?: string[];
      keepAlive?: boolean;
    },
  ) => {
    const remoteNodeIds =
      opts.targetNodeIds && opts.targetNodeIds.length > 0
        ? opts.targetNodeIds
        : opts.targetNodeId
          ? [opts.targetNodeId]
          : [];

    if (remoteNodeIds.length > 0) {
      const results = await Promise.all(
        remoteNodeIds.map((nodeId) =>
          delegateRemoteTask({
            parentSessionId: parentSession.id,
            targetNodeId: nodeId,
            prompt: opts.prompt,
            agentConnectionId: opts.agentConnectionId || null,
            useWorktree: opts.useWorktree,
            keepAlive: Boolean(opts.keepAlive),
            detach: true,
          }),
        ),
      );
      if (parentSession.project_id) {
        await refreshProjectSessions(parentSession.project_id);
      } else {
        await loadProjects();
      }
      for (const result of results) {
        try {
          const child = await getSession(result.sessionId);
          openSession(child, "split", { parentSessionId: parentSession.id });
        } catch {
          // Ignore if mirror session cannot be fetched immediately
        }
      }
      return results[0];
    }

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
    if (isSimpleMode) {
      pushSimpleOverlaySession(child, "Back to Captain");
    } else {
      openSession(child, "split", { parentSessionId: parentSession.id });
    }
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
    const cleanQuote = quote ? stripMarkdown(quote) : "";
    const titleSource = stripMarkdown(question || cleanQuote);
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
          quote: cleanQuote || quote,
          parentTitle: parentSession.title,
          parentContext: opts.context?.trim() || undefined,
        },
      }));
      if (isSimpleMode) {
        pushSimpleOverlaySession(child, "Back to Captain");
      } else {
        openSession(child, "split", {
          parentSessionId: parentSession.id,
          focusComposer: true,
        });
      }
      return;
    }
    if (isSimpleMode) {
      pushSimpleOverlaySession(child, "Back to Captain");
    } else {
      openSession(child, "split", { parentSessionId: parentSession.id });
    }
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
    splitPairRef.current = null;
    setSplitPair(null);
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
    };
  };

  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      const pending = pendingTileDragRef.current;
      let activeId = draggedTileId;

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
    window.addEventListener("pointercancel", handlePointerEnd);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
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

  const resolveSplitPairOnClose = (
    closedIds: Set<string>,
    remainingSessions: Session[],
  ) => {
    const activePair = splitPairRef.current;
    if (!activePair) {
      return {
        preferredFocusId: null as string | null,
        shouldReturnToSingle: false,
      };
    }
    if (closedIds.has(activePair.childId)) {
      splitPairRef.current = null;
      setSplitPair(null);
      const parentStillOpen = remainingSessions.some(
        (s) => s.id === activePair.parentId,
      );
      return {
        preferredFocusId: parentStillOpen ? activePair.parentId : null,
        shouldReturnToSingle:
          activePair.returnToSingleOnClose &&
          layoutModeRef.current === "split",
      };
    }
    if (closedIds.has(activePair.parentId)) {
      splitPairRef.current = null;
      setSplitPair(null);
    }
    return {
      preferredFocusId: null as string | null,
      shouldReturnToSingle: false,
    };
  };

  const openSessionInMainWindow = (
    session: Session,
    mode: "focus" | "tile" | "split",
    options?: { parentSessionId?: string; focusComposer?: boolean },
  ) => {
    clearSessionCompletion(session.id);
    const currentOpen = openSessionsRef.current;
    const alreadyOpen = currentOpen.some((s) => s.id === session.id);
    const nextLength = alreadyOpen ? currentOpen.length : currentOpen.length + 1;
    const currentLayoutMode = layoutModeRef.current;

    startTransition(() => {
      setSelectedProjectId(session.project_id);
      setOpenSessions((prev) => {
        const exists = prev.some((s) => s.id === session.id);
        let next: Session[];
        if (exists) {
          next = prev;
        } else if (options?.parentSessionId) {
          const parentIdx = prev.findIndex(
            (s) => s.id === options.parentSessionId,
          );
          if (parentIdx >= 0) {
            next = [
              ...prev.slice(0, parentIdx + 1),
              session,
              ...prev.slice(parentIdx + 1),
            ];
          } else {
            next = [...prev, session];
          }
        } else {
          next = [...prev, session];
        }
        openSessionsRef.current = next;
        return next;
      });
      if (mode === "tile") {
        splitPairRef.current = null;
        setSplitPair(null);
        if (nextLength === 2 && currentLayoutMode === "single") {
          updateLayoutMode("split");
        } else if (nextLength >= 3 && currentLayoutMode !== "grid") {
          updateLayoutMode("grid");
        }
      } else if (mode === "split") {
        const shouldSwitchToSplit =
          currentLayoutMode === "single" && nextLength >= 2;
        if (shouldSwitchToSplit) {
          updateLayoutMode("split");
        }
        if (
          options?.parentSessionId &&
          options.parentSessionId !== session.id &&
          currentLayoutMode !== "grid"
        ) {
          const nextPair = {
            parentId: options.parentSessionId,
            childId: session.id,
            returnToSingleOnClose: shouldSwitchToSplit,
          };
          splitPairRef.current = nextPair;
          setSplitPair(nextPair);
        }
      }
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      setFocusedProjectTabId(null);
      setShowMissionControl(false);
      setShowInbox(false);
      setShowWorkflows(false);
      setFocusedSessionId(session.id);
      if (mode === "focus" || options?.focusComposer) {
        requestComposerFocus(session.id);
      }
    });
    if (isMobile) {
      setSidebarOpen(false);
    }
  };

  const openSession = (
    session: Session,
    mode: "focus" | "tile" | "split",
    options?: { parentSessionId?: string; focusComposer?: boolean },
  ) => {
    if (detachedSessionIdsRef.current.has(session.id)) {
      void focusSessionWindow(session.id).then((focused) => {
        if (!focused) {
          detachedSessionIdsRef.current.delete(session.id);
          openSessionInMainWindow(session, mode, options);
        }
      });
      if (isMobile) {
        setSidebarOpen(false);
      }
      return;
    }
    openSessionInMainWindow(session, mode, options);
  };
  openSessionRef.current = openSession;

  const handleOpenSessionInSimpleOverlay = async (
    sessionId: string,
    hintProjectId?: string | null,
    options?: OpenSessionTargetOptions,
  ) => {
    const existing = allSessions.find((s) => s.id === sessionId);
    let target: Session | undefined = existing;
    if (!target) {
      try {
        if (hintProjectId) {
          const list = await listSessionsForProject(hintProjectId);
          target = list.find((s) => s.id === sessionId);
          if (target) {
            setSessionsByProject((prev) => ({
              ...prev,
              [hintProjectId]: list,
            }));
          }
        }
        if (!target) {
          const standalone = await listStandaloneSessions();
          target = standalone.find((s) => s.id === sessionId);
          if (target) {
            setStandaloneSessions(standalone);
          }
        }
        if (!target && typeof getSession === "function") {
          target = (await getSession(sessionId)) ?? undefined;
        }
      } catch {
        // Ignore transient fetch errors
      }
    }
    if (!target) return;
    pushSimpleOverlaySession(target);
    queueScrollToMessage(target.id, options);
  };

  const handleSendToCaptainInSimpleMode = async (
    projectId: string | null,
    prompt: string,
  ) => {
    setSimpleOverlayStack([]);
    setSimpleShowInbox(false);
    setShowMissionControl(false);
    setShowInbox(false);
    setShowWorkflows(false);
    setFocusedProjectTabId(null);
    setFocusedPrTabId(null);
    setFocusedIssueTabId(null);

    const existingCaptain =
      (projectId
        ? allSessions.find(
            (s) => s.session_kind === "captain" && s.project_id === projectId,
          )
        : null) ??
      allSessions.find((s) => s.session_kind === "captain" && !s.project_id) ??
      allSessions.find((s) => s.session_kind === "captain") ??
      null;

    if (existingCaptain) {
      appendSessionDraft(existingCaptain.id, prompt);
      openSession(existingCaptain, "focus", { focusComposer: true });
      return;
    }

    const created = await handleCreateCaptainSession(projectId);
    if (created) {
      appendSessionDraft(created.id, prompt);
    }
  };

  const handleSendToPlanner = async (prefill: CaptainPlanPrefill) => {
    setSimpleOverlayStack([]);
    setSimpleShowInbox(false);
    setShowMissionControl(false);
    setShowInbox(false);
    setShowWorkflows(false);
    setFocusedProjectTabId(null);
    setFocusedPrTabId(null);
    setFocusedIssueTabId(null);

    const targetProjectId = prefill.projectId ?? null;
    const matchingProjectCaptain = targetProjectId
      ? allSessions.find(
          (s) =>
            s.session_kind === "captain" && s.project_id === targetProjectId,
        ) ?? null
      : null;
    const workspaceCaptain =
      allSessions.find((s) => s.session_kind === "captain" && !s.project_id) ??
      null;
    const activeCaptain =
      openSessions.find(
        (s) => s.id === focusedSessionId && s.session_kind === "captain",
      ) ?? null;

    let targetCaptain =
      matchingProjectCaptain ??
      workspaceCaptain ??
      (isSimpleMode
        ? activeCaptain ??
          allSessions.find((s) => s.session_kind === "captain") ??
          null
        : null);

    if (!targetCaptain) {
      targetCaptain = await handleCreateCaptainSession(null);
    }
    if (!targetCaptain) return;

    setPendingPlanPrefill({
      sessionId: targetCaptain.id,
      prefill,
    });
    openSession(targetCaptain, "focus");
  };

  const handleChangeUiMode = (nextMode: UiMode) => {
    commitSettings((prev) => ({ ...prev, uiMode: nextMode }));
    setSimpleOverlayStack([]);
    setSimpleShowInbox(false);
    if (nextMode === "simple") {
      setShowMissionControl(false);
      setShowInbox(false);
      setFocusedProjectTabId(null);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      const currentFocused = openSessions.find(
        (s) => s.id === focusedSessionId,
      );
      if (currentFocused?.session_kind === "captain") {
        return;
      }
      const existingWorkspaceCaptain =
        allSessions.find((s) => s.session_kind === "captain" && !s.project_id) ??
        allSessions.find((s) => s.session_kind === "captain") ??
        null;
      if (existingWorkspaceCaptain) {
        openSession(existingWorkspaceCaptain, "focus");
      } else {
        void handleCreateCaptainSession(null);
      }
    }
  };

  const handleOnboardingSkip = () => {
    setManualOnboardingOpen(false);
    commitSettings((prev) => ({ ...prev, onboardingCompleted: true }));
  };

  const handleCreateProjectFromWizard = async (payload: {
    name: string;
    workingDir: string;
    defaultAgentConnectionId: string | null;
  }): Promise<Project> => {
    const created = await createProject(
      payload.name,
      "",
      "",
      payload.workingDir,
    );
    if (payload.defaultAgentConnectionId) {
      await updateProject(
        created.id,
        payload.name,
        "",
        "",
        payload.workingDir,
        payload.defaultAgentConnectionId,
        "{}",
        "ask",
      ).catch(() => {});
    }
    await loadProjects();
    return created;
  };

  const handleOnboardingComplete = (payload: FirstRunWizardCompletePayload) => {
    setManualOnboardingOpen(false);
    commitSettings((prev) => ({
      ...prev,
      onboardingCompleted: true,
      uiMode: payload.uiMode,
    }));
    setSimpleOverlayStack([]);
    setSimpleShowInbox(false);
    void listAgentConnections()
      .then(setAgentConnections)
      .catch(() => {});

    if (payload.uiMode === "simple" || payload.forceWorkspaceCaptain) {
      setShowMissionControl(false);
      setShowInbox(false);
      setFocusedProjectTabId(null);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      const existingWorkspaceCaptain =
        allSessions.find((s) => s.session_kind === "captain" && !s.project_id) ??
        allSessions.find((s) => s.session_kind === "captain") ??
        null;
      if (existingWorkspaceCaptain) {
        openSession(existingWorkspaceCaptain, "focus");
      } else {
        void handleCreateCaptainSession(null);
      }
    } else {
      setOpenMissionControlTab(true);
      setShowMissionControl(true);
      setShowInbox(false);
      setFocusedProjectTabId(null);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      if (payload.createdProject) {
        setSelectedProjectId(payload.createdProject.id);
      }
    }
  };

  const showOnboardingWizard =
    !needsWebPairing &&
    (manualOnboardingOpen ||
      (uiPreferencesHydrated &&
        bootstrapStatus === "ready" &&
        !settings.onboardingCompleted));

  const handleOpenSessionById = async (
    sessionId: string,
    hintProjectId?: string | null,
    options?: OpenSessionTargetOptions,
  ) => {
    const existing = allSessions.find((s) => s.id === sessionId);
    if (existing) {
      openSession(existing, "focus");
      queueScrollToMessage(existing.id, options);
      return;
    }
    try {
      let found: Session | undefined;
      if (hintProjectId) {
        const list = await listSessionsForProject(hintProjectId);
        found = list.find((s) => s.id === sessionId);
        if (found) {
          setSessionsByProject((prev) => ({
            ...prev,
            [hintProjectId]: list,
          }));
        }
      }
      if (!found) {
        const standalone = await listStandaloneSessions();
        found = standalone.find((s) => s.id === sessionId);
        if (found) {
          setStandaloneSessions(standalone);
        }
      }
      if (!found && typeof getSession === "function") {
        found = (await getSession(sessionId)) ?? undefined;
      }
      if (found) {
        openSession(found, "focus");
        queueScrollToMessage(found.id, options);
      }
    } catch {
      // Ignore transient fetch errors
    }
  };

  useEffect(() => {
    if (!popoutError || typeof window === "undefined") return;
    const timer = window.setTimeout(() => setPopoutError(null), 6000);
    return () => window.clearTimeout(timer);
  }, [popoutError]);

  const showPopoutError = useCallback((err: unknown) => {
    const detail =
      err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : "";
    setPopoutError(
      detail.trim()
        ? `Failed to open pop-out window: ${detail.trim()}`
        : "Failed to open pop-out window.",
    );
  }, []);

  const detachSessionToWindow = async (
    session: Session,
    options?: { closeSimpleOverlay?: boolean },
  ): Promise<boolean> => {
    if (detachingSessionIdsRef.current.has(session.id)) {
      return false;
    }
    detachingSessionIdsRef.current.add(session.id);
    setDetachingSessionIds((prev) => {
      if (prev.has(session.id)) return prev;
      const next = new Set(prev);
      next.add(session.id);
      return next;
    });

    try {
      if (isNativeBrowserPanelVisibleForSession(session.id)) {
        markPendingBrowserTransferOpen(session.id);
      }
      try {
        await openSessionWindow(session.id, session.title);
      } catch (err) {
        clearPendingBrowserTransferOpen(session.id);
        console.error("Failed to open detached session window:", err);
        showPopoutError(err);
        return false;
      }
      markQuickChatActive(session.id);
      detachedSessionIdsRef.current.add(session.id);
      if (options?.closeSimpleOverlay) {
        setSimpleOverlayStack((prev) =>
          prev.filter(
            (item) => !(item.kind === "session" && item.session.id === session.id),
          ),
        );
      }
      setOpenSessions((prev) => {
        const next = prev.filter((s) => s.id !== session.id);
        const { preferredFocusId, shouldReturnToSingle } =
          resolveSplitPairOnClose(new Set([session.id]), next);
        if (focusedSessionId === session.id) {
          setFocusedSessionId(
            preferredFocusId ?? next[next.length - 1]?.id ?? null,
          );
        }
        if (
          (next.length <= 1 || shouldReturnToSingle) &&
          layoutModeRef.current !== "single"
        ) {
          updateLayoutMode("single");
        }
        return next;
      });
      return true;
    } finally {
      detachingSessionIdsRef.current.delete(session.id);
      setDetachingSessionIds((prev) => {
        if (!prev.has(session.id)) return prev;
        const next = new Set(prev);
        next.delete(session.id);
        return next;
      });
    }
  };

  const reattachHandlerRef = useRef<(sessionId: string) => void>(() => {});
  reattachHandlerRef.current = (sessionId: string) => {
    detachedSessionIdsRef.current.delete(sessionId);
    const selectReattached = (target: Session) => {
      if (isSimpleMode && target.session_kind !== "captain") {
        setSimpleShowInbox(false);
        pushSimpleOverlaySession(target);
        if (typeof window !== "undefined") {
          window.setTimeout(() => {
            notifyNativeBrowserLayoutChanged({ force: true });
          }, 0);
        }
        return;
      }
      setSelectedProjectId(target.project_id);
      setOpenSessions((prev) => {
        const exists = prev.some((s) => s.id === target.id);
        return exists ? prev : [...prev, target];
      });
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      setFocusedProjectTabId(null);
      setFocusedSessionId(target.id);
      requestComposerFocus(target.id);
      if (isMobile) {
        setSidebarOpen(false);
      }
      if (typeof window !== "undefined") {
        window.setTimeout(() => {
          notifyNativeBrowserLayoutChanged({ force: true });
        }, 0);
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

  const workspaceReattachHandlerRef = useRef<(query: string) => void>(() => {});
  useEffect(() => {
    if (!isTauriEnv()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void tauriListen<{ windowKey?: string; query?: string }>(
      "workspace-reattach",
      ({ payload }) => {
        if (!active || !payload?.query) return;
        workspaceReattachHandlerRef.current(payload.query);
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

  const handleMoveSessionToProject = async (
    session: Session,
    projectId: string | null,
  ) => {
    if ((session.project_id ?? null) === projectId) return;
    const applyDefaultAgent = ephemeralQuickChatIds.includes(session.id);
    try {
      await handleChangeSessionProject(session.id, projectId, {
        applyDefaultAgent,
      });
    } catch (err) {
      console.error("Failed to move chat to project:", err);
    }
  };

  const handleQuickCreateSession = async (projectId: string) => {
    if (isSimpleMode) {
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setShowMissionControl(false);
      setShowInbox(false);
      setShowWorkflows(false);
      setFocusedProjectTabId(null);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      const existingProjectCaptain = allSessions.find(
        (s) => s.session_kind === "captain" && s.project_id === projectId,
      );
      if (existingProjectCaptain) {
        openSession(existingProjectCaptain, "focus", { focusComposer: true });
      } else {
        await handleCreateCaptainSession(projectId);
      }
      return;
    }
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

  const handleCreateCaptainSession = async (
    projectId: string | null,
  ): Promise<Session | null> => {
    let createdSession: Session | null = null;
    await runGuardedSessionCreate(async () => {
      try {
        const proj = projectId
          ? projects.find((p) => p.id === projectId)
          : undefined;
        const baseTitle = proj ? `${proj.name} Captain` : "Workspace Captain";
        const existingScopeSessions = projectId
          ? [...openSessions, ...(sessionsByProject[projectId] ?? [])]
          : [...openSessions, ...standaloneSessions];
        const title = getNextCaptainTitle(
          baseTitle,
          existingScopeSessions
            .filter(
              (s) =>
                s.session_kind === "captain" &&
                (s.project_id ?? null) === projectId,
            )
            .map((s) => s.title),
        );
        const created = await createSession(
          projectId,
          title,
          proj?.default_agent_connection_id ?? undefined,
          undefined,
          "captain",
        );
        createdSession = created;
        if (projectId) {
          await refreshProjectSessions(projectId);
        } else {
          try {
            const standalone = await listStandaloneSessions();
            setStandaloneSessions(standalone);
          } catch {
            setStandaloneSessions((prev) => [created, ...prev]);
          }
        }
        openSession(created, "focus");
      } catch (err) {
        console.error("Failed to create Captain session:", err);
      }
    });
    return createdSession;
  };

  const handleRolloverCaptainSession = async (
    fromSession: Session,
  ): Promise<Session | null> => {
    let createdSession: Session | null = null;
    const projectId = fromSession.project_id ?? null;
    await runGuardedSessionCreate(async () => {
      try {
        const proj = projectId
          ? projects.find((p) => p.id === projectId)
          : undefined;
        const baseTitle = proj ? `${proj.name} Captain` : "Workspace Captain";
        const existingScopeSessions = projectId
          ? [...openSessions, ...(sessionsByProject[projectId] ?? [])]
          : [...openSessions, ...standaloneSessions];
        const title = getNextCaptainTitle(
          baseTitle,
          existingScopeSessions
            .filter(
              (s) =>
                s.session_kind === "captain" &&
                (s.project_id ?? null) === projectId,
            )
            .map((s) => s.title),
        );
        const result = await rolloverCaptainSession(fromSession.id, title);
        createdSession = result.session;
        if (result.savedMemories && result.savedMemories.length > 0) {
          setCaptainInitialSavedMemories((prev) => ({
            ...prev,
            [result.session.id]: result.savedMemories,
          }));
        }
        if (projectId) {
          await refreshProjectSessions(projectId);
        } else {
          try {
            const standalone = await listStandaloneSessions();
            setStandaloneSessions(standalone);
          } catch {
            setStandaloneSessions((prev) => [result.session, ...prev]);
          }
        }
        openSession(result.session, "focus");
      } catch (err) {
        console.error("Failed to roll over Captain session:", err);
      }
    });
    return createdSession;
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
    if (isSimpleMode) {
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setShowMissionControl(false);
      setShowInbox(false);
      setShowWorkflows(false);
      setFocusedProjectTabId(null);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      await handleCreateCaptainSession(null);
      return;
    }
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

  const isSessionBusyForBrowser = useCallback(
    (sessionId: string): boolean => {
      const activity = sessionActivity[sessionId];
      return Boolean(
        activity?.isLoading ||
          activity?.isPromptLoading ||
          activity?.isTeamworkRunning ||
          activity?.hasPendingPermission,
      );
    },
    [sessionActivity],
  );

  const cleanupSessionNativeBrowser = useCallback((sessionId: string) => {
    clearNativeBrowserCacheForSession(sessionId);
    clearSessionSidePanelState(sessionId);
    pendingIdleCloseNativeBrowserIdsRef.current.delete(sessionId);
    if (typeof nativeBrowserClose === "function") {
      void nativeBrowserClose(sessionId).catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (pendingIdleCloseNativeBrowserIdsRef.current.size === 0) return;
    const openIds = new Set(openSessions.map((s) => s.id));
    for (const sid of Array.from(pendingIdleCloseNativeBrowserIdsRef.current)) {
      if (openIds.has(sid) || detachedSessionIdsRef.current.has(sid)) {
        pendingIdleCloseNativeBrowserIdsRef.current.delete(sid);
      } else if (!isSessionBusyForBrowser(sid)) {
        cleanupSessionNativeBrowser(sid);
      }
    }
  }, [sessionActivity, openSessions, isSessionBusyForBrowser, cleanupSessionNativeBrowser]);

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;
    void backendListen<NativeBrowserAgentOpenPayload>(
      "native-browser-agent-open",
      ({ payload }) => {
        if (!active || !payload?.sessionId) return;
        if (
          payload.visible === true &&
          !visibleSessionIdsRef.current.has(payload.sessionId) &&
          !detachedSessionIdsRef.current.has(payload.sessionId)
        ) {
          markPendingBrowserAutoOpen(payload.sessionId);
        }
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

  const [pendingDeleteSession, setPendingDeleteSession] =
    useState<RunningSessionDeleteContext | null>(null);
  const [isDeletingPendingSession, setIsDeletingPendingSession] =
    useState(false);

  const performDeleteSession = async (session: Session) => {
    await deleteSession(session.id);
    const deletedIds = new Set<string>([session.id]);
    const collectChildren = (list: Session[]) => {
      for (const s of list) {
        if (s.parent_session_id === session.id) {
          deletedIds.add(s.id);
        }
      }
    };
    collectChildren(openSessions);
    collectChildren(standaloneSessions);
    if (session.project_id) {
      collectChildren(sessionsByProject[session.project_id] ?? []);
    } else {
      for (const list of Object.values(sessionsByProject)) {
        collectChildren(list);
      }
    }

    for (const id of deletedIds) {
      clearSessionDraft(id);
      clearSessionScrollState(id);
      clearCachedSessionMessages(id);
      clearSessionSidePanelState(id);
      clearSessionTeamworkCanvasTab(id);
      clearPendingMessages(id);
      evictInlineImageCacheForSession(id);
      clearSessionCompletion(id);
      cleanupSessionNativeBrowser(id);
      pruneWorkerStreamSession(id);
    }
    setCaptainInitialSavedMemories((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of deletedIds) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setBtwDrafts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of deletedIds) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setSessionActivity((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of deletedIds) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setOpenSessions((prev) => {
      const next = prev.filter((s) => !deletedIds.has(s.id));
      if (focusedSessionId && deletedIds.has(focusedSessionId)) {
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
        [pid]: (prev[pid] ?? []).filter((s) => !deletedIds.has(s.id)),
      }));
    } else {
      setStandaloneSessions((prev) =>
        prev.filter((s) => !deletedIds.has(s.id)),
      );
    }
    refreshInboxSummary();
    refreshProjectActivityRollup();
  };

  const handleDeleteSession = async (session: Session) => {
    const runningCtx = getRunningSessionDeleteContext(
      session,
      sessionActivity,
      projectActivityById,
    );
    if (runningCtx) {
      setPendingDeleteSession(runningCtx);
      return;
    }
    await performDeleteSession(session);
  };

  const handleConfirmDeleteRunningSession = async () => {
    if (!pendingDeleteSession || isDeletingPendingSession) return;
    setIsDeletingPendingSession(true);
    try {
      await performDeleteSession(pendingDeleteSession.session);
      setPendingDeleteSession(null);
    } finally {
      setIsDeletingPendingSession(false);
    }
  };

  const closeSession = (sessionId: string) => {
    lastSessionCreatedAtRef.current = 0;
    discardEphemeralQuickChats([sessionId]);
    clearSessionCompletion(sessionId);
    if (isSessionBusyForBrowser(sessionId)) {
      pendingIdleCloseNativeBrowserIdsRef.current.add(sessionId);
      if (typeof nativeBrowserHide === "function") {
        void nativeBrowserHide(sessionId).catch(() => {});
      }
    } else {
      cleanupSessionNativeBrowser(sessionId);
    }
    if (typeof disconnectSessionAcp === "function") {
      void disconnectSessionAcp(sessionId).catch(() => {});
    }
    setOpenSessions((prev) => {
      const next = prev.filter((s) => s.id !== sessionId);
      const { preferredFocusId, shouldReturnToSingle } =
        resolveSplitPairOnClose(new Set([sessionId]), next);
      if (focusedSessionId === sessionId) {
        const fallbackSessionId =
          preferredFocusId ?? next[next.length - 1]?.id ?? null;
        setFocusedSessionId(fallbackSessionId);
        if (
          !fallbackSessionId &&
          !focusedProjectTabId &&
          !focusedPrTabId &&
          !focusedIssueTabId
        ) {
          if (openProjectTabIds.length > 0) {
            setFocusedProjectTabId(
              openProjectTabIds[openProjectTabIds.length - 1],
            );
          } else if (openPrTabs.length > 0) {
            setFocusedPrTabId(openPrTabs[openPrTabs.length - 1].id);
          } else if (openIssueTabs.length > 0) {
            setFocusedIssueTabId(openIssueTabs[openIssueTabs.length - 1].id);
          } else if (openInboxTab && !openMissionControlTab) {
            setShowInbox(true);
          } else {
            setOpenMissionControlTab(true);
            setShowMissionControl(true);
          }
        }
      }
      if (
        (next.length <= 1 || shouldReturnToSingle) &&
        layoutModeRef.current !== "single"
      ) {
        updateLayoutMode("single");
      }
      return next;
    });
  };

  const closeManySessions = (sessionIds: string[]) => {
    if (sessionIds.length === 0) return;
    discardEphemeralQuickChats(sessionIds);
    clearSessionCompletion(sessionIds);
    for (const sid of sessionIds) {
      if (isSessionBusyForBrowser(sid)) {
        pendingIdleCloseNativeBrowserIdsRef.current.add(sid);
        if (typeof nativeBrowserHide === "function") {
          void nativeBrowserHide(sid).catch(() => {});
        }
      } else {
        cleanupSessionNativeBrowser(sid);
      }
    }
    if (typeof disconnectSessionAcp === "function") {
      for (const sid of sessionIds) {
        void disconnectSessionAcp(sid).catch(() => {});
      }
    }
    const toClose = new Set(sessionIds);
    setOpenSessions((prev) => {
      const next = prev.filter((s) => !toClose.has(s.id));
      const { preferredFocusId, shouldReturnToSingle } =
        resolveSplitPairOnClose(toClose, next);
      if (focusedSessionId && toClose.has(focusedSessionId)) {
        const fallbackSessionId =
          preferredFocusId ?? next[next.length - 1]?.id ?? null;
        setFocusedSessionId(fallbackSessionId);
        if (
          !fallbackSessionId &&
          !focusedProjectTabId &&
          !focusedPrTabId &&
          !focusedIssueTabId
        ) {
          if (openProjectTabIds.length > 0) {
            setFocusedProjectTabId(
              openProjectTabIds[openProjectTabIds.length - 1],
            );
          } else if (openPrTabs.length > 0) {
            setFocusedPrTabId(openPrTabs[openPrTabs.length - 1].id);
          } else if (openIssueTabs.length > 0) {
            setFocusedIssueTabId(openIssueTabs[openIssueTabs.length - 1].id);
          } else if (openInboxTab && !openMissionControlTab) {
            setShowInbox(true);
          } else {
            setOpenMissionControlTab(true);
            setShowMissionControl(true);
          }
        }
      }
      if (
        (next.length <= 1 || shouldReturnToSingle) &&
        layoutModeRef.current !== "single"
      ) {
        updateLayoutMode("single");
      }
      return next;
    });
  };

  const closeTabs = (tabs: CloseableTabRef[]) => {
    if (tabs.length === 0) return;

    const sessionIdsToClose = new Set<string>();
    const projectIdsToClose = new Set<string>();
    const prIdsToClose = new Set<string>();
    const issueIdsToClose = new Set<string>();
    let closeMc = false;
    let closeInbox = false;

    for (const tab of tabs) {
      if (tab.kind === "session") sessionIdsToClose.add(tab.id);
      else if (tab.kind === "project") projectIdsToClose.add(tab.id);
      else if (tab.kind === "pr") prIdsToClose.add(tab.id);
      else if (tab.kind === "issue") issueIdsToClose.add(tab.id);
      else if (tab.kind === "mission-control") closeMc = true;
      else if (tab.kind === "inbox") closeInbox = true;
    }

    if (sessionIdsToClose.size > 0) {
      const ids = Array.from(sessionIdsToClose);
      discardEphemeralQuickChats(ids);
      clearSessionCompletion(ids);
      for (const sid of ids) {
        evictInlineImageCacheForSession(sid);
        pruneWorkerStreamSession(sid);
        if (isSessionBusyForBrowser(sid)) {
          pendingIdleCloseNativeBrowserIdsRef.current.add(sid);
          if (typeof nativeBrowserHide === "function") {
            void nativeBrowserHide(sid).catch(() => {});
          }
        } else {
          cleanupSessionNativeBrowser(sid);
        }
      }
      if (typeof disconnectSessionAcp === "function") {
        for (const sid of ids) {
          void disconnectSessionAcp(sid).catch(() => {});
        }
      }
    }

    const remainingSessions = openSessions.filter(
      (s) => !sessionIdsToClose.has(s.id),
    );
    const remainingProjectIds = openProjectTabIds.filter(
      (id) => !projectIdsToClose.has(id),
    );
    const remainingPrTabs = openPrTabs.filter((t) => !prIdsToClose.has(t.id));
    const remainingIssueTabs = openIssueTabs.filter(
      (t) => !issueIdsToClose.has(t.id),
    );
    const remainingInbox = openInboxTab && !closeInbox;
    let remainingMc = openMissionControlTab && !closeMc;

    const nothingLeft =
      remainingSessions.length === 0 &&
      remainingProjectIds.length === 0 &&
      remainingPrTabs.length === 0 &&
      remainingIssueTabs.length === 0 &&
      !remainingInbox &&
      !remainingMc;

    if (nothingLeft) {
      remainingMc = true;
    }

    let preferredFocusAfterClose: string | null = null;
    if (sessionIdsToClose.size > 0) {
      const { preferredFocusId, shouldReturnToSingle } =
        resolveSplitPairOnClose(sessionIdsToClose, remainingSessions);
      preferredFocusAfterClose = preferredFocusId;
      setOpenSessions(remainingSessions);
      if (
        (remainingSessions.length <= 1 || shouldReturnToSingle) &&
        layoutModeRef.current !== "single"
      ) {
        updateLayoutMode("single");
      }
    }
    if (projectIdsToClose.size > 0) {
      setOpenProjectTabIds(remainingProjectIds);
    }
    if (prIdsToClose.size > 0) {
      setOpenPrTabs(remainingPrTabs);
    }
    if (issueIdsToClose.size > 0) {
      setOpenIssueTabs(remainingIssueTabs);
    }
    setOpenInboxTab(remainingInbox);
    setOpenMissionControlTab(remainingMc);

    const activeWasClosed =
      nothingLeft ||
      (showInbox && !remainingInbox) ||
      (showMissionControl && !remainingMc) ||
      (focusedPrTabId !== null && prIdsToClose.has(focusedPrTabId)) ||
      (focusedIssueTabId !== null && issueIdsToClose.has(focusedIssueTabId)) ||
      (focusedProjectTabId !== null &&
        projectIdsToClose.has(focusedProjectTabId)) ||
      (!showInbox &&
        !showMissionControl &&
        !focusedPrTabId &&
        !focusedIssueTabId &&
        !focusedProjectTabId &&
        focusedSessionId !== null &&
        sessionIdsToClose.has(focusedSessionId));

    if (focusedSessionId && sessionIdsToClose.has(focusedSessionId)) {
      setFocusedSessionId(
        preferredFocusAfterClose ??
          remainingSessions[remainingSessions.length - 1]?.id ??
          null,
      );
    }
    if (focusedProjectTabId && projectIdsToClose.has(focusedProjectTabId)) {
      setFocusedProjectTabId(null);
    }
    if (focusedPrTabId && prIdsToClose.has(focusedPrTabId)) {
      setFocusedPrTabId(null);
    }
    if (focusedIssueTabId && issueIdsToClose.has(focusedIssueTabId)) {
      setFocusedIssueTabId(null);
    }

    if (activeWasClosed) {
      setShowInbox(false);
      setShowMissionControl(false);
      setFocusedProjectTabId(null);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);

      if (remainingSessions.length > 0) {
        const nextSessionId =
          focusedSessionId && !sessionIdsToClose.has(focusedSessionId)
            ? focusedSessionId
            : (preferredFocusAfterClose ??
              remainingSessions[remainingSessions.length - 1].id);
        setFocusedSessionId(nextSessionId);
      } else if (remainingProjectIds.length > 0) {
        setFocusedProjectTabId(
          remainingProjectIds[remainingProjectIds.length - 1],
        );
      } else if (remainingPrTabs.length > 0) {
        setFocusedPrTabId(remainingPrTabs[remainingPrTabs.length - 1].id);
      } else if (remainingIssueTabs.length > 0) {
        setFocusedIssueTabId(
          remainingIssueTabs[remainingIssueTabs.length - 1].id,
        );
      } else if (remainingInbox) {
        setShowInbox(true);
      } else {
        setOpenMissionControlTab(true);
        setShowMissionControl(true);
      }
    }
  };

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
  allSessionsRef.current = allSessions;

  const attentionCandidates = openSessions
    .map((session, idx) => ({
      session,
      priority: getAttentionPriority(sessionActivity[session.id]),
      idx,
    }))
    .filter(
      (
        entry,
      ): entry is { session: Session; priority: 1 | 2 | 3; idx: number } =>
        entry.priority !== null,
    )
    .sort((a, b) => a.priority - b.priority || a.idx - b.idx);
  const visibleActionNeededItems = (inboxSummary?.actionNeeded ?? []).filter(
    (item) => !dismissedActionIds.has(item.id),
  );
  const dismissedVisibleActionCount =
    (inboxSummary?.actionNeeded?.length ?? 0) - visibleActionNeededItems.length;
  const inboxBadgeCount = Math.max(
    0,
    (inboxSummary?.totalBadgeCount ?? 0) - dismissedVisibleActionCount,
  );
  const attentionTabCount =
    attentionCandidates.length > 0
      ? attentionCandidates.length
      : visibleActionNeededItems.length;

  const handleJumpToNextAttentionTab = () => {
    if (attentionCandidates.length > 0) {
      const currentIndex = attentionCandidates.findIndex(
        (entry) => entry.session.id === focusedSessionId,
      );
      const target =
        currentIndex === -1
          ? attentionCandidates[0].session
          : attentionCandidates[(currentIndex + 1) % attentionCandidates.length]
              .session;
      openSession(target, "focus");
      return;
    }
    const nextActionWithSession = visibleActionNeededItems.find((item) => {
      if (item.kind === "workflow_approval_gate") {
        const p = item.payload as { sessionId?: string | null };
        return Boolean(item.sessionId || p.sessionId);
      }
      if (item.kind === "teamwork_blocked") {
        const p = item.payload as { workerSessionId?: string | null; sessionId?: string | null };
        return Boolean(p.workerSessionId || p.sessionId || item.sessionId);
      }
      return Boolean(item.sessionId);
    });
    if (nextActionWithSession) {
      const targetSessionId =
        nextActionWithSession.kind === "workflow_approval_gate"
          ? (nextActionWithSession.sessionId ||
              (nextActionWithSession.payload as { sessionId?: string | null }).sessionId)
          : nextActionWithSession.kind === "teamwork_blocked"
            ? ((nextActionWithSession.payload as { workerSessionId?: string | null; sessionId?: string | null }).workerSessionId ||
                (nextActionWithSession.payload as { sessionId?: string | null }).sessionId ||
                nextActionWithSession.sessionId)
            : nextActionWithSession.sessionId;
      if (targetSessionId) {
        void handleOpenSessionById(
          targetSessionId,
          nextActionWithSession.projectId,
        );
        return;
      }
    }
    if (inboxBadgeCount > 0 || visibleActionNeededItems.length > 0) {
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      setFocusedProjectTabId(null);
      setShowMissionControl(false);
      setOpenInboxTab(true);
      setShowInbox(true);
    }
  };
  jumpAttentionShortcutRef.current = handleJumpToNextAttentionTab;
  const activeRemote = getActiveRemoteBackend();
  const activeRemoteUrlValidation = activeRemote
    ? validateServerUrl(activeRemote.url)
    : null;
  const activeBackendLabel = activeRemote
    ? activeRemote.name
    : t("navigation:sidebar.localBackend");

  const visibleSessions: Session[] = (() => {
    if (openSessions.length === 0) return [];
    if (isSimpleMode || isMobile || layoutMode === "single") {
      const focused = openSessions.find((s) => s.id === focusedSessionId);
      if (focused) return [focused];
      if (isSimpleMode) {
        const fallbackCaptain = openSessions.find(
          (s) => s.session_kind === "captain",
        );
        return fallbackCaptain ? [fallbackCaptain] : [];
      }
      return [];
    }
    if (layoutMode === "split" && splitPair) {
      const parent = openSessions.find((s) => s.id === splitPair.parentId);
      const child = openSessions.find((s) => s.id === splitPair.childId);
      if (
        parent &&
        child &&
        parent.id !== child.id &&
        (focusedSessionId === parent.id || focusedSessionId === child.id)
      ) {
        return [parent, child];
      }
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
  visibleSessionIdsRef.current = new Set(visibleSessions.map((s) => s.id));
  const visibleSessionLayoutKey = visibleSessions.map((s) => s.id).join(",");

  useEffect(() => {
    notifyNativeBrowserLayoutChanged({ animateMs: 420 });
  }, [sidebarOpen]);

  useEffect(() => {
    notifyNativeBrowserLayoutChanged({ force: true });
  }, [
    sidebarWidth,
    layoutMode,
    splitColRatio,
    splitRowRatio,
    draggedTileId,
    visibleSessionLayoutKey,
  ]);

  useEffect(() => {
    if (projects.length === 0 || typeof listAllPullRequests !== "function") {
      setPrReviewBadgeCount(0);
      return;
    }
    let cancelled = false;
    Promise.resolve(listAllPullRequests({ state: "open" }))
      .then((page) => {
        if (cancelled || !page || !Array.isArray(page.items)) return;
        const count = page.items.filter((item) =>
          matchesPrQueue(item.pr, "to_review"),
        ).length;
        setPrReviewBadgeCount(count);
      })
      .catch(() => {
        // Ignore when source control is unconfigured or offline
      });
    return () => {
      cancelled = true;
    };
  }, [projects.length, activeBackendLabel]);

  const openPullRequestInboxTab = useCallback(() => {
    const inboxId = "pr:inbox";
    setOpenPrTabs((prev) =>
      prev.some((t) => t.id === inboxId)
        ? prev
        : [{ id: inboxId, kind: "inbox", title: "Pull Requests" }, ...prev],
    );
    setSimpleOverlayStack([]);
    setSimpleShowInbox(false);
    setFocusedPrTabId(inboxId);
    setFocusedIssueTabId(null);
    setFocusedProjectTabId(null);
    setShowMissionControl(false);
    setShowInbox(false);
    setShowWorkflows(false);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  const openPullRequestDetailTab = useCallback(
    (target: OpenPullRequestTabTarget) => {
      const tabId = `pr:${target.projectId}:${target.pr.number}`;
      const nextTab: PullRequestWorkspaceTab = {
        id: tabId,
        kind: "detail",
        title: target.pr.title,
        projectId: target.projectId,
        projectName: target.projectName,
        repoPath: target.repoPath,
        provider: target.pr.provider,
        prNumber: target.pr.number,
        state: target.pr.state,
        isDraft: target.pr.isDraft,
      };
      setOpenPrTabs((prev) => {
        const exists = prev.some((t) => t.id === tabId);
        return exists
          ? prev.map((t) => (t.id === tabId ? nextTab : t))
          : [...prev, nextTab];
      });
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setFocusedPrTabId(tabId);
      setFocusedIssueTabId(null);
      setFocusedProjectTabId(null);
      setShowMissionControl(false);
      setShowInbox(false);
      setShowWorkflows(false);
      if (isMobile) setSidebarOpen(false);
    },
    [isMobile],
  );

  const openIssuesInboxTab = useCallback(
    (preFilterProjectId?: string) => {
      const inboxId = "issue:inbox";
      if (preFilterProjectId) {
        setInitialIssueProjectFilter({
          projectId: preFilterProjectId,
          nonce: Date.now(),
        });
      }
      setOpenIssueTabs((prev) =>
        prev.some((t) => t.id === inboxId)
          ? prev
          : [
              { id: inboxId, kind: "inbox", title: "Issues & Work Items" },
              ...prev,
            ],
      );
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setFocusedIssueTabId(inboxId);
      setFocusedPrTabId(null);
      setFocusedProjectTabId(null);
      setShowMissionControl(false);
      setShowInbox(false);
      setShowWorkflows(false);
      if (isMobile) setSidebarOpen(false);
    },
    [isMobile],
  );

  const openIssueDetailTab = useCallback(
    (target: OpenIssueTabTarget) => {
      const tabId = `issue:${target.projectId}:${target.issue.key}`;
      const nextTab: IssueWorkspaceTab = {
        id: tabId,
        kind: "detail",
        title: target.issue.title,
        projectId: target.projectId,
        projectName: target.projectName,
        issueScope: target.issueScope,
        provider: target.issue.provider,
        issueKey: target.issue.key,
        displayKey: target.issue.displayKey,
        state: target.issue.state,
        stateCategory: target.issue.stateCategory,
      };
      setOpenIssueTabs((prev) => {
        const exists = prev.some((t) => t.id === tabId);
        return exists
          ? prev.map((t) => (t.id === tabId ? nextTab : t))
          : [...prev, nextTab];
      });
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setFocusedIssueTabId(tabId);
      setFocusedPrTabId(null);
      setFocusedProjectTabId(null);
      setShowMissionControl(false);
      setShowInbox(false);
      setShowWorkflows(false);
      if (isMobile) setSidebarOpen(false);
    },
    [isMobile],
  );

  const handleActivityRollupChange = useCallback(
    (summaries: ProjectActivitySummary[]) => {
      const next: Record<string, ProjectActivitySummary> = {};
      for (const s of summaries) next[s.projectId] = s;
      setProjectActivityById(next);
    },
    [],
  );

  const refreshProjectActivityRollup = useCallback(() => {
    if (needsWebPairing || typeof getProjectActivityRollup !== "function") return;
    void Promise.resolve(getProjectActivityRollup())
      .then((summaries) => {
        if (!Array.isArray(summaries)) return;
        const next: Record<string, ProjectActivitySummary> = {};
        for (const s of summaries) {
          next[s.projectId] = s;
        }
        setProjectActivityById(next);
      })
      .catch(() => {});
  }, [needsWebPairing]);

  const refreshUnreadNotifications = useCallback(() => {
    if (needsWebPairing || typeof listNotifications !== "function") return;
    const seq = ++unreadNotificationsSeqRef.current;
    void Promise.resolve(listNotifications({ unreadOnly: true, limit: 100 }))
      .then((next) => {
        if (seq !== unreadNotificationsSeqRef.current || !Array.isArray(next)) {
          return;
        }
        setUnreadNotifications(next);
      })
      .catch(() => {});
  }, [needsWebPairing]);

  const refreshInboxSummary = useCallback(() => {
    if (needsWebPairing) return;
    if (typeof getInboxSummary === "function") {
      const seq = ++inboxSummarySeqRef.current;
      void Promise.resolve(getInboxSummary())
        .then((next) => {
          if (seq !== inboxSummarySeqRef.current || !next) return;
          setInboxSummary(next);
          syncDismissedActionItemIdsFromSummary(next);
        })
        .catch(() => {});
    }
    refreshUnreadNotifications();
  }, [needsWebPairing, refreshUnreadNotifications]);

  const handleInboxSummaryChange = useCallback(
    (next: InboxSummary) => {
      setInboxSummary(next);
      refreshUnreadNotifications();
    },
    [refreshUnreadNotifications],
  );

  const handleMissionControlActionNeededChange = useCallback(
    (_items: ActionNeededItem[]) => {
      refreshInboxSummary();
    },
    [refreshInboxSummary],
  );

  const openMissionControl = useCallback(() => {
    setSimpleOverlayStack([]);
    setSimpleShowInbox(false);
    setFocusedPrTabId(null);
    setFocusedIssueTabId(null);
    setFocusedProjectTabId(null);
    setShowInbox(false);
    setShowWorkflows(false);
    setOpenMissionControlTab(true);
    setShowMissionControl(true);
    if (isMobile) setSidebarOpen(false);
    refreshInboxSummary();
  }, [isMobile, refreshInboxSummary]);

  const openMissionControlTaskQueue = useCallback(
    (projectId?: string | null) => {
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setMissionControlNavTarget({
        tab: "task_queue",
        taskStatusFilter: "needs_review",
        taskProjectFilter: projectId || "__all__",
        nonce: Date.now(),
      });
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      setFocusedProjectTabId(null);
      setShowInbox(false);
      setShowWorkflows(false);
      setOpenMissionControlTab(true);
      setShowMissionControl(true);
      if (isMobile) setSidebarOpen(false);
      refreshInboxSummary();
    },
    [isMobile, refreshInboxSummary],
  );

  const openInbox = useCallback(() => {
    setSimpleOverlayStack([]);
    setFocusedPrTabId(null);
    setFocusedIssueTabId(null);
    setFocusedProjectTabId(null);
    setShowMissionControl(false);
    setShowWorkflows(false);
    setOpenInboxTab(true);
    setShowInbox(true);
    if (isMobile) setSidebarOpen(false);
    refreshInboxSummary();
  }, [isMobile, refreshInboxSummary]);

  const resolveWorkflowProjectId = useCallback(
    (explicitProjectId?: string | null): string | null => {
      if (explicitProjectId !== undefined) return explicitProjectId;
      const focusedSess = openSessions.find((s) => s.id === focusedSessionId);
      if (focusedSess?.project_id) return focusedSess.project_id;
      if (focusedProjectTabId) return focusedProjectTabId;
      if (selectedProjectId) return selectedProjectId;
      const defaultGitProject = projects.find(
        (p) => p.lifecycle_status !== "archived" && Boolean(p.working_dir),
      );
      if (defaultGitProject) return defaultGitProject.id;
      const firstActiveProject = projects.find(
        (p) => p.lifecycle_status !== "archived",
      );
      return firstActiveProject?.id ?? projects[0]?.id ?? null;
    },
    [
      openSessions,
      focusedSessionId,
      focusedProjectTabId,
      selectedProjectId,
      projects,
    ],
  );

  const refreshTeamPresetsForEditor = useCallback((projectId?: string | null) => {
    if (typeof listTeamPresets !== "function") return;
    void Promise.resolve(listTeamPresets(projectId ?? null))
      .then((presets) => {
        if (Array.isArray(presets)) setTeamPresets(presets);
      })
      .catch(() => {});
  }, []);

  const openWorkflowLibrary = useCallback(
    (projectId?: string | null) => {
      const nextProjectId =
        projectId === undefined
          ? null
          : (projectId ?? "").trim() || null;
      setWorkflowsLibraryProjectId(nextProjectId);
      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);
      setFocusedProjectTabId(null);
      setShowMissionControl(false);
      setShowInbox(false);
      setShowWorkflows(true);
      if (isMobile) setSidebarOpen(false);
    },
    [isMobile],
  );

  const openNewWorkflowEditor = useCallback(
    (projectId?: string | null, options?: { openAiBuilder?: boolean }) => {
      const nextProjectId = (projectId ?? "").trim() || null;
      refreshTeamPresetsForEditor(nextProjectId);
      setWorkflowEditorState({
        open: true,
        initialRecord: null,
        initialYaml: null,
        initialSlug: null,
        initialTitle: null,
        projectId: nextProjectId,
        initialAiBuilderOpen: Boolean(options?.openAiBuilder),
      });
    },
    [refreshTeamPresetsForEditor],
  );

  const handleEditWorkflowFromLibrary = useCallback(
    async (workflow: WorkflowSummary) => {
      const activeProjId =
        workflow.projectId ?? workflowsLibraryProjectId ?? null;
      refreshTeamPresetsForEditor(activeProjId);
        let record: WorkflowRecord | null = null;
      try {
        if (typeof getWorkflow === "function") {
          record =
            (await getWorkflow(workflow.workflowId, activeProjId)) ?? null;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setPopoutError(
          t("workflows:library.feedback.loadFailed", { error: message }),
        );
        return;
      }
      if (!record && typeof getWorkflow === "function") {
        setPopoutError(
          t("workflows:library.feedback.loadFailed", {
            error: workflow.name || workflow.slug,
          }),
        );
        return;
      }
      setWorkflowEditorState({
        open: true,
        initialRecord: record,
        initialYaml: null,
        initialSlug: workflow.slug,
        initialTitle: workflow.name,
        projectId: activeProjId,
        initialAiBuilderOpen: false,
      });
    },
    [
      workflowsLibraryProjectId,
      refreshTeamPresetsForEditor,
      t,
    ],
  );

  const handleImportWorkflowYaml = useCallback(
    (rawContent: string, suggestedSlug?: string) => {
      const activeProjId = workflowsLibraryProjectId ?? null;
      refreshTeamPresetsForEditor(activeProjId);
      setWorkflowEditorState({
        open: true,
        initialRecord: null,
        initialYaml: rawContent,
        initialSlug: suggestedSlug ?? null,
        initialTitle: null,
        projectId: activeProjId,
        initialAiBuilderOpen: false,
      });
    },
    [
      workflowsLibraryProjectId,
      refreshTeamPresetsForEditor,
    ],
  );

  // Includes local agent/node metadata so extracted drafts emit portable logical refs.
  const handleSaveAsWorkflowFromRun = useCallback(
    (snapshot: {
      run: TeamworkRun;
      tasks: TeamworkTask[];
      notes: TeamworkNote[];
      projectId: string | null;
    }) => {
      const extracted = extractWorkflowFromRun(
        {
          run: snapshot.run,
          tasks: snapshot.tasks,
          notes: snapshot.notes,
        },
        undefined,
        { agentConnections, workerNodes },
      );
      const resolvedProjectId = resolveWorkflowProjectId(snapshot.projectId);
      refreshTeamPresetsForEditor(resolvedProjectId);
      setWorkflowEditorState({
        open: true,
        initialRecord: null,
        initialYaml: extracted.rawYaml,
        initialSlug: extracted.slug,
        initialTitle: extracted.name,
        projectId: resolvedProjectId,
        initialAiBuilderOpen: false,
      });
    },
    [
      agentConnections,
      workerNodes,
      resolveWorkflowProjectId,
      refreshTeamPresetsForEditor,
    ],
  );

  const handleRunWorkflowFromLibrary = useCallback(
    async (workflow: WorkflowSummary) => {
      const targetProjectId =
        workflow.projectId ?? workflowsLibraryProjectId ?? null;

      setSimpleOverlayStack([]);
      setSimpleShowInbox(false);
      setShowWorkflows(false);
      setShowInbox(false);
      setShowMissionControl(false);
      setFocusedProjectTabId(null);
      setFocusedPrTabId(null);
      setFocusedIssueTabId(null);

      let targetSession: Session | null = null;

      if (isSimpleMode) {
        const currentFocused = openSessions.find(
          (s) => s.id === focusedSessionId && s.session_kind === "captain",
        );
        if (
          currentFocused &&
          (!targetProjectId || currentFocused.project_id === targetProjectId)
        ) {
          targetSession = currentFocused;
        } else {
          targetSession = targetProjectId
            ? (allSessions.find(
                (s) =>
                  s.session_kind === "captain" &&
                  s.project_id === targetProjectId,
              ) ?? null)
            : (currentFocused ??
              allSessions.find(
                (s) => s.session_kind === "captain" && !s.project_id,
              ) ??
              allSessions.find((s) => s.session_kind === "captain") ??
              null);
        }
        if (!targetSession) {
          targetSession = await handleCreateCaptainSession(targetProjectId);
        }
      } else {
        const focusedOpen = openSessions.find(
          (s) => s.id === focusedSessionId && !s.parent_session_id,
        );
        if (
          focusedOpen &&
          (!targetProjectId || focusedOpen.project_id === targetProjectId)
        ) {
          targetSession = focusedOpen;
        } else {
          targetSession =
            (targetProjectId
              ? openSessions.find(
                  (s) =>
                    !s.parent_session_id && s.project_id === targetProjectId,
                )
              : (focusedOpen ??
                openSessions.find((s) => !s.parent_session_id))) ??
            (targetProjectId
              ? allSessions.find(
                  (s) =>
                    !s.parent_session_id && s.project_id === targetProjectId,
                )
              : allSessions.find((s) => !s.parent_session_id)) ??
            null;
        }
        if (!targetSession) {
          const proj = targetProjectId
            ? projects.find((p) => p.id === targetProjectId)
            : undefined;
          try {
            const created = await createSession(
              targetProjectId,
              targetProjectId ? "New chat" : "Quick chat",
              proj?.default_agent_connection_id ?? undefined,
            );
            targetSession = created;
            if (targetProjectId) {
              await refreshProjectSessions(targetProjectId).catch(() => {});
            } else {
              setStandaloneSessions((prev) => [created, ...prev]);
            }
          } catch (err) {
            console.error("Failed to create session for workflow run:", err);
            return;
          }
        }
      }

      if (!targetSession) return;
      openSession(targetSession, "focus", { focusComposer: true });
      setPendingWorkflowSelection({
        sessionId: targetSession.id,
        workflow,
        nonce: Date.now(),
      });
    },
    [
      workflowsLibraryProjectId,
      isSimpleMode,
      openSessions,
      focusedSessionId,
      allSessions,
      projects,
      handleCreateCaptainSession,
    ],
  );

  const handleConsumePendingWorkflowSelection = useCallback((nonce: number) => {
    setPendingWorkflowSelection((prev) =>
      prev && prev.nonce === nonce ? null : prev,
    );
  }, []);

  const closeMissionControlTab = useCallback(() => {
    const hasOtherTabs =
      openInboxTab ||
      openSessions.length > 0 ||
      openProjectTabIds.length > 0 ||
      openPrTabs.length > 0 ||
      openIssueTabs.length > 0;
    if (!hasOtherTabs) return;
    const wasActive =
      showMissionControl ||
      (!showInbox &&
        !focusedPrTabId &&
        !focusedIssueTabId &&
        !focusedProjectTabId &&
        openSessions.length === 0);
    setOpenMissionControlTab(false);
    setShowMissionControl(false);
    if (wasActive) {
      if (openInboxTab) {
        setShowInbox(true);
      } else if (openSessions.length > 0) {
        setFocusedSessionId((cur) => cur ?? openSessions[openSessions.length - 1].id);
      } else if (openProjectTabIds.length > 0) {
        setFocusedProjectTabId(openProjectTabIds[openProjectTabIds.length - 1]);
      } else if (openPrTabs.length > 0) {
        setFocusedPrTabId(openPrTabs[openPrTabs.length - 1].id);
      } else if (openIssueTabs.length > 0) {
        setFocusedIssueTabId(openIssueTabs[openIssueTabs.length - 1].id);
      }
    }
  }, [
    openInboxTab,
    openSessions,
    openProjectTabIds,
    openPrTabs,
    openIssueTabs,
    showMissionControl,
    showInbox,
    focusedPrTabId,
    focusedIssueTabId,
    focusedProjectTabId,
  ]);

  const closeInboxTab = useCallback(() => {
    const wasActive = showInbox;
    setOpenInboxTab(false);
    setShowInbox(false);
    if (wasActive) {
      if (openMissionControlTab) {
        setShowMissionControl(true);
      } else if (openSessions.length > 0) {
        setFocusedSessionId((cur) => cur ?? openSessions[openSessions.length - 1].id);
      } else if (openProjectTabIds.length > 0) {
        setFocusedProjectTabId(openProjectTabIds[openProjectTabIds.length - 1]);
      } else if (openPrTabs.length > 0) {
        setFocusedPrTabId(openPrTabs[openPrTabs.length - 1].id);
      } else if (openIssueTabs.length > 0) {
        setFocusedIssueTabId(openIssueTabs[openIssueTabs.length - 1].id);
      } else {
        setOpenMissionControlTab(true);
        setShowMissionControl(true);
      }
    }
  }, [
    showInbox,
    openMissionControlTab,
    openSessions,
    openProjectTabIds,
    openPrTabs,
    openIssueTabs,
  ]);

  type OrderedWorkspaceTab =
    | { kind: "mission-control" }
    | { kind: "inbox" }
    | { kind: "session"; session: Session }
    | { kind: "project"; projectId: string }
    | { kind: "pr"; tab: PullRequestWorkspaceTab }
    | { kind: "issue"; tab: IssueWorkspaceTab };

  const getOrderedWorkspaceTabs = (): OrderedWorkspaceTab[] => {
    const tabs: OrderedWorkspaceTab[] = [];
    if (openMissionControlTab) tabs.push({ kind: "mission-control" });
    if (openInboxTab) tabs.push({ kind: "inbox" });
    for (const s of openSessions) tabs.push({ kind: "session", session: s });
    for (const pid of openProjectTabIds) tabs.push({ kind: "project", projectId: pid });
    for (const pr of openPrTabs) tabs.push({ kind: "pr", tab: pr });
    for (const issue of openIssueTabs) tabs.push({ kind: "issue", tab: issue });
    return tabs;
  };

  const getActiveOrderedTabIndex = (tabs: OrderedWorkspaceTab[]): number => {
    if (showInbox) return tabs.findIndex((t) => t.kind === "inbox");
    if (showMissionControl) return tabs.findIndex((t) => t.kind === "mission-control");
    if (focusedPrTabId) {
      return tabs.findIndex((t) => t.kind === "pr" && t.tab.id === focusedPrTabId);
    }
    if (focusedIssueTabId) {
      return tabs.findIndex((t) => t.kind === "issue" && t.tab.id === focusedIssueTabId);
    }
    if (focusedProjectTabId) {
      return tabs.findIndex(
        (t) => t.kind === "project" && t.projectId === focusedProjectTabId,
      );
    }
    if (focusedSessionId) {
      return tabs.findIndex(
        (t) => t.kind === "session" && t.session.id === focusedSessionId,
      );
    }
    return tabs.length > 0 ? 0 : -1;
  };

  const activateOrderedTab = (target: OrderedWorkspaceTab) => {
    switch (target.kind) {
      case "mission-control":
        openMissionControl();
        break;
      case "inbox":
        openInbox();
        break;
      case "session":
        openSession(target.session, "focus");
        break;
      case "project":
        openProjectTab(target.projectId);
        break;
      case "pr":
        setShowMissionControl(false);
        setShowInbox(false);
        setFocusedProjectTabId(null);
        setFocusedIssueTabId(null);
        setFocusedPrTabId(target.tab.id);
        break;
      case "issue":
        setShowMissionControl(false);
        setShowInbox(false);
        setFocusedProjectTabId(null);
        setFocusedPrTabId(null);
        setFocusedIssueTabId(target.tab.id);
        break;
    }
  };

  workspaceShortcutsRef.current = {
    shortcuts: settings.workspaceShortcuts,
    openMissionControl,
    openInbox,
    openPullRequests: openPullRequestInboxTab,
    openIssues: () => openIssuesInboxTab(),
    toggleSidebar: () => {
      setMobileTabSwitcherOpen(false);
      setMobileMoreSheetOpen(false);
      setSidebarOpen((v) => !v);
    },
    stepTab: (delta) => {
      const tabs = getOrderedWorkspaceTabs();
      if (tabs.length <= 1) return;
      const curIdx = getActiveOrderedTabIndex(tabs);
      const baseIdx = curIdx >= 0 ? curIdx : 0;
      const nextIdx = (baseIdx + delta + tabs.length) % tabs.length;
      activateOrderedTab(tabs[nextIdx]);
    },
    jumpToTabIndex: (index) => {
      const tabs = getOrderedWorkspaceTabs();
      if (index < 0 || index >= tabs.length) return;
      activateOrderedTab(tabs[index]);
    },
    toggleShortcutsModal: () => setShowShortcutsModal((v) => !v),
    openShortcutsModal: () => setShowShortcutsModal(true),
    restoreActiveComposerFocus: () => {
      const sid = focusedSessionIdRef.current;
      if (sid) {
        requestComposerFocus(sid);
      }
    },
    isDesktopApp: isTauriEnv(),
  };

  const handleSnoozeSession = useCallback(
    async (session: Session, snoozedUntil: string) => {
      if (typeof snoozeSession !== "function") return;
      const updated = await snoozeSession(session.id, snoozedUntil);
      handleSessionUpdated(updated);
      refreshInboxSummary();
    },
    [refreshInboxSummary],
  );

  const handleUnsnoozeSession = useCallback(
    async (session: Session) => {
      if (typeof unsnoozeSession !== "function") return;
      const updated = await unsnoozeSession(session.id);
      handleSessionUpdated(updated);
      refreshInboxSummary();
    },
    [refreshInboxSummary],
  );

  useEffect(() => {
    if (needsWebPairing) return;
    let active = true;
    const unlisteners: Array<() => void> = [];
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;

    setInboxSummary(null);
    setUnreadNotifications([]);
    setProjectActivityById({});

    const loadSummary = () => {
      if (typeof getInboxSummary === "function") {
        const seq = ++inboxSummarySeqRef.current;
        void Promise.resolve(getInboxSummary())
          .then((next) => {
            if (active && seq === inboxSummarySeqRef.current && next) {
              setInboxSummary(next);
              syncDismissedActionItemIdsFromSummary(next);
            }
          })
          .catch(() => {});
      }
      if (typeof listNotifications === "function") {
        const notifSeq = ++unreadNotificationsSeqRef.current;
        void Promise.resolve(
          listNotifications({ unreadOnly: true, limit: 100 }),
        )
          .then((next) => {
            if (
              active &&
              notifSeq === unreadNotificationsSeqRef.current &&
              Array.isArray(next)
            ) {
              setUnreadNotifications(next);
            }
          })
          .catch(() => {});
      }
      if (typeof listActedCaptainCards === "function") {
        void Promise.resolve(listActedCaptainCards())
          .then((records) => {
            if (active && Array.isArray(records)) {
              mergeActedCaptainCardsBySession(records);
            }
          })
          .catch(() => {});
      }
    };

    const scheduleLoadSummary = () => {
      if (!active) return;
      if (refreshTimer !== null) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (active) loadSummary();
      }, 25);
    };

    loadSummary();

    const register = (promise?: Promise<() => void>) => {
      if (!promise) return;
      void Promise.resolve(promise)
        .then((fn) => {
          if (active && typeof fn === "function") unlisteners.push(fn);
          else if (typeof fn === "function") fn();
        })
        .catch(() => {});
    };

    if (typeof onInboxUpdated === "function") {
      register(
        onInboxUpdated((evt) => {
          if (!active) return;
          if (evt?.reason === "project_deleted" && evt.projectId) {
            const deletedId = evt.projectId;
            setProjects((prev) => prev.filter((p) => p.id !== deletedId));
            setOpenSessions((prev) => prev.filter((s) => s.project_id !== deletedId));
            setSessionsByProject((prev) => {
              if (!(deletedId in prev)) return prev;
              const next = { ...prev };
              delete next[deletedId];
              return next;
            });
            setProjectActivityById((prev) => {
              if (!(deletedId in prev)) return prev;
              const next = { ...prev };
              delete next[deletedId];
              return next;
            });
            setOpenProjectTabIds((prev) => prev.filter((id) => id !== deletedId));
            setFocusedProjectTabId((prev) => (prev === deletedId ? null : prev));
            setSelectedProjectId((prev) => (prev === deletedId ? null : prev));
          } else if (evt?.reason === "session_deleted" && evt.sessionId) {
            const deletedSessionId = evt.sessionId;
            const prune = (list: Session[]) =>
              list.filter(
                (s) => s.id !== deletedSessionId && s.parent_session_id !== deletedSessionId,
              );
            setOpenSessions((prev) => prune(prev));
            setStandaloneSessions((prev) => prune(prev));
            setSessionsByProject((prev) => {
              const next: Record<string, Session[]> = {};
              let changed = false;
              for (const [pid, list] of Object.entries(prev)) {
                const filtered = prune(list);
                if (filtered.length !== list.length) changed = true;
                next[pid] = filtered;
              }
              return changed ? next : prev;
            });
            setSessionActivity((prev) => {
              if (!(deletedSessionId in prev)) return prev;
              const next = { ...prev };
              delete next[deletedSessionId];
              return next;
            });
          }
          scheduleLoadSummary();
        }),
      );
    }
    if (typeof onNotificationCreated === "function") {
      register(
        onNotificationCreated((notif) => {
          if (!active) return;
          scheduleLoadSummary();
          const curSettings = settingsRef.current;
          const isUnfocused = !isWindowFocusedRef.current;
          if (
            notif.urgency === "action_needed" &&
            curSettings.soundAlertsEnabled &&
            curSettings.soundAlertOnPermission &&
            (!curSettings.soundAlertOnlyWhenUnfocused || isUnfocused)
          ) {
            playSoundAlert("permission", {
              preset: curSettings.soundAlertPreset,
              volume: curSettings.soundAlertVolume,
            });
          }
          if (
            curSettings.desktopNotificationsEnabled &&
            (isUnfocused ||
              notif.urgency === "action_needed" ||
              isAutomationRunNotification(notif))
          ) {
            showSessionNotification({
              title: notif.title || "Helix notification",
              body: notif.body || "",
              tag: `helix-notif-${notif.id}`,
              onClick: () => {
                const notifMeta = parseCaptainMilestoneActionPayload(
                  notif.actionPayloadJson,
                );
                const targetSessionId =
                  notif.sessionId || notifMeta.captainSessionId;
                if (targetSessionId) {
                  void handleOpenSessionById(targetSessionId, notif.projectId, {
                    messageId: notifMeta.messageId,
                    notificationId: notif.id,
                  });
                } else {
                  setFocusedPrTabId(null);
                  setFocusedIssueTabId(null);
                  setFocusedProjectTabId(null);
                  setShowMissionControl(false);
                  setOpenInboxTab(true);
                  setShowInbox(true);
                }
              },
            });
          }
        }),
      );
    }
    if (typeof onNotificationUpdated === "function") {
      register(
        onNotificationUpdated((notif) => {
          if (!active) return;
          if (notif && !notif.dismissedAt && notif.urgency === "action_needed") {
            const meta = parseCaptainMilestoneActionPayload(
              notif.actionPayloadJson,
            );
            const targetSessionId = meta.captainSessionId ?? notif.sessionId;
            if (targetSessionId && meta.messageId) {
              removeActedCaptainCard(targetSessionId, meta.messageId);
            }
          }
          scheduleLoadSummary();
        }),
      );
    }
    if (typeof onCaptainCardActed === "function") {
      register(
        onCaptainCardActed((record) => {
          if (!active || !record?.sessionId || !record?.messageId) return;
          applyActedCaptainCardRecord(record);
        }),
      );
    }
    if (typeof onSessionSnoozeUpdated === "function") {
      register(
        onSessionSnoozeUpdated((evt) => {
          if (!active) return;
          const patchSnooze = (list: Session[]) =>
            list.map((s) =>
              s.id === evt.sessionId
                ? { ...s, snoozed_until: evt.snoozedUntil }
                : s,
            );
          setStandaloneSessions((prev) => patchSnooze(prev));
          setSessionsByProject((prev) => {
            const next: Record<string, Session[]> = {};
            for (const [pid, list] of Object.entries(prev)) {
              next[pid] = patchSnooze(list);
            }
            return next;
          });
          setOpenSessions((prev) => patchSnooze(prev));
          scheduleLoadSummary();
        }),
      );
    }
    if (typeof onWorkflowGateAwaiting === "function") {
      register(
        onWorkflowGateAwaiting(() => {
          if (!active) return;
          scheduleLoadSummary();
        }),
      );
    }
    if (typeof onWorkflowGateResolved === "function") {
      register(
        onWorkflowGateResolved(() => {
          if (!active) return;
          scheduleLoadSummary();
        }),
      );
    }
    if (typeof backendListen === "function") {
      register(
        backendListen("teamwork:task_updated", () => {
          scheduleLoadSummary();
        }),
      );
      register(
        backendListen("ws-reconnected", () => {
          scheduleLoadSummary();
        }),
      );
    }

    return () => {
      active = false;
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
      for (const fn of unlisteners) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };
  }, [needsWebPairing, activeBackendId]);

  useEffect(() => {
    if (typeof navigator === "undefined") return;
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    if (inboxBadgeCount > 0 && typeof nav.setAppBadge === "function") {
      void nav.setAppBadge(inboxBadgeCount).catch(() => {});
    } else if (inboxBadgeCount === 0 && typeof nav.clearAppBadge === "function") {
      void nav.clearAppBadge().catch(() => {});
    }
  }, [inboxBadgeCount]);

  useEffect(() => {
    if (needsWebPairing) return;
    let active = true;
    if (typeof getProjectActivityRollup === "function") {
      void Promise.resolve(getProjectActivityRollup())
        .then((summaries) => {
          if (!active || !Array.isArray(summaries)) return;
          const next: Record<string, ProjectActivitySummary> = {};
          for (const s of summaries) {
            next[s.projectId] = s;
          }
          setProjectActivityById(next);
        })
        .catch(() => {});
    }
    const unlisteners: Array<() => void> = [];
    if (typeof onProjectActivityUpdated === "function") {
      void Promise.resolve(
        onProjectActivityUpdated((summary) => {
          if (!active || !summary?.projectId) return;
          setProjectActivityById((prev) => ({
            ...prev,
            [summary.projectId]: summary,
          }));
        }),
      )
        .then((fn) => {
          if (active && typeof fn === "function") unlisteners.push(fn);
          else if (typeof fn === "function") fn();
        })
        .catch(() => {});
    }
    if (typeof backendListen === "function") {
      void Promise.resolve(
        backendListen("ws-reconnected", () => {
          if (!active || typeof getProjectActivityRollup !== "function") return;
          void Promise.resolve(getProjectActivityRollup())
            .then((summaries) => {
              if (!active || !Array.isArray(summaries)) return;
              const next: Record<string, ProjectActivitySummary> = {};
              for (const s of summaries) {
                next[s.projectId] = s;
              }
              setProjectActivityById(next);
            })
            .catch(() => {});
        }),
      )
        .then((fn) => {
          if (active && typeof fn === "function") unlisteners.push(fn);
          else if (typeof fn === "function") fn();
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      for (const fn of unlisteners) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
    };
  }, [needsWebPairing, activeBackendId, projects.length]);

  const closePrTab = useCallback(
    (tabId: string) => {
      setOpenPrTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tabId);
        const next = prev.filter((t) => t.id !== tabId);
        setFocusedPrTabId((cur) => {
          if (cur !== tabId) return cur;
          if (next.length === 0) {
            if (
              openSessions.length === 0 &&
              openProjectTabIds.length === 0 &&
              openIssueTabs.length === 0
            ) {
              if (openInboxTab) {
                setShowInbox(true);
              } else {
                setOpenMissionControlTab(true);
                setShowMissionControl(true);
              }
            }
            return null;
          }
          return next[Math.max(0, idx - 1)]?.id ?? next[0].id;
        });
        return next;
      });
    },
    [openSessions.length, openProjectTabIds.length, openIssueTabs.length, openInboxTab],
  );

  const closeIssueTab = useCallback(
    (tabId: string) => {
      setOpenIssueTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tabId);
        const next = prev.filter((t) => t.id !== tabId);
        setFocusedIssueTabId((cur) => {
          if (cur !== tabId) return cur;
          if (next.length === 0) {
            if (
              openSessions.length === 0 &&
              openProjectTabIds.length === 0 &&
              openPrTabs.length === 0
            ) {
              if (openInboxTab) {
                setShowInbox(true);
              } else {
                setOpenMissionControlTab(true);
                setShowMissionControl(true);
              }
            }
            return null;
          }
          return next[Math.max(0, idx - 1)]?.id ?? next[0].id;
        });
        return next;
      });
    },
    [openSessions.length, openProjectTabIds.length, openPrTabs.length, openInboxTab],
  );

  const focusedPrTab = focusedPrTabId
    ? (openPrTabs.find((t) => t.id === focusedPrTabId) ?? null)
    : null;

  const focusedIssueTab = focusedIssueTabId
    ? (openIssueTabs.find((t) => t.id === focusedIssueTabId) ?? null)
    : null;

  const detachWorkspaceTabToWindow = useCallback(
    async (target: DetachedWorkspaceParams): Promise<boolean> => {
      const desc = buildWorkspaceWindowDescriptor(target);
      if (detachingWorkspaceKeysRef.current.has(desc.windowKey)) {
        return false;
      }
      detachingWorkspaceKeysRef.current.add(desc.windowKey);
      try {
        try {
          await openWorkspaceWindow(desc.windowKey, desc.queryParams, desc.title);
        } catch (err) {
          console.error("Failed to open detached workspace window:", err);
          showPopoutError(err);
          return false;
        }
        if (target.kind === "mission-control") {
          closeMissionControlTab();
        } else if (target.kind === "inbox") {
          closeInboxTab();
        } else if (target.kind === "pull-requests") {
          const inboxTab = openPrTabs.find((t) => t.kind === "inbox");
          if (inboxTab) closePrTab(inboxTab.id);
        } else if (target.kind === "issues") {
          const inboxTab = openIssueTabs.find((t) => t.kind === "inbox");
          if (inboxTab) closeIssueTab(inboxTab.id);
        } else if (
          target.kind === "pr-detail" &&
          target.projectId &&
          target.prNumber != null
        ) {
          const match = openPrTabs.find(
            (t) =>
              t.kind === "detail" &&
              t.projectId === target.projectId &&
              t.prNumber === target.prNumber,
          );
          if (match) closePrTab(match.id);
        } else if (
          target.kind === "issue-detail" &&
          target.projectId &&
          target.issueKey
        ) {
          const match = openIssueTabs.find(
            (t) =>
              t.kind === "detail" &&
              t.projectId === target.projectId &&
              t.issueKey === target.issueKey,
          );
          if (match) closeIssueTab(match.id);
        }
        return true;
      } finally {
        detachingWorkspaceKeysRef.current.delete(desc.windowKey);
      }
    },
    [
      closeMissionControlTab,
      closeInboxTab,
      closePrTab,
      closeIssueTab,
      openPrTabs,
      openIssueTabs,
      showPopoutError,
    ],
  );

  workspaceReattachHandlerRef.current = (query: string) => {
    const parsed = parseDetachedWorkspaceParams(query);
    if (!parsed) return;
    if (parsed.kind === "mission-control") {
      openMissionControl();
    } else if (parsed.kind === "inbox") {
      openInbox();
    } else if (parsed.kind === "pull-requests") {
      openPullRequestInboxTab();
    } else if (parsed.kind === "issues") {
      openIssuesInboxTab();
    } else if (
      parsed.kind === "pr-detail" &&
      parsed.projectId &&
      parsed.prNumber != null
    ) {
      openPullRequestDetailTab({
        projectId: parsed.projectId,
        projectName: parsed.projectName || "Project",
        repoPath: parsed.repoPath,
        pr: {
          provider: "github",
          number: parsed.prNumber,
          title: parsed.title || `PR #${parsed.prNumber}`,
          url: "",
          state: "open",
          isDraft: false,
          headBranch: "",
          baseBranch: "",
          labels: [],
          createdAt: "",
          updatedAt: "",
        },
      });
    } else if (
      parsed.kind === "issue-detail" &&
      parsed.projectId &&
      parsed.issueKey
    ) {
      openIssueDetailTab({
        projectId: parsed.projectId,
        projectName: parsed.projectName || "Project",
        issueScope: parsed.issueScope,
        issue: {
          provider: "github",
          key: parsed.issueKey,
          displayKey: `#${parsed.issueKey}`,
          title: parsed.title || `Issue #${parsed.issueKey}`,
          url: "",
          state: "open",
          stateCategory: "open",
          labels: [],
          assignees: [],
          commentCount: 0,
          createdAt: "",
          updatedAt: "",
        },
      });
    }
  };

  const openProjectTabs = openProjectTabIds
    .map((id) => projects.find((p) => p.id === id))
    .filter((p): p is Project => Boolean(p));

  const focusedProjectTab = focusedProjectTabId
    ? (openProjectTabs.find((p) => p.id === focusedProjectTabId) ?? null)
    : null;

  const showProjectDetail =
    !focusedPrTab && !focusedIssueTab && Boolean(focusedProjectTab);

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
    getCustomThemes: () => customThemes,
    reloadCustomThemes,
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
    setLayoutMode: (mode: LayoutMode) => handleChangeLayoutMode(mode),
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
      const next = sanitizeSettings({ ...settings, ...patch });
      commitSettings(next);
      return next;
    },
    resetSettings: (patch?: Partial<AppSettings>) => {
      const next = sanitizeSettings({ ...DEFAULT_SETTINGS, ...patch });
      commitSettings(next);
      return next;
    },
    focusSession: (session: Session) => openSession(session, "focus"),
    tileSession: (session: Session) => openSession(session, "tile"),
    closeSession: (sessionId: string) => closeSession(sessionId),
    selectProject: (projectId: string) => {
      openProjectTab(projectId);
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

  const handleAppControlChangedRef = useRef<(scope: string) => void>(() => {});
  handleAppControlChangedRef.current = (scope: string) => {
    const syncOpenSessionsWithMap = (
      sessionMap: Map<string, Session>,
    ) => {
      setOpenSessions((prev) => {
        const next = prev
          .filter((s) => sessionMap.has(s.id))
          .map((s) => sessionMap.get(s.id) ?? s);
        setFocusedSessionId((cur) => {
          if (!cur || next.some((s) => s.id === cur)) return cur;
          return next[next.length - 1]?.id ?? null;
        });
        if (next.length <= 1) {
          setLayoutMode((mode) => (mode !== "single" ? "single" : mode));
        }
        return next;
      });
    };

    const refreshSessionsForProjects = async (projectList: Project[]) => {
      const entries = await Promise.all(
        projectList.map(async (p) => {
          try {
            const list = await listSessionsForProject(p.id);
            return [p.id, list] as const;
          } catch {
            return [p.id, [] as Session[]] as const;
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
        // keep existing standalone sessions on transient error
      }
      const sessionMap = new Map<string, Session>();
      for (const list of Object.values(projectSessionMap)) {
        for (const s of list) sessionMap.set(s.id, s);
      }
      for (const s of standaloneList) {
        sessionMap.set(s.id, s);
      }
      syncOpenSessionsWithMap(sessionMap);
    };

    if (scope === "projects") {
      void listProjects()
        .then(async (nextProjects) => {
          setProjects(nextProjects);
          setSelectedProjectId((cur) =>
            cur && !nextProjects.some((p) => p.id === cur) ? null : cur,
          );
          await refreshSessionsForProjects(nextProjects);
        })
        .catch(() => {});
    } else if (scope === "sessions") {
      void refreshSessionsForProjects(projects).catch(() => {});
    } else if (scope === "themes") {
      void reloadCustomThemes();
    } else if (scope === "agents") {
      void listAgentConnections()
        .then(setAgentConnections)
        .catch(() => {});
    } else if (scope === "mcp_servers") {
      void listProjects()
        .then(setProjects)
        .catch(() => {});
    } else if (scope === "settings") {
      if (typeof getUiSettings === "function") {
        void Promise.resolve(getUiSettings())
          .then((remote) => {
            if (remote && typeof remote === "object") {
              const sanitized = sanitizeSettings(remote);
              saveSettings(sanitized);
              setSettings(sanitized);
            } else {
              setSettings(loadSettings());
            }
          })
          .catch(() => {
            setSettings(loadSettings());
          });
      } else {
        setSettings(loadSettings());
      }
    }

    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("helix-app-control-changed", {
          detail: { scope },
        }),
      );
    }
  };

  useEffect(() => {
    if (needsWebPairing) return;
    let active = true;
    const unlisteners: Array<() => void> = [];
    const register = (promise: Promise<() => void>) => {
      promise
        .then((fn) => {
          if (active) {
            unlisteners.push(fn);
          } else {
            fn();
          }
        })
        .catch(() => {});
    };

    register(
      backendListen<AppControlRequestEvent>(
        APP_CONTROL_REQUEST_EVENT,
        (event) => {
          if (!active || !appControlContextRef.current) return;
          void appControlDispatcherRef.current.handleEvent(
            event.payload,
            appControlContextRef.current,
            respondAppControl,
          );
        },
      ),
    );

    register(
      backendListen<AppControlChangedEvent>(
        APP_CONTROL_CHANGED_EVENT,
        (event) => {
          if (!active || !event.payload?.scope) return;
          handleAppControlChangedRef.current(event.payload.scope);
        },
      ),
    );

    register(
      backendListen<UiPreferencesUpdatedEvent>(
        UI_PREFERENCES_UPDATED_EVENT,
        (event) => {
          if (!active || !event.payload) return;
          const payload = event.payload;
          if (payload.kind === "settings" && payload.settings) {
            const next = sanitizeSettings(payload.settings);
            saveSettings(next);
            setSettings(next);
          } else if (payload.kind === "appearance" && payload.appearance) {
            const next = sanitizeAppearance(
              payload.appearance,
              customThemesRef.current,
            );
            if (next) {
              saveAppearance(next);
              setAppearance(next);
            }
          } else if (
            payload.kind === "custom_themes" &&
            Array.isArray(payload.customThemes)
          ) {
            const next = sanitizeCustomThemes(payload.customThemes);
            saveCustomThemesToStorage(next);
            customThemesRef.current = next;
            setCustomThemes(next);
            setAppearance((prev) => sanitizeAppearance(prev, next) ?? prev);
          } else if (
            payload.kind === "pinned_sessions" &&
            Array.isArray(payload.pinnedSessionIds)
          ) {
            const next = sanitizePinnedSessionIds(payload.pinnedSessionIds);
            savePinnedSessionsToStorage(next);
            setPinnedSessionIds(next);
          }
        },
      ),
    );

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [activeBackendId, needsWebPairing]);

  const isMissionControlActive =
    showMissionControl ||
    (!showInbox &&
      !showWorkflows &&
      !focusedPrTab &&
      !focusedIssueTab &&
      !(showProjectDetail && focusedProjectTab) &&
      visibleSessions.length === 0);

  const activeFocusedSessionForDrawer = (() => {
    if (needsWebPairing) return null;
    if (isSimpleMode && topSimpleOverlay) {
      return topSimpleOverlay.kind === "session"
        ? topSimpleOverlay.session
        : null;
    }
    if (!focusedSessionId) return null;
    if (
      (isSimpleMode && simpleShowInbox) ||
      showInbox ||
      showWorkflows ||
      showMissionControl ||
      isMissionControlActive ||
      Boolean(focusedPrTabId) ||
      Boolean(focusedIssueTabId) ||
      Boolean(focusedProjectTabId)
    ) {
      return null;
    }
    return visibleSessions.find((s) => s.id === focusedSessionId) ?? null;
  })();

  const projectMetaByIdForPendingActions = useMemo(() => {
    const map: Record<string, { name: string; accentColor: string | null }> = {};
    for (const p of projects) {
      map[p.id] = { name: p.name, accentColor: p.accent_color ?? null };
    }
    return map;
  }, [projects]);

  const sessionTitleByIdForPendingActions = useMemo(() => {
    const map: Record<string, string> = {};
    for (const s of allSessions) {
      if (s.title) map[s.id] = s.title;
    }
    for (const s of openSessions) {
      if (s.title) map[s.id] = s.title;
    }
    return map;
  }, [allSessions, openSessions]);

  const globalPendingActions = usePendingActions({
    actionNeededItems: needsWebPairing
      ? null
      : (inboxSummary?.actionNeeded ?? null),
    unreadNotifications: needsWebPairing ? null : unreadNotifications,
    projectMetaById: projectMetaByIdForPendingActions,
    sessionTitleById: sessionTitleByIdForPendingActions,
    dismissedActionItemIds: dismissedActionIds,
    activeSessionId: activeFocusedSessionForDrawer?.id ?? null,
    activeSessionTitle: activeFocusedSessionForDrawer?.title ?? null,
    activeProjectId: activeFocusedSessionForDrawer?.project_id ?? null,
  });

  // Unconditional Browser History API routing & overlay stack (must run before
  // the needsWebPairing early return to keep React hook order identical).
  const currentHistoryRoute = useMemo<HelixRouteSnapshot>(() => {
    if (isSimpleMode) {
      if (simpleShowInbox) {
        return { uiMode: "simple", view: "inbox" };
      }
      if (showWorkflows) {
        return { uiMode: "simple", view: "workflows" };
      }
      if (focusedPrTabId) {
        return { uiMode: "simple", view: "prs", tabId: focusedPrTabId };
      }
      if (focusedIssueTabId) {
        return { uiMode: "simple", view: "issues", tabId: focusedIssueTabId };
      }
      if (showMissionControl || isMissionControlActive) {
        return { uiMode: "simple", view: "mission_control" };
      }
      return { uiMode: "simple", view: "chat", sessionId: focusedSessionId };
    }

    if (showInbox) {
      return { uiMode: "advanced", view: "inbox" };
    }
    if (showWorkflows) {
      return { uiMode: "advanced", view: "workflows" };
    }
    if (focusedPrTabId) {
      return { uiMode: "advanced", view: "prs", tabId: focusedPrTabId };
    }
    if (focusedIssueTabId) {
      return { uiMode: "advanced", view: "issues", tabId: focusedIssueTabId };
    }
    if (showProjectDetail && focusedProjectTabId) {
      return {
        uiMode: "advanced",
        view: "project",
        projectId: focusedProjectTabId,
      };
    }
    if (showMissionControl || isMissionControlActive) {
      return { uiMode: "advanced", view: "mission_control" };
    }
    return { uiMode: "advanced", view: "session", sessionId: focusedSessionId };
  }, [
    isSimpleMode,
    simpleShowInbox,
    showWorkflows,
    focusedPrTabId,
    focusedIssueTabId,
    showMissionControl,
    isMissionControlActive,
    focusedSessionId,
    showInbox,
    showProjectDetail,
    focusedProjectTabId,
  ]);

  const handleRestoreHistoryRoute = useCallback(
    (target: HelixRouteSnapshot) => {
      if (target.uiMode !== settings.uiMode) {
        commitSettings((prev) => ({ ...prev, uiMode: target.uiMode }));
      }

      if (target.uiMode === "simple") {
        switch (target.view) {
          case "inbox":
            setSimpleShowInbox(true);
            setShowMissionControl(false);
            setShowInbox(false);
            setShowWorkflows(false);
            setFocusedPrTabId(null);
            setFocusedIssueTabId(null);
            setFocusedProjectTabId(null);
            return;
          case "workflows":
            setSimpleShowInbox(false);
            setShowMissionControl(false);
            setShowInbox(false);
            setShowWorkflows(true);
            setFocusedPrTabId(null);
            setFocusedIssueTabId(null);
            setFocusedProjectTabId(null);
            return;
          case "mission_control":
            setSimpleShowInbox(false);
            setShowWorkflows(false);
            setFocusedPrTabId(null);
            setFocusedIssueTabId(null);
            setFocusedProjectTabId(null);
            setShowInbox(false);
            setOpenMissionControlTab(true);
            setShowMissionControl(true);
            return;
          case "prs":
            setSimpleShowInbox(false);
            setShowMissionControl(false);
            setShowInbox(false);
            setShowWorkflows(false);
            setFocusedIssueTabId(null);
            setFocusedProjectTabId(null);
            if (
              target.tabId &&
              openPrTabs.some((t) => t.id === target.tabId)
            ) {
              setFocusedPrTabId(target.tabId);
            } else {
              openPullRequestInboxTab();
            }
            return;
          case "issues":
            setSimpleShowInbox(false);
            setShowMissionControl(false);
            setShowInbox(false);
            setShowWorkflows(false);
            setFocusedPrTabId(null);
            setFocusedProjectTabId(null);
            if (
              target.tabId &&
              openIssueTabs.some((t) => t.id === target.tabId)
            ) {
              setFocusedIssueTabId(target.tabId);
            } else {
              openIssuesInboxTab();
            }
            return;
          case "chat": {
            setSimpleShowInbox(false);
            setShowMissionControl(false);
            setShowInbox(false);
            setShowWorkflows(false);
            setFocusedProjectTabId(null);
            setFocusedPrTabId(null);
            setFocusedIssueTabId(null);
            if (target.sessionId) {
              const match =
                openSessions.find((s) => s.id === target.sessionId) ??
                allSessions.find((s) => s.id === target.sessionId) ??
                null;
              if (match) {
                openSession(match, "focus");
              } else {
                void handleOpenSessionById(target.sessionId);
              }
            } else {
              const captain =
                openSessions.find((s) => s.session_kind === "captain") ??
                allSessions.find((s) => s.session_kind === "captain") ??
                null;
              if (captain) {
                openSession(captain, "focus");
              }
            }
            return;
          }
        }
      }

      setSimpleShowInbox(false);
      switch (target.view) {
        case "mission_control":
          setFocusedPrTabId(null);
          setFocusedIssueTabId(null);
          setFocusedProjectTabId(null);
          setShowInbox(false);
          setShowWorkflows(false);
          setOpenMissionControlTab(true);
          setShowMissionControl(true);
          return;
        case "workflows":
          setFocusedPrTabId(null);
          setFocusedIssueTabId(null);
          setFocusedProjectTabId(null);
          setShowMissionControl(false);
          setShowInbox(false);
          setShowWorkflows(true);
          return;
        case "inbox":
          setFocusedPrTabId(null);
          setFocusedIssueTabId(null);
          setFocusedProjectTabId(null);
          setShowMissionControl(false);
          setShowWorkflows(false);
          setOpenInboxTab(true);
          setShowInbox(true);
          return;
        case "project":
          setSelectedProjectId(target.projectId);
          setOpenProjectTabIds((prev) =>
            prev.includes(target.projectId) ? prev : [...prev, target.projectId],
          );
          setFocusedProjectTabId(target.projectId);
          setFocusedPrTabId(null);
          setFocusedIssueTabId(null);
          setShowMissionControl(false);
          setShowInbox(false);
          setShowWorkflows(false);
          return;
        case "prs":
          setShowMissionControl(false);
          setShowInbox(false);
          setShowWorkflows(false);
          setFocusedIssueTabId(null);
          setFocusedProjectTabId(null);
          if (openPrTabs.some((t) => t.id === target.tabId)) {
            setFocusedPrTabId(target.tabId);
          } else {
            openPullRequestInboxTab();
          }
          return;
        case "issues":
          setShowMissionControl(false);
          setShowInbox(false);
          setShowWorkflows(false);
          setFocusedPrTabId(null);
          setFocusedProjectTabId(null);
          if (openIssueTabs.some((t) => t.id === target.tabId)) {
            setFocusedIssueTabId(target.tabId);
          } else {
            openIssuesInboxTab();
          }
          return;
        case "session": {
          setShowMissionControl(false);
          setShowInbox(false);
          setShowWorkflows(false);
          setFocusedProjectTabId(null);
          setFocusedPrTabId(null);
          setFocusedIssueTabId(null);
          if (target.sessionId) {
            const match =
              openSessions.find((s) => s.id === target.sessionId) ??
              allSessions.find((s) => s.id === target.sessionId) ??
              null;
            if (match) {
              openSession(match, "focus");
            } else {
              void handleOpenSessionById(target.sessionId);
            }
          }
          return;
        }
      }
    },
    [
      settings.uiMode,
      commitSettings,
      openPrTabs,
      openPullRequestInboxTab,
      openIssueTabs,
      openIssuesInboxTab,
      openSessions,
      allSessions,
    ],
  );

  const handleTrimSimpleOverlay = useCallback((targetDepth: number) => {
    setSimpleOverlayStack((prev) =>
      targetDepth <= 0 ? [] : prev.slice(0, targetDepth),
    );
  }, []);

  const browserHistoryController = useBrowserNavigationHistory({
    enabled: !needsWebPairing,
    route: currentHistoryRoute,
    simpleOverlayDepth: isSimpleMode ? simpleOverlayStack.length : 0,
    onRestoreRoute: handleRestoreHistoryRoute,
    onTrimSimpleOverlay: handleTrimSimpleOverlay,
  });

  const appHistoryOverlayOpts = useMemo(
    () => ({
      enabled: !needsWebPairing,
      controller: browserHistoryController,
    }),
    [needsWebPairing, browserHistoryController],
  );

  useHistoryOverlay(
    "app:mobile-sidebar",
    isMobile && !isSimpleMode && sidebarOpen,
    () => setSidebarOpen(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:mobile-tab-switcher",
    isMobile && !isSimpleMode && mobileTabSwitcherOpen,
    () => setMobileTabSwitcherOpen(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:mobile-more-sheet",
    isMobile && !isSimpleMode && mobileMoreSheetOpen,
    () => setMobileMoreSheetOpen(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:backends",
    showBackends,
    () => setShowBackends(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:mcp-servers",
    showMcpServers,
    () => setShowMcpServers(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:usage-report",
    showUsageReport,
    () => setShowUsageReport(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:memory",
    showMemory,
    () => setShowMemory(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:import-sessions",
    showImportSessions,
    () => setShowImportSessions(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:pull-remote-project",
    showPullRemoteProject,
    () => setShowPullRemoteProject(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:worker-sync-project",
    Boolean(workerSyncProject),
    () => setWorkerSyncProject(null),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:create-project",
    showCreateProject,
    () => {
      setPendingNewProjectForSessionId(null);
      setShowCreateProject(false);
    },
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:shortcuts-modal",
    showShortcutsModal,
    () => setShowShortcutsModal(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:command-palette",
    showPalette,
    () => setShowPalette(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:settings",
    showSettings,
    () => setShowSettings(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:onboarding-wizard",
    showOnboardingWizard,
    handleOnboardingSkip,
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:needs-attention-drawer",
    needsAttentionDrawerOpen,
    () => setNeedsAttentionDrawerOpen(false),
    appHistoryOverlayOpts,
  );
  useHistoryOverlay(
    "app:delete-running-session",
    Boolean(pendingDeleteSession),
    () => setPendingDeleteSession(null),
    appHistoryOverlayOpts,
  );

  if (needsWebPairing) {
    const hasSavedRemotes = listRemoteBackends().length > 0;
    return (
      <div className="h-dvh w-full flex flex-col overflow-hidden bg-background text-foreground pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
        <AppTooltipLayer />
        <TitleBar
          showWorkspaceControls={false}
          onOpenBackends={
            hasSavedRemotes ? () => setShowBackends(true) : undefined
          }
        />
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
        {showBackends && (
          <BackendSwitcherPanel
            onClose={() => setShowBackends(false)}
            onBackendChanged={() => {
              setActiveBackendState(getActiveBackendId());
            }}
          />
        )}
      </div>
    );
  }

  const closeSidebarOnMobile = () => {
    if (isMobile) setSidebarOpen(false);
  };

  const reconciledProjectActivityById: Record<string, ProjectActivitySummary> =
    (() => {
      const rawItems = inboxSummary?.actionNeeded;
      if (dismissedActionIds.size === 0 || !rawItems || rawItems.length === 0) {
        return projectActivityById;
      }
      const next: Record<string, ProjectActivitySummary> = {};
      for (const [pid, summary] of Object.entries(projectActivityById)) {
        next[pid] = reconcileProjectActivitySummary(
          summary,
          rawItems,
          dismissedActionIds,
        );
      }
      return next;
    })();

  const activeProjectIds = new Set(
    projects
      .filter(
        (p) =>
          p.lifecycle_status !== "archived" && p.lifecycle_status !== "paused",
      )
      .map((p) => p.id),
  );
  const missionControlAttentionCount =
    inboxSummary !== null
      ? visibleActionNeededItems.length
      : Object.entries(reconciledProjectActivityById).reduce(
          (sum, [pid, s]) =>
            activeProjectIds.has(pid)
              ? sum + (s?.needsAttentionCount ?? 0)
              : sum,
          0,
        );

  const sidebarNode = (
    <ProjectSidebar
      width={isMobile ? 288 : sidebarWidth}
      onCloseMobileDrawer={isMobile ? () => setSidebarOpen(false) : undefined}
      projects={projects}
      sessionsByProject={visibleSessionsByProject}
      standaloneSessions={visibleStandaloneSessions}
      agentConnections={agentConnections}
      workerNodes={workerNodes}
      projectActivityById={reconciledProjectActivityById}
      selectedProjectId={
        focusedProjectTabId ??
        (focusedPrTabId ||
        focusedIssueTabId ||
        showMissionControl ||
        showInbox ||
        showWorkflows
          ? null
          : selectedProjectId)
      }
      openSessionIds={openSessions.map((s) => s.id)}
      focusedSessionId={
        focusedPrTabId ||
        focusedIssueTabId ||
        focusedProjectTabId ||
        showMissionControl ||
        showInbox ||
        showWorkflows
          ? null
          : focusedSessionId
      }
      pinnedSessionIds={pinnedSessionIds}
      onTogglePinSession={togglePinSession}
      sessionActivity={sessionActivity}
      onSelectProject={(id) => {
        openProjectTab(id);
      }}
      onTogglePinProject={handleTogglePinProject}
      onSetProjectLifecycle={handleSetProjectLifecycle}
      onSetProjectGroup={handleSetProjectGroup}
      onOpenMissionControl={
        settings.showSidebarMissionControl ? openMissionControl : undefined
      }
      isMissionControlActive={isMissionControlActive}
      missionControlBadgeCount={missionControlAttentionCount}
      onOpenWorkflows={
        settings.showSidebarWorkflows ? () => openWorkflowLibrary() : undefined
      }
      isWorkflowsActive={showWorkflows}
      onOpenInbox={settings.showSidebarInbox ? openInbox : undefined}
      isInboxActive={showInbox}
      inboxBadgeCount={inboxBadgeCount}
      onCreateProject={handleCreateProject}
      onOpenCreateProject={() => {
        closeSidebarOnMobile();
        setShowCreateProject(true);
      }}
      onOpenPullRemoteProject={
        settings.experimentalProjectWorkerSync
          ? () => {
              closeSidebarOnMobile();
              setShowPullRemoteProject(true);
            }
          : undefined
      }
      onSyncProjectWithWorker={
        settings.experimentalProjectWorkerSync
          ? (proj) => {
              closeSidebarOnMobile();
              setWorkerSyncProject(proj);
            }
          : undefined
      }
      onCreateSession={handleQuickCreateSession}
      onCreateStandaloneSession={handleCreateStandaloneSession}
      onCreateQuickChat={handleCreateQuickChat}
      onCreateCaptainSession={handleCreateCaptainSession}
      isCreatingSession={isCreatingSession}
      onDeleteSession={handleDeleteSession}
      onOpenSession={openSession}
      onRenameSession={async (sess, newTitle) => {
        const updated = await updateSessionTitle(sess.id, newTitle);
        handleSessionUpdated(updated);
      }}
      onMoveSessionToProject={handleMoveSessionToProject}
      onSnoozeSession={handleSnoozeSession}
      onUnsnoozeSession={handleUnsnoozeSession}
      tags={tags}
      sessionTagIds={sessionTagIds}
      onCreateTag={handleCreateTag}
      onUpdateTag={handleUpdateTag}
      onDeleteTag={handleDeleteTag}
      onToggleSessionTag={handleToggleSessionTag}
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
      onOpenPullRequests={
        settings.showSidebarPullRequests ? openPullRequestInboxTab : undefined
      }
      isPullRequestsActive={focusedPrTab?.kind === "inbox"}
      pullRequestBadgeCount={prReviewBadgeCount}
      onOpenIssues={
        settings.showSidebarIssues ? () => openIssuesInboxTab() : undefined
      }
      isIssuesActive={focusedIssueTab?.kind === "inbox"}
      onHideWorkspaceNavItem={(item) => {
        const settingKey =
          item === "missionControl"
            ? "showSidebarMissionControl"
            : item === "workflows"
              ? "showSidebarWorkflows"
              : item === "inbox"
                ? "showSidebarInbox"
                : item === "pullRequests"
                  ? "showSidebarPullRequests"
                  : "showSidebarIssues";
        commitSettings((prev) => ({ ...prev, [settingKey]: false }));
      }}
      workspaceShortcuts={settings.workspaceShortcuts}
      onOpenSettings={() => {
        closeSidebarOnMobile();
        openSettings("chat");
      }}
      onOpenImportSessions={() => {
        closeSidebarOnMobile();
        setShowImportSessions(true);
      }}
      activeBackendLabel={activeBackendLabel}
      darkMode={darkMode}
      onToggleDarkMode={() => setDarkMode(!darkMode)}
    />
  );

  const simpleCaptainSessions = isSimpleMode
    ? Array.from(
        new Map(
          [...allSessions, ...openSessions]
            .filter((s) => s.session_kind === "captain")
            .map((s) => [s.id, s] as const),
        ).values(),
      ).sort((a, b) =>
        (b.updated_at || "").localeCompare(a.updated_at || ""),
      )
    : [];
  const simpleCaptainRunningSessionIds = isSimpleMode
    ? new Set(
        Object.entries(sessionActivity)
          .filter(([, a]) => a.isLoading)
          .map(([id]) => id),
      )
    : undefined;
  const handleSelectSimpleCaptainSession = (sess: Session) => {
    setSimpleShowInbox(false);
    setSimpleOverlayStack([]);
    setShowMissionControl(false);
    setShowInbox(false);
    setShowWorkflows(false);
    setFocusedProjectTabId(null);
    setFocusedPrTabId(null);
    setFocusedIssueTabId(null);
    openSession(sess, "focus");
  };
  const handleNewSimpleCaptainSession = (projectId: string | null) => {
    setSimpleShowInbox(false);
    setSimpleOverlayStack([]);
    setShowMissionControl(false);
    setShowInbox(false);
    setShowWorkflows(false);
    setFocusedProjectTabId(null);
    setFocusedPrTabId(null);
    setFocusedIssueTabId(null);
    void handleCreateCaptainSession(projectId);
  };
  const handleRenameSimpleCaptainSession = async (
    sess: Session,
    newTitle: string,
  ) => {
    const trimmed = newTitle.trim();
    if (!trimmed) return;
    const updated = await updateSessionTitle(sess.id, trimmed);
    handleSessionUpdated(updated);
  };
  const simpleCaptainSwitcherProps = {
    captainSessions: simpleCaptainSessions,
    activeCaptainSessionId: focusedSessionId,
    projects,
    runningSessionIds: simpleCaptainRunningSessionIds,
    unreadCaptainSessions,
    isCreatingSession,
    onSelectCaptainSession: handleSelectSimpleCaptainSession,
    onNewCaptainSession: handleNewSimpleCaptainSession,
    onRenameCaptainSession: handleRenameSimpleCaptainSession,
  };

  return (
    <BrowserHistoryProvider value={browserHistoryController}>
    <div className="fixed inset-0 flex flex-col h-dvh w-full overflow-hidden bg-background helix-glass-canvas text-foreground pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
      <AppTooltipLayer />
      <TitleBar
        uiMode={settings.uiMode}
        onChangeUiMode={handleChangeUiMode}
        layoutMode={layoutMode}
        onChangeLayoutMode={handleChangeLayoutMode}
        simpleCaptainSwitcher={
          isSimpleMode && isMobile ? (
            <CaptainSwitcher variant="top" {...simpleCaptainSwitcherProps} />
          ) : undefined
        }
        sidebarOpen={sidebarOpen}
        toggleSidebarShortcut={settings.workspaceShortcuts.toggleSidebar}
        needsAttentionCount={globalPendingActions.allItems.length}
        needsAttentionDrawerOpen={needsAttentionDrawerOpen}
        onToggleNeedsAttentionDrawer={() =>
          setNeedsAttentionDrawerOpen((v) => !v)
        }
        onToggleSidebar={() => {
          setMobileTabSwitcherOpen(false);
          setMobileMoreSheetOpen(false);
          setSidebarOpen((v) => !v);
        }}
        mobileActiveTabLabel={(() => {
          if (isSimpleMode) return undefined;
          if (openMissionControlTab && isMissionControlActive) {
            return t("navigation:views.missionControl");
          }
          if (showWorkflows) return t("navigation:views.workflows");
          if (openInboxTab && showInbox) return t("navigation:views.inbox");
          if (focusedPrTabId) {
            const prTab = openPrTabs.find((tab) => tab.id === focusedPrTabId);
            if (!prTab || prTab.kind === "inbox") {
              return t("navigation:views.pullRequests");
            }
            return prTab.title;
          }
          if (focusedIssueTabId) {
            const issueTab = openIssueTabs.find(
              (tab) => tab.id === focusedIssueTabId,
            );
            if (!issueTab || issueTab.kind === "inbox") {
              return t("navigation:views.issues");
            }
            return issueTab.title;
          }
          if (focusedProjectTabId) {
            return (
              openProjectTabs.find((p) => p.id === focusedProjectTabId)?.name ??
              t("navigation:simpleMode.project")
            );
          }
          const focusedSession = openSessions.find(
            (s) => s.id === focusedSessionId,
          );
          if (focusedSession) {
            const titles = disambiguateCaptainTabTitles(openSessions);
            return titles.get(focusedSession.id) ?? focusedSession.title;
          }
          return "Tabs";
        })()}
        mobileOpenTabCount={
          (openMissionControlTab ? 1 : 0) +
          (openInboxTab ? 1 : 0) +
          openSessions.length +
          openProjectTabs.length +
          openPrTabs.length +
          openIssueTabs.length
        }
        onOpenMobileTabSwitcher={() => {
          setSidebarOpen(false);
          setMobileMoreSheetOpen(false);
          setMobileTabSwitcherOpen(true);
        }}
        onOpenCommandPalette={() => setShowPalette(true)}
        onNewQuickChat={() => void handleCreateStandaloneSession()}
        onNewProject={() => setShowCreateProject(true)}
        onOpenSettings={() => openSettings("chat")}
        onOpenUsageReport={() => setShowUsageReport(true)}
        onOpenBackends={() => setShowBackends(true)}
        activeBackendLabel={activeBackendLabel}
        darkMode={darkMode}
        onToggleDarkMode={() => setDarkMode(!darkMode)}
        availableUpdate={availableUpdate}
        isInstallingUpdate={isInstallingUpdate}
        updateProgress={updateProgress}
        updateStage={updateStage}
        updateError={updateError}
        onInstallUpdate={handleInstallUpdate}
        onCheckForUpdates={handleCheckForUpdates}
        onQuitApp={handleQuitApp}
        canInstallPwa={canInstallPwa}
        onInstallPwa={() => {
          void promptPwaInstall();
        }}
      />
      {activeRemote &&
        bootstrapStatus === "ready" &&
        (!activeRemoteUrlValidation || activeRemoteUrlValidation.ok) && (
          <ConnectionStatusBanner
            status={remoteConnectionStatus}
            serverName={activeBackendLabel}
            onRetry={handleRetryConnection}
          />
        )}
      {activeRemote &&
        activeRemoteUrlValidation &&
        !activeRemoteUrlValidation.ok && (
          <div
            role="alert"
            className="px-3 py-2 bg-destructive/12 border-b border-destructive/35 text-xs flex flex-wrap items-center justify-between gap-2 shrink-0"
          >
            <div className="flex items-center gap-2 min-w-0 text-destructive">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span className="font-medium truncate">
                Invalid server URL for &ldquo;{activeRemote.name}&rdquo; (
                <code className="font-mono">
                  {activeRemote.url || "empty"}
                </code>
                ): {activeRemoteUrlValidation.error}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setShowBackends(true)}
              >
                Open Backends &amp; Paired Devices
              </Button>
              {isTauriEnv() && (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    setActiveBackendId("local");
                    setBootstrapStatus("loading");
                    setSelectedProjectId(null);
                    setOpenSessions([]);
                    setOpenProjectTabIds([]);
                    setFocusedProjectTabId(null);
                    setOpenPrTabs([]);
                    setFocusedPrTabId(null);
                    setOpenIssueTabs([]);
                    setFocusedIssueTabId(null);
                    setOpenMissionControlTab(true);
                    setShowMissionControl(false);
                    setOpenInboxTab(false);
                    setShowInbox(false);
                    setFocusedSessionId(null);
                    setSessionActivity({});
                    setBtwDrafts({});
                    setActiveBackendState(getActiveBackendId());
                  }}
                >
                  Switch to Local
                </Button>
              )}
            </div>
          </div>
        )}
      {popoutError && (
        <div
          role="alert"
          data-testid="popout-error-toast"
          className="px-3 py-2 bg-destructive/12 border-b border-destructive/35 text-xs flex items-center justify-between gap-2 shrink-0"
        >
          <div className="flex items-center gap-2 min-w-0 text-destructive">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span className="font-medium truncate">{popoutError}</span>
          </div>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Dismiss pop-out error"
            onClick={() => setPopoutError(null)}
            className="h-6 w-6 text-destructive hover:text-destructive shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
      )}
      {bootstrapStatus === "ready" && interruptedSessions.length > 0 && (
        <InterruptedSessionsBanner
          sessions={interruptedSessions}
          onResume={async (sessionIds) => {
            const res = await resumeInterruptedSessions(sessionIds);
            try {
              const refreshed = await listInterruptedSessions();
              setInterruptedSessions(Array.isArray(refreshed) ? refreshed : []);
            } catch {
              setInterruptedSessions((prev) =>
                sessionIds
                  ? prev.filter((s) => !sessionIds.includes(s.sessionId))
                  : [],
              );
            }
            return res;
          }}
          onDismiss={async (sessionIds) => {
            const count = await dismissInterruptedSessions(sessionIds);
            try {
              const refreshed = await listInterruptedSessions();
              setInterruptedSessions(Array.isArray(refreshed) ? refreshed : []);
            } catch {
              setInterruptedSessions((prev) =>
                sessionIds
                  ? prev.filter((s) => !sessionIds.includes(s.sessionId))
                  : [],
              );
            }
            return count;
          }}
          onOpenSession={(sid, pid) => {
            if (isSimpleMode) {
              void handleOpenSessionInSimpleOverlay(sid, pid);
            } else {
              void handleOpenSessionById(sid, pid);
            }
          }}
        />
      )}
      <div className="flex-1 flex min-h-0 overflow-hidden relative">
        {!isSimpleMode && sidebarPresence.shouldRender &&
          (isMobile ? (
            <div
              aria-hidden={!sidebarOpen || undefined}
              data-state={sidebarPresence.isVisible ? "open" : "closed"}
              className={cn(
                "fixed inset-0 z-[50] flex pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]",
                !sidebarOpen && "pointer-events-none",
              )}
            >
              <div
                className={cn(
                  "relative z-10 h-full max-w-[85vw] bg-background helix-glass-sidebar shadow-2xl will-change-transform transition-transform duration-[380ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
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

      <div className="flex-1 flex flex-col min-w-0 min-h-0 h-full overflow-hidden relative">
        {isSimpleMode && !isMobile && (
          <SimpleModeBar
            captainSessions={simpleCaptainSessions}
            activeCaptainSessionId={focusedSessionId}
            projects={projects}
            runningSessionIds={simpleCaptainRunningSessionIds}
            unreadCaptainSessions={unreadCaptainSessions}
            inboxBadgeCount={inboxBadgeCount}
            needsAttentionCount={globalPendingActions.allItems.length}
            showingInbox={simpleShowInbox}
            needsAttentionDrawerOpen={needsAttentionDrawerOpen}
            onToggleNeedsAttentionDrawer={() =>
              setNeedsAttentionDrawerOpen((v) => !v)
            }
            activeView={
              simpleShowInbox
                ? "inbox"
                : showWorkflows
                  ? "workflows"
                  : focusedPrTabId
                    ? "prs"
                    : focusedIssueTabId
                      ? "issues"
                      : showMissionControl || isMissionControlActive
                        ? "mission_control"
                        : "chat"
            }
            prBadgeCount={prReviewBadgeCount}
            showMissionControl={settings.showSidebarMissionControl}
            showWorkflows={settings.showSidebarWorkflows}
            showInbox={settings.showSidebarInbox}
            showPullRequests={settings.showSidebarPullRequests}
            showIssues={settings.showSidebarIssues}
            isCreatingSession={isCreatingSession}
            onSelectView={(view) => {
              setSimpleOverlayStack([]);
              if (view === "inbox") {
                setShowWorkflows(false);
                setSimpleShowInbox(true);
                return;
              }
              setSimpleShowInbox(false);
              if (view === "workflows") {
                openWorkflowLibrary();
                return;
              }
              setShowWorkflows(false);
              if (view === "mission_control") {
                openMissionControl();
                return;
              }
              if (view === "prs") {
                openPullRequestInboxTab();
                return;
              }
              if (view === "issues") {
                openIssuesInboxTab();
                return;
              }
              // "chat": return to active Captain thread (or open/create one)
              setShowMissionControl(false);
              setShowInbox(false);
              setFocusedProjectTabId(null);
              setFocusedPrTabId(null);
              setFocusedIssueTabId(null);
              const currentFocused = openSessions.find(
                (s) => s.id === focusedSessionId,
              );
              if (currentFocused?.session_kind === "captain") {
                return;
              }
              const existingCaptain =
                allSessions.find(
                  (s) => s.session_kind === "captain" && !s.project_id,
                ) ??
                allSessions.find((s) => s.session_kind === "captain") ??
                null;
              if (existingCaptain) {
                openSession(existingCaptain, "focus");
              } else {
                void handleCreateCaptainSession(null);
              }
            }}
            onSelectCaptainSession={handleSelectSimpleCaptainSession}
            onNewCaptainSession={handleNewSimpleCaptainSession}
            onRenameCaptainSession={handleRenameSimpleCaptainSession}
            onToggleInbox={() => {
              setSimpleOverlayStack([]);
              setShowWorkflows(false);
              setSimpleShowInbox((v) => !v);
            }}
          />
        )}
        {!isSimpleMode &&
          (openMissionControlTab ||
          openInboxTab ||
          openPrTabs.length > 0 ||
          openIssueTabs.length > 0 ||
          openProjectTabs.length > 0 ||
          visibleSessions.length <= 1 ||
          openSessions.length > visibleSessions.length) && (
          <SessionTabBar
            openMissionControlTab={openMissionControlTab}
            focusedMissionControlTab={
              openMissionControlTab && isMissionControlActive
            }
            missionControlBadgeCount={missionControlAttentionCount}
            onSelectMissionControlTab={openMissionControl}
            onCloseMissionControlTab={
              openInboxTab ||
              openSessions.length > 0 ||
              openProjectTabs.length > 0 ||
              openPrTabs.length > 0 ||
              openIssueTabs.length > 0
                ? closeMissionControlTab
                : undefined
            }
            openInboxTab={openInboxTab}
            focusedInboxTab={openInboxTab && showInbox}
            inboxBadgeCount={inboxBadgeCount}
            onSelectInboxTab={openInbox}
            onCloseInboxTab={closeInboxTab}
            openSessions={openSessions}
            focusedSessionId={focusedSessionId}
            visibleSessionIds={visibleSessions.map((s) => s.id)}
            openProjectTabs={openProjectTabs}
            focusedProjectTabId={focusedProjectTabId}
            openPrTabs={openPrTabs}
            focusedPrTabId={focusedPrTabId}
            openIssueTabs={openIssueTabs}
            focusedIssueTabId={focusedIssueTabId}
            projects={projects}
            agentConnections={agentConnections}
            sessionActivity={sessionActivity}
            onSelectSession={(s) => {
              clearSessionCompletion(s.id);
              startTransition(() => {
                setSelectedProjectId(s.project_id);
                setFocusedPrTabId(null);
                setFocusedIssueTabId(null);
                setFocusedProjectTabId(null);
                setShowMissionControl(false);
                setShowInbox(false);
                setShowWorkflows(false);
                setFocusedSessionId(s.id);
                requestComposerFocus(s.id);
              });
            }}
            onCloseSession={closeSession}
            onSelectProjectTab={(project) => {
              setSelectedProjectId(project.id);
              setFocusedProjectTabId(project.id);
              setFocusedPrTabId(null);
              setFocusedIssueTabId(null);
              setShowMissionControl(false);
              setShowInbox(false);
              setShowWorkflows(false);
              void refreshProjectSessions(project.id);
            }}
            onCloseProjectTab={closeProjectTab}
            onOpenProjectSettings={openProjectTab}
            onSelectPrTab={(tab) => {
              setFocusedPrTabId(tab.id);
              setFocusedIssueTabId(null);
              setFocusedProjectTabId(null);
              setShowMissionControl(false);
              setShowInbox(false);
              setShowWorkflows(false);
            }}
            onClosePrTab={closePrTab}
            onSelectIssueTab={(tab) => {
              setFocusedIssueTabId(tab.id);
              setFocusedPrTabId(null);
              setFocusedProjectTabId(null);
              setShowMissionControl(false);
              setShowInbox(false);
              setShowWorkflows(false);
            }}
            onCloseIssueTab={closeIssueTab}
            onCloseManySessions={closeManySessions}
            onCloseTabs={closeTabs}
            onReorderSessions={reorderSessions}
            onDetachSession={detachSessionToWindow}
            onDetachWorkspaceTab={detachWorkspaceTabToWindow}
            pinnedSessionIds={pinnedSessionIds}
            onTogglePinSession={togglePinSession}
            onNewTab={handleCreateStandaloneSession}
            isCreatingSession={isCreatingSession}
          />
        )}

        <main className="flex-1 min-h-0 overflow-hidden relative">
          {isSimpleMode && simpleShowInbox ? (
            <div className="h-full flex flex-col min-h-0">
              <div className="hidden lg:flex px-3 py-2 border-b border-border/60 bg-muted/20 items-center justify-between gap-2 shrink-0">
                <button
                  type="button"
                  data-testid="simple-inbox-back"
                  onClick={() => setSimpleShowInbox(false)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground hover:text-primary transition-colors cursor-pointer"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>Back to Captain</span>
                </button>
                <span className="text-xs text-muted-foreground">Inbox</span>
              </div>
              <div className="flex-1 min-h-0 overflow-hidden">
                <UnifiedInboxView
                  key={activeBackendId}
                  projects={projects}
                  sessions={allSessions}
                  initialSummary={inboxSummary}
                  onOpenSession={(sid, pid, opts) =>
                    void handleOpenSessionInSimpleOverlay(sid, pid, opts)
                  }
                  onOpenMissionControlTaskQueue={openMissionControlTaskQueue}
                  onInboxSummaryChange={handleInboxSummaryChange}
                />
              </div>
            </div>
          ) : showInbox ? (
            <UnifiedInboxView
              key={activeBackendId}
              projects={projects}
              sessions={allSessions}
              initialSummary={inboxSummary}
              onOpenSession={(sid, pid, opts) =>
                void handleOpenSessionById(sid, pid, opts)
              }
              onOpenMissionControlTaskQueue={openMissionControlTaskQueue}
              onInboxSummaryChange={handleInboxSummaryChange}
            />
          ) : showWorkflows ? (
            <WorkflowLibraryView
              projectId={workflowsLibraryProjectId}
              projectName={
                workflowsLibraryProjectId
                  ? (projects.find((p) => p.id === workflowsLibraryProjectId)
                      ?.name ?? null)
                  : null
              }
              projects={projects}
              hasGitProject={Boolean(
                workflowsLibraryProjectId &&
                  projects
                    .find((p) => p.id === workflowsLibraryProjectId)
                    ?.working_dir?.trim(),
              )}
              refreshKey={workflowsRefreshKey}
              onSelectProject={(pid) => setWorkflowsLibraryProjectId(pid)}
              onNewWorkflow={() =>
                openNewWorkflowEditor(workflowsLibraryProjectId)
              }
              onGenerateWithAi={() =>
                openNewWorkflowEditor(workflowsLibraryProjectId, {
                  openAiBuilder: true,
                })
              }
              onEditWorkflow={(wf) => void handleEditWorkflowFromLibrary(wf)}
              onRunWorkflow={(wf) => void handleRunWorkflowFromLibrary(wf)}
              onImportYaml={handleImportWorkflowYaml}
              onWorkflowForked={() => setWorkflowsRefreshKey((k) => k + 1)}
              onWorkflowDeleted={() => setWorkflowsRefreshKey((k) => k + 1)}
            />
          ) : showMissionControl ? (
            <MissionControlView
              key={activeBackendId}
              projects={projects}
              projectActivityById={projectActivityById}
              initialActionNeededItems={inboxSummary?.actionNeeded ?? null}
              initialTab={missionControlNavTarget?.tab}
              initialTaskStatusFilter={missionControlNavTarget?.taskStatusFilter}
              initialTaskProjectFilter={missionControlNavTarget?.taskProjectFilter}
              navigationNonce={missionControlNavTarget?.nonce}
              onActivityRollupChange={handleActivityRollupChange}
              onActionNeededChange={handleMissionControlActionNeededChange}
              agentConnections={agentConnections}
              activeBackendLabel={activeBackendLabel}
              isCreatingSession={isCreatingSession}
              onOpenProject={(pid) => openProjectTab(pid)}
              onOpenSession={(sid, pid, opts) =>
                isSimpleMode
                  ? void handleOpenSessionInSimpleOverlay(sid, pid, opts)
                  : void handleOpenSessionById(sid, pid, opts)
              }
              onCreateSession={handleQuickCreateSession}
              onCreateStandaloneSession={handleCreateStandaloneSession}
              onStartTeamworkSession={handleStartTeamworkSession}
              onOpenCreateProject={() => setShowCreateProject(true)}
              onOpenCommandPalette={() => setShowPalette(true)}
              onOpenAgents={() => openSettings("agents")}
              onOpenBackends={() => setShowBackends(true)}
              onOpenInbox={openInbox}
              onOpenPullRequests={openPullRequestInboxTab}
              onOpenProjectIssues={(pid) => openIssuesInboxTab(pid)}
              onTogglePinProject={handleTogglePinProject}
              onSetProjectLifecycle={handleSetProjectLifecycle}
            />
          ) : focusedIssueTab ? (
            focusedIssueTab.kind === "inbox" ? (
              <PanelErrorBoundary
                label="Issues & Work Items"
                className="h-full min-h-0"
              >
              <AllIssuesView
                projects={projects}
                initialProjectFilter={initialIssueProjectFilter}
                onOpenIssueTab={isSimpleMode ? undefined : openIssueDetailTab}
                onSendToCaptain={
                  isSimpleMode ? handleSendToCaptainInSimpleMode : undefined
                }
                onSendToPlanner={handleSendToPlanner}
                onOpenPullRequest={(pid, pname, pr, provider) =>
                  openPullRequestDetailTab({
                    projectId: pid,
                    projectName: pname,
                    pr: {
                      provider,
                      number: pr.number,
                      title: pr.title || `PR #${pr.number}`,
                      url: pr.url,
                      state: pr.state || "open",
                      isDraft: false,
                      headBranch: "",
                      baseBranch: "",
                      labels: [],
                      createdAt: "",
                      updatedAt: "",
                    },
                  })
                }
                onOpenProject={(pid) => openProjectTab(pid)}
                onOpenSettings={() => openSettings("source_control")}
                onSessionCreated={async (sid) => {
                  const found = allSessions.find((s) => s.id === sid);
                  if (found) {
                    openSession(found, "focus");
                    return;
                  }
                  for (const proj of projects) {
                    const list = await listSessionsForProject(proj.id).catch(
                      () => [],
                    );
                    const match = list.find((s) => s.id === sid);
                    if (match) {
                      await refreshProjectSessions(proj.id);
                      openSession(match, "focus");
                      return;
                    }
                  }
                }}
              />
              </PanelErrorBoundary>
            ) : focusedIssueTab.projectId && focusedIssueTab.issueKey ? (
              <IssueDetailView
                fullHeight
                projectId={focusedIssueTab.projectId}
                projectName={focusedIssueTab.projectName}
                issueScope={focusedIssueTab.issueScope}
                issueKey={focusedIssueTab.issueKey}
                onOpenProject={(pid) => openProjectTab(pid)}
                onOpenSettings={() => openSettings("source_control")}
                onSendToPlanner={handleSendToPlanner}
                onSessionCreated={async (sid) => {
                  const pid = focusedIssueTab.projectId!;
                  await refreshProjectSessions(pid);
                  const list = await listSessionsForProject(pid);
                  const found = list.find((s) => s.id === sid);
                  if (found) openSession(found, "focus");
                }}
                onOpenLinkedPr={(pr, summary) =>
                  openPullRequestDetailTab({
                    projectId: focusedIssueTab.projectId!,
                    projectName: focusedIssueTab.projectName || "Project",
                    pr: {
                      provider: summary.provider,
                      number: pr.number,
                      title: pr.title || `PR #${pr.number}`,
                      url: pr.url,
                      state: pr.state || "open",
                      isDraft: false,
                      headBranch: "",
                      baseBranch: "",
                      labels: [],
                      createdAt: summary.createdAt,
                      updatedAt: summary.updatedAt,
                    },
                  })
                }
                onIssueUpdated={(detail) => {
                  setOpenIssueTabs((prev) =>
                    prev.map((t) =>
                      t.id === focusedIssueTab.id
                        ? {
                            ...t,
                            title: detail.summary.title,
                            state: detail.summary.state,
                            stateCategory: detail.summary.stateCategory,
                          }
                        : t,
                    ),
                  );
                }}
              />
            ) : null
          ) : focusedPrTab ? (
            focusedPrTab.kind === "inbox" ? (
              <AllPullRequestsView
                projects={projects}
                onOpenPullRequestTab={
                  isSimpleMode ? undefined : openPullRequestDetailTab
                }
                onReviewCountChange={setPrReviewBadgeCount}
                onOpenProject={(pid) => {
                  openProjectTab(pid);
                }}
                onOpenSettings={() => openSettings("source_control")}
                onSessionCreated={async (sid) => {
                  const found = allSessions.find((s) => s.id === sid);
                  if (found) {
                    openSession(found, "focus");
                    return;
                  }
                  for (const proj of projects) {
                    const list = await listSessionsForProject(proj.id).catch(() => []);
                    const match = list.find((s) => s.id === sid);
                    if (match) {
                      await refreshProjectSessions(proj.id);
                      openSession(match, "focus");
                      return;
                    }
                  }
                }}
              />
            ) : focusedPrTab.projectId && focusedPrTab.prNumber != null ? (
              <PullRequestDetailView
                fullHeight
                projectId={focusedPrTab.projectId}
                projectName={focusedPrTab.projectName}
                repoPath={focusedPrTab.repoPath}
                prNumber={focusedPrTab.prNumber}
                onOpenProject={(pid) => {
                  openProjectTab(pid);
                }}
                onSessionCreated={async (sid) => {
                  const pid = focusedPrTab.projectId!;
                  await refreshProjectSessions(pid);
                  const list = await listSessionsForProject(pid);
                  const found = list.find((s) => s.id === sid);
                  if (found) openSession(found, "focus");
                }}
                onPrUpdated={(detail) => {
                  setOpenPrTabs((prev) =>
                    prev.map((t) =>
                      t.id === focusedPrTab.id
                        ? {
                            ...t,
                            title: detail.summary.title,
                            state: detail.summary.state,
                            isDraft: detail.summary.isDraft,
                          }
                        : t,
                    ),
                  );
                }}
              />
            ) : null
          ) : showProjectDetail && focusedProjectTab ? (
            <ProjectDetail
              key={focusedProjectTab.id}
              project={focusedProjectTab}
              onProjectUpdated={handleProjectUpdated}
              onProjectDeleted={handleProjectDeleted}
              onSessionSelected={async (id) => {
                await refreshProjectSessions(focusedProjectTab.id);
                const list = await listSessionsForProject(focusedProjectTab.id);
                const found = list.find((s) => s.id === id);
                if (found) openSession(found, "focus");
              }}
              onSessionTiled={(session) => openSession(session, "tile")}
              onSessionDeleted={(id) => {
                clearSessionDraft(id);
                clearSessionScrollState(id);
                clearCachedSessionMessages(id);
                clearSessionCompletion(id);
                cleanupSessionNativeBrowser(id);
                pruneWorkerStreamSession(id);
                setOpenSessions((prev) => prev.filter((s) => s.id !== id));
                if (focusedSessionId === id) {
                  setFocusedSessionId(null);
                }
                refreshProjectSessions(focusedProjectTab.id);
              }}
              onOpenMemory={(pid) => {
                setSelectedProjectId(pid);
                setShowMemory(true);
              }}
              onOpenWorkerSync={
                settings.experimentalProjectWorkerSync
                  ? (proj) => setWorkerSyncProject(proj)
                  : undefined
              }
              onOpenPullRequestTab={(pr, repoPath) =>
                openPullRequestDetailTab({
                  projectId: focusedProjectTab.id,
                  projectName: focusedProjectTab.name,
                  repoPath,
                  pr,
                })
              }
              onOpenIssueTab={(issue, issueScope) =>
                openIssueDetailTab({
                  projectId: focusedProjectTab.id,
                  projectName: focusedProjectTab.name,
                  issueScope,
                  issue,
                })
              }
              onOpenSourceControlSettings={() => openSettings("source_control")}
              onManageAgents={() => openSettings("agents")}
              onStartTeamwork={(pid, initialPrompt) =>
                void handleStartProjectTeamwork(pid, initialPrompt)
              }
              onSendToPlanner={handleSendToPlanner}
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
                  onClick={() => {
                    clearSessionCompletion(sess.id);
                    if (visibleSessions.length > 1) {
                      setFocusedSessionId(sess.id);
                    }
                  }}
                  onFocusCapture={() => {
                    clearSessionCompletion(sess.id);
                    if (visibleSessions.length > 1) {
                      setFocusedSessionId(sess.id);
                    }
                  }}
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
                            openProjectTab(sess.project_id!);
                          }
                        : undefined
                    }
                    onSessionUpdated={handleSessionUpdated}
                    onSessionForked={(result) => {
                      if (isSimpleMode) {
                        if (result.session.project_id) {
                          void refreshProjectSessions(result.session.project_id);
                        } else {
                          setStandaloneSessions((prev) => [result.session, ...prev]);
                        }
                        pushSimpleOverlaySession(result.session, "Back to Captain");
                      } else {
                        handleSessionForked(sess.id, result);
                      }
                    }}
                    scrollToMessageId={
                      scrollToMessageRequest?.sessionId === sess.id
                        ? (scrollToMessageRequest.messageId ?? null)
                        : null
                    }
                    scrollToNotificationId={
                      scrollToMessageRequest?.sessionId === sess.id
                        ? (scrollToMessageRequest.notificationId ?? null)
                        : null
                    }
                    scrollToMessageToken={
                      scrollToMessageRequest?.sessionId === sess.id
                        ? scrollToMessageRequest.token
                        : 0
                    }
                    onScrollToMessageHandled={handleScrollToMessageHandled}
                    inboxActionNeededItems={inboxSummary?.actionNeeded ?? null}
                    totalPendingAttentionCount={globalPendingActions.allItems.length}
                    onOpenNeedsAttentionDrawer={() =>
                      setNeedsAttentionDrawerOpen(true)
                    }
                    onInboxSummaryNeedsRefresh={refreshInboxSummary}
                    onOpenSession={(sid) =>
                      isSimpleMode
                        ? void handleOpenSessionInSimpleOverlay(
                            sid,
                            sess.project_id,
                          )
                        : void handleOpenSessionById(sid, sess.project_id)
                    }
                    onOpenUsageReport={() => setShowUsageReport(true)}
                    onOpenPullRequest={
                      sess.project_id
                        ? (link) => {
                            const prNum = Number.parseInt(link.itemKey, 10);
                            if (!Number.isFinite(prNum)) return;
                            const proj = projects.find((p) => p.id === sess.project_id);
                            openPullRequestDetailTab({
                              projectId: sess.project_id!,
                              projectName: proj?.name || "Project",
                              repoPath: link.scope || undefined,
                              pr: {
                                provider:
                                  link.provider === "azure_devops"
                                    ? "azure_devops"
                                    : "github",
                                number: prNum,
                                title: link.title || `PR #${prNum}`,
                                url: link.url || "",
                                state: link.state || "open",
                                isDraft: (link.state || "").toLowerCase() === "draft",
                                headBranch: "",
                                baseBranch: "",
                                labels: [],
                                createdAt: link.createdAt,
                                updatedAt: link.updatedAt,
                              },
                            });
                          }
                        : undefined
                    }
                    onOpenIssue={
                      sess.project_id
                        ? (link) => {
                            const proj = projects.find(
                              (p) => p.id === sess.project_id,
                            );
                            const provider =
                              link.provider === "azure_devops"
                                ? "azure_devops"
                                : link.provider === "gitlab"
                                  ? "gitlab"
                                  : "github";
                            const displayKey =
                              provider === "azure_devops"
                                ? `AB#${link.itemKey}`
                                : `#${link.itemKey}`;
                            openIssueDetailTab({
                              projectId: sess.project_id!,
                              projectName: proj?.name || "Project",
                              issueScope: link.scope || undefined,
                              issue: {
                                provider,
                                key: link.itemKey,
                                displayKey,
                                title: link.title || displayKey,
                                url: link.url || "",
                                state: link.state || "open",
                                stateCategory:
                                  (link.state || "").toLowerCase() === "closed"
                                    ? "closed"
                                    : "open",
                                assignees: [],
                                labels: [],
                                commentCount: 0,
                                createdAt: link.createdAt,
                                updatedAt: link.updatedAt,
                              },
                            });
                          }
                        : undefined
                    }
                    onTeamworkStarted={() => {
                      markQuickChatActive(sess.id);
                      setSidebarOpen(false);
                    }}
                    workflowsRefreshKey={workflowsRefreshKey}
                    pendingWorkflowToSelect={
                      pendingWorkflowSelection?.sessionId === sess.id
                        ? {
                            workflow: pendingWorkflowSelection.workflow,
                            nonce: pendingWorkflowSelection.nonce,
                          }
                        : null
                    }
                    onConsumePendingWorkflowSelection={
                      handleConsumePendingWorkflowSelection
                    }
                    onBrowseWorkflowLibrary={(pid) => openWorkflowLibrary(pid)}
                    onCreateNewWorkflow={(pid) => openNewWorkflowEditor(pid)}
                    onEditWorkflow={handleEditWorkflowFromLibrary}
                    onSaveAsWorkflow={handleSaveAsWorkflowFromRun}
                    onTeamworkDrawerOpened={handleTeamworkDrawerOpened}
                    compact={visibleSessions.length > 1}
                    isFocused={isFocused}
                    isVisible={true}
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
                            handleChangeLayoutMode("single");
                          }
                        : undefined
                    }
                    onDetachWindow={
                      isSimpleMode && sess.session_kind === "captain"
                        ? undefined
                        : () => detachSessionToWindow(sess)
                    }
                    isDetachingWindow={detachingSessionIds.has(sess.id)}
                    settings={settings}
                    onUpdateSettings={(patch) =>
                      commitSettings((prev) => ({ ...prev, ...patch }))
                    }
                    onDelegateToAgent={(opts) =>
                      handleDelegateToAgent(sess, opts)
                    }
                    onBtwQuestion={(opts) => handleBtwQuestion(sess, opts)}
                    onNewSession={() => {
                      if (sess.session_kind === "captain") {
                        void handleRolloverCaptainSession(sess);
                      } else if (sess.project_id) {
                        void handleQuickCreateSession(sess.project_id);
                      } else {
                        void handleCreateStandaloneSession();
                      }
                    }}
                    initialSavedMemories={captainInitialSavedMemories[sess.id]}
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
                    planPrefill={
                      pendingPlanPrefill?.sessionId === sess.id
                        ? pendingPlanPrefill.prefill
                        : null
                    }
                    onConsumePlanPrefill={() =>
                      setPendingPlanPrefill((prev) =>
                        prev && prev.sessionId === sess.id ? null : prev,
                      )
                    }
                    onConsumeInitialDraft={() =>
                      setBtwDrafts((prev) => {
                        if (!prev[sess.id]) return prev;
                        const next = { ...prev };
                        delete next[sess.id];
                        return next;
                      })
                    }
                    onClose={
                      isSimpleMode && sess.session_kind === "captain"
                        ? undefined
                        : () => closeSession(sess.id)
                    }
                    onDraftActivity={() => markQuickChatActive(sess.id)}
                    onOpenAgents={() => openSettings("agents")}
                    onOpenSettingsTab={(tab) => openSettings(tab)}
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
                        const nextTaskRunning = Boolean(existing?.isTaskRunning);
                        const nextIsLoading =
                          nextPromptLoading ||
                          nextTeamworkRunning ||
                          nextTaskRunning;
                        return {
                          ...prev,
                          [sess.id]: {
                            ...status,
                            isPromptLoading: nextPromptLoading,
                            isTeamworkRunning: nextTeamworkRunning,
                            isTaskRunning: nextTaskRunning,
                            isLoading: nextIsLoading,
                            completionState: nextIsLoading
                              ? null
                              : (existing?.completionState ?? null),
                            completionPulseUntil: nextIsLoading
                              ? null
                              : (existing?.completionPulseUntil ?? null),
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
                    data-native-browser-occlude="true"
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
            if (bootstrapStatus === "loading") {
              return (
                <WorkspaceBootstrapState
                  mode="loading"
                  isRemote={Boolean(activeRemote)}
                  serverName={activeBackendLabel}
                  connectionStatus={remoteConnectionStatus}
                  onRetry={handleRetryConnection}
                  onOpenBackends={() => setShowBackends(true)}
                />
              );
            }
            if (bootstrapStatus === "error") {
              return (
                <WorkspaceBootstrapState
                  mode="error"
                  isRemote={Boolean(activeRemote)}
                  serverName={activeBackendLabel}
                  connectionStatus={remoteConnectionStatus}
                  onRetry={handleRetryConnection}
                  onOpenBackends={() => setShowBackends(true)}
                />
              );
            }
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
              <MissionControlView
                key={activeBackendId}
                projects={projects}
                projectActivityById={projectActivityById}
                initialActionNeededItems={inboxSummary?.actionNeeded ?? null}
                initialTab={missionControlNavTarget?.tab}
                initialTaskStatusFilter={missionControlNavTarget?.taskStatusFilter}
                initialTaskProjectFilter={missionControlNavTarget?.taskProjectFilter}
                navigationNonce={missionControlNavTarget?.nonce}
                onActivityRollupChange={handleActivityRollupChange}
                onActionNeededChange={handleMissionControlActionNeededChange}
                agentConnections={agentConnections}
                activeBackendLabel={activeBackendLabel}
                isCreatingSession={isCreatingSession}
                onOpenProject={(pid) => openProjectTab(pid)}
                onOpenSession={(sid, pid, opts) =>
                  void handleOpenSessionById(sid, pid, opts)
                }
                onCreateSession={handleQuickCreateSession}
                onCreateStandaloneSession={handleCreateStandaloneSession}
                onStartTeamworkSession={handleStartTeamworkSession}
                onOpenCreateProject={() => setShowCreateProject(true)}
                onOpenCommandPalette={() => setShowPalette(true)}
                onOpenAgents={() => openSettings("agents")}
                onOpenBackends={() => setShowBackends(true)}
                onOpenInbox={openInbox}
                onOpenPullRequests={openPullRequestInboxTab}
                onOpenProjectIssues={(pid) => openIssuesInboxTab(pid)}
                onTogglePinProject={handleTogglePinProject}
                onSetProjectLifecycle={handleSetProjectLifecycle}
              />
            );
          })()}
          {isSimpleMode && topSimpleOverlay && (
            <div
              data-testid="simple-workstream-drawer"
              className="absolute inset-0 z-[48] flex justify-end"
            >
              <button
                type="button"
                data-testid="simple-workstream-backdrop"
                aria-label={topSimpleOverlay.backLabel}
                onClick={() => setSimpleOverlayStack([])}
                className="flex-1 bg-black/35 backdrop-blur-[1px] cursor-default"
              />
              <div className="relative w-full max-w-3xl h-full bg-background border-l border-border shadow-2xl flex flex-col min-w-0">
                <div className="px-2.5 sm:px-3 py-1.5 sm:py-2 border-b border-border/70 bg-muted/25 flex items-center justify-between gap-2 min-w-0 shrink-0">
                  <button
                    type="button"
                    data-testid="simple-workstream-back"
                    onClick={() =>
                      setSimpleOverlayStack((prev) => prev.slice(0, -1))
                    }
                    className="inline-flex items-center gap-1.5 min-h-[36px] sm:min-h-0 px-2 py-1 rounded-md hover:bg-accent text-xs font-medium text-foreground transition-colors cursor-pointer shrink-0"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    <span>{topSimpleOverlay.backLabel}</span>
                  </button>
                  <span className="text-xs text-muted-foreground truncate min-w-0">
                    {topSimpleOverlay.kind === "session"
                      ? topSimpleOverlay.session.title
                      : (projects.find((p) => p.id === topSimpleOverlay.projectId)
                          ?.name ?? "Project")}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      data-testid="simple-overlay-open-advanced"
                      aria-label={t("simpleDrawer.openInAdvancedTitle")}
                      title={t("simpleDrawer.openInAdvancedTitle")}
                      onClick={() => {
                        const entry = topSimpleOverlay;
                        setSimpleOverlayStack([]);
                        setSimpleShowInbox(false);
                        commitSettings((prev) => ({
                          ...prev,
                          uiMode: "advanced",
                        }));
                        if (entry.kind === "session") {
                          openSession(entry.session, "focus");
                        } else {
                          setSelectedProjectId(entry.projectId);
                          setOpenProjectTabIds((prev) =>
                            prev.includes(entry.projectId)
                              ? prev
                              : [...prev, entry.projectId],
                          );
                          setFocusedProjectTabId(entry.projectId);
                          setFocusedPrTabId(null);
                          setFocusedIssueTabId(null);
                          setShowMissionControl(false);
                          setShowInbox(false);
                        }
                      }}
                      className="inline-flex items-center justify-center gap-1 min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0 px-2 py-1 rounded-md hover:bg-accent text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    >
                      <span className="hidden sm:inline">{t("simpleDrawer.openInAdvanced")}</span>
                      <ArrowUpRight className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={t("simpleDrawer.closeDrawerAria")}
                      onClick={() => setSimpleOverlayStack([])}
                      className="inline-flex items-center justify-center h-9 w-9 sm:h-7 sm:w-7 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    >
                      <X className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
                    </button>
                  </div>
                </div>
                <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                  {topSimpleOverlay.kind === "session" ? (
                    <SessionView
                      key={`simple-overlay-${topSimpleOverlay.session.id}`}
                      session={topSimpleOverlay.session}
                      projects={projects}
                      scrollToMessageId={
                        scrollToMessageRequest?.sessionId ===
                        topSimpleOverlay.session.id
                          ? (scrollToMessageRequest.messageId ?? null)
                          : null
                      }
                      scrollToNotificationId={
                        scrollToMessageRequest?.sessionId ===
                        topSimpleOverlay.session.id
                          ? (scrollToMessageRequest.notificationId ?? null)
                          : null
                      }
                      scrollToMessageToken={
                        scrollToMessageRequest?.sessionId ===
                        topSimpleOverlay.session.id
                          ? scrollToMessageRequest.token
                          : 0
                      }
                      onScrollToMessageHandled={handleScrollToMessageHandled}
                      inboxActionNeededItems={inboxSummary?.actionNeeded ?? null}
                      totalPendingAttentionCount={globalPendingActions.allItems.length}
                      onOpenNeedsAttentionDrawer={() =>
                        setNeedsAttentionDrawerOpen(true)
                      }
                      onInboxSummaryNeedsRefresh={refreshInboxSummary}
                      projectName={
                        topSimpleOverlay.session.project_id
                          ? projects.find(
                              (p) => p.id === topSimpleOverlay.session.project_id,
                            )?.name
                          : undefined
                      }
                      onSessionUpdated={(updated) => {
                        handleSessionUpdated(updated);
                        setSimpleOverlayStack((prev) =>
                          prev.map((item) =>
                            item.kind === "session" &&
                            item.session.id === updated.id
                              ? { ...item, session: updated }
                              : item,
                          ),
                        );
                      }}
                      onOpenSession={(sid) =>
                        void handleOpenSessionInSimpleOverlay(
                          sid,
                          topSimpleOverlay.session.project_id,
                        )
                      }
                      onOpenProject={
                        topSimpleOverlay.session.project_id
                          ? () =>
                              pushSimpleOverlayProject(
                                topSimpleOverlay.session.project_id!,
                              )
                          : undefined
                      }
                      onOpenAgents={() => openSettings("agents")}
                      onOpenUsageReport={() => setShowUsageReport(true)}
                      workflowsRefreshKey={workflowsRefreshKey}
                      pendingWorkflowToSelect={
                        pendingWorkflowSelection?.sessionId ===
                        topSimpleOverlay.session.id
                          ? {
                              workflow: pendingWorkflowSelection.workflow,
                              nonce: pendingWorkflowSelection.nonce,
                            }
                          : null
                      }
                      onConsumePendingWorkflowSelection={
                        handleConsumePendingWorkflowSelection
                      }
                      onBrowseWorkflowLibrary={(pid) =>
                        openWorkflowLibrary(pid)
                      }
                      onCreateNewWorkflow={(pid) => openNewWorkflowEditor(pid)}
                      onEditWorkflow={handleEditWorkflowFromLibrary}
                      onSaveAsWorkflow={handleSaveAsWorkflowFromRun}
                      onTeamworkDrawerOpened={handleTeamworkDrawerOpened}
                      onDetachWindow={
                        topSimpleOverlay.session.session_kind === "captain"
                          ? undefined
                          : () =>
                              detachSessionToWindow(topSimpleOverlay.session, {
                                closeSimpleOverlay: true,
                              })
                      }
                      isDetachingWindow={detachingSessionIds.has(
                        topSimpleOverlay.session.id,
                      )}
                      settings={settings}
                      onUpdateSettings={(patch) =>
                        commitSettings((prev) => ({ ...prev, ...patch }))
                      }
                      isFocused={true}
                      isVisible={true}
                      hideParentBackButton={true}
                      inDrawer={true}
                    />
                  ) : (() => {
                    const overlayProject = projects.find(
                      (p) => p.id === topSimpleOverlay.projectId,
                    );
                    if (!overlayProject) return null;
                    return (
                      <ProjectDetail
                        key={`simple-overlay-project-${overlayProject.id}`}
                        project={overlayProject}
                        onProjectUpdated={handleProjectUpdated}
                        onProjectDeleted={(pid) => {
                          setSimpleOverlayStack([]);
                          handleProjectDeleted(pid);
                        }}
                        onSessionSelected={async (id) => {
                          await refreshProjectSessions(overlayProject.id);
                          const list = await listSessionsForProject(
                            overlayProject.id,
                          );
                          const found = list.find((s) => s.id === id);
                          if (found) pushSimpleOverlaySession(found);
                        }}
                        onSessionTiled={(session) =>
                          pushSimpleOverlaySession(session)
                        }
                        onSessionDeleted={(id) => {
                          clearSessionDraft(id);
                          clearSessionScrollState(id);
                          clearCachedSessionMessages(id);
                          clearSessionCompletion(id);
                          cleanupSessionNativeBrowser(id);
                          pruneWorkerStreamSession(id);
                          setOpenSessions((prev) =>
                            prev.filter((s) => s.id !== id),
                          );
                          refreshProjectSessions(overlayProject.id);
                        }}
                        onOpenMemory={(pid) => {
                          setSelectedProjectId(pid);
                          setShowMemory(true);
                        }}
                        onOpenWorkerSync={
                          settings.experimentalProjectWorkerSync
                            ? (proj) => setWorkerSyncProject(proj)
                            : undefined
                        }
                        onOpenSourceControlSettings={() =>
                          openSettings("source_control")
                        }
                        onManageAgents={() => openSettings("agents")}
                        onStartTeamwork={(pid, initialPrompt) =>
                          void handleStartProjectTeamwork(pid, initialPrompt)
                        }
                        onSendToPlanner={handleSendToPlanner}
                        isCreatingSession={isCreatingSession}
                      />
                    );
                  })()}
                </div>
              </div>
            </div>
          )}
        </main>
        {isSimpleMode && (() => {
          const simpleCaptainIds = new Set(
            [...allSessions, ...openSessions]
              .filter((s) => s.session_kind === "captain")
              .map((s) => s.id),
          );
          const unreadEntries = Object.entries(unreadCaptainSessions).filter(
            ([id]) => simpleCaptainIds.has(id),
          );
          const unreadKind: CaptainUnreadKind | null = unreadEntries.some(
            ([, kind]) => kind === "milestone",
          )
            ? "milestone"
            : unreadEntries.length > 0
              ? "update"
              : null;
          const activeSimpleView: SimpleModeNavView = simpleShowInbox
            ? "inbox"
            : showWorkflows
              ? "workflows"
              : focusedPrTabId
                ? "prs"
                : focusedIssueTabId
                  ? "issues"
                  : showMissionControl || isMissionControlActive
                    ? "mission_control"
                    : "chat";
          return (
            <SimpleModeBottomNav
              activeView={activeSimpleView}
              showingInbox={simpleShowInbox}
              inboxBadgeCount={inboxBadgeCount}
              prBadgeCount={prReviewBadgeCount}
              unreadCaptainKind={unreadKind}
              showMissionControl={settings.showSidebarMissionControl}
              showWorkflows={settings.showSidebarWorkflows}
              showInbox={settings.showSidebarInbox}
              showPullRequests={settings.showSidebarPullRequests}
              showIssues={settings.showSidebarIssues}
              onSelectView={(view) => {
                setSimpleOverlayStack([]);
                if (view === "inbox") {
                  setShowWorkflows(false);
                  setSimpleShowInbox(true);
                  return;
                }
                setSimpleShowInbox(false);
                if (view === "workflows") {
                  openWorkflowLibrary();
                  return;
                }
                setShowWorkflows(false);
                if (view === "mission_control") {
                  openMissionControl();
                  return;
                }
                if (view === "prs") {
                  openPullRequestInboxTab();
                  return;
                }
                if (view === "issues") {
                  openIssuesInboxTab();
                  return;
                }
                setShowMissionControl(false);
                setShowInbox(false);
                setFocusedProjectTabId(null);
                setFocusedPrTabId(null);
                setFocusedIssueTabId(null);
                const currentFocused = openSessions.find(
                  (s) => s.id === focusedSessionId,
                );
                if (currentFocused?.session_kind === "captain") {
                  return;
                }
                const existingCaptain =
                  allSessions.find(
                    (s) => s.session_kind === "captain" && !s.project_id,
                  ) ??
                  allSessions.find((s) => s.session_kind === "captain") ??
                  null;
                if (existingCaptain) {
                  openSession(existingCaptain, "focus");
                } else {
                  void handleCreateCaptainSession(null);
                }
              }}
            />
          );
        })()}
        {!isSimpleMode && (() => {
          const totalOpenTabCount =
            (openMissionControlTab ? 1 : 0) +
            (openInboxTab ? 1 : 0) +
            openSessions.length +
            openProjectTabs.length +
            openPrTabs.length +
            openIssueTabs.length;

          const activeDestination: AdvancedBottomDestination =
            openMissionControlTab && isMissionControlActive
              ? "mission_control"
              : openInboxTab && showInbox
                ? "inbox"
                : !showWorkflows &&
                    focusedSessionId &&
                    !focusedProjectTabId &&
                    !focusedPrTabId &&
                    !focusedIssueTabId
                  ? "chat"
                  : "other";

          const tabActivityTone: TabActivityTone | null = openSessions.some(
            (s) => sessionActivity[s.id]?.hasPendingPermission,
          )
            ? "permission"
            : openSessions.some((s) => {
                  const act = sessionActivity[s.id];
                  return (
                    !act?.hasPendingPermission &&
                    !act?.isLoading &&
                    act?.completionState === "error"
                  );
                })
              ? "error"
              : openSessions.some((s) => sessionActivity[s.id]?.isLoading)
                ? "running"
                : openSessions.some((s) => {
                      const act = sessionActivity[s.id];
                      return (
                        !act?.hasPendingPermission &&
                        !act?.isLoading &&
                        act?.completionState === "finished"
                      );
                    })
                  ? "finished"
                  : null;

          return (
            <>
              <AdvancedModeBottomNav
                sidebarOpen={sidebarOpen}
                onToggleSidebar={() => {
                  setMobileTabSwitcherOpen(false);
                  setMobileMoreSheetOpen(false);
                  setSidebarOpen((v) => !v);
                }}
                tabSwitcherOpen={mobileTabSwitcherOpen}
                onToggleTabSwitcher={() => {
                  setSidebarOpen(false);
                  setMobileMoreSheetOpen(false);
                  setMobileTabSwitcherOpen((v) => !v);
                }}
                moreSheetOpen={mobileMoreSheetOpen}
                onToggleMoreSheet={() => {
                  setSidebarOpen(false);
                  setMobileTabSwitcherOpen(false);
                  setMobileMoreSheetOpen((v) => !v);
                }}
                activeDestination={activeDestination}
                totalOpenTabCount={totalOpenTabCount}
                tabActivityTone={tabActivityTone}
                missionControlBadgeCount={missionControlAttentionCount}
                inboxBadgeCount={inboxBadgeCount}
                prBadgeCount={prReviewBadgeCount}
                onOpenMissionControl={() => {
                  setSidebarOpen(false);
                  setMobileTabSwitcherOpen(false);
                  setMobileMoreSheetOpen(false);
                  openMissionControl();
                }}
                onOpenInbox={() => {
                  setSidebarOpen(false);
                  setMobileTabSwitcherOpen(false);
                  setMobileMoreSheetOpen(false);
                  openInbox();
                }}
              />
              <MobileTabSwitcherSheet
                open={mobileTabSwitcherOpen}
                onClose={() => setMobileTabSwitcherOpen(false)}
                openMissionControlTab={openMissionControlTab}
                focusedMissionControlTab={
                  openMissionControlTab && isMissionControlActive
                }
                missionControlBadgeCount={missionControlAttentionCount}
                onSelectMissionControlTab={openMissionControl}
                onCloseMissionControlTab={
                  openInboxTab ||
                  openSessions.length > 0 ||
                  openProjectTabs.length > 0 ||
                  openPrTabs.length > 0 ||
                  openIssueTabs.length > 0
                    ? closeMissionControlTab
                    : undefined
                }
                openInboxTab={openInboxTab}
                focusedInboxTab={openInboxTab && showInbox}
                inboxBadgeCount={inboxBadgeCount}
                onSelectInboxTab={openInbox}
                onCloseInboxTab={closeInboxTab}
                openSessions={openSessions}
                focusedSessionId={focusedSessionId}
                openProjectTabs={openProjectTabs}
                focusedProjectTabId={focusedProjectTabId}
                openPrTabs={openPrTabs}
                focusedPrTabId={focusedPrTabId}
                openIssueTabs={openIssueTabs}
                focusedIssueTabId={focusedIssueTabId}
                projects={projects}
                sessionActivity={sessionActivity}
                onSelectSession={(s) => {
                  clearSessionCompletion(s.id);
                  startTransition(() => {
                    setSelectedProjectId(s.project_id);
                    setFocusedPrTabId(null);
                    setFocusedIssueTabId(null);
                    setFocusedProjectTabId(null);
                    setShowMissionControl(false);
                    setShowInbox(false);
                    setShowWorkflows(false);
                    setFocusedSessionId(s.id);
                    requestComposerFocus(s.id);
                  });
                }}
                onCloseSession={closeSession}
                onSelectProjectTab={(project) => {
                  setSelectedProjectId(project.id);
                  setFocusedProjectTabId(project.id);
                  setFocusedPrTabId(null);
                  setFocusedIssueTabId(null);
                  setShowMissionControl(false);
                  setShowInbox(false);
                  setShowWorkflows(false);
                  void refreshProjectSessions(project.id);
                }}
                onCloseProjectTab={closeProjectTab}
                onSelectPrTab={(tab) => {
                  setFocusedPrTabId(tab.id);
                  setFocusedIssueTabId(null);
                  setFocusedProjectTabId(null);
                  setShowMissionControl(false);
                  setShowInbox(false);
                  setShowWorkflows(false);
                }}
                onClosePrTab={closePrTab}
                onSelectIssueTab={(tab) => {
                  setFocusedIssueTabId(tab.id);
                  setFocusedPrTabId(null);
                  setFocusedProjectTabId(null);
                  setShowMissionControl(false);
                  setShowInbox(false);
                  setShowWorkflows(false);
                }}
                onCloseIssueTab={closeIssueTab}
                onCloseTabs={closeTabs}
                onNewChat={() => void handleCreateStandaloneSession()}
                onNewCaptain={() => void handleCreateCaptainSession(null)}
                isCreatingSession={isCreatingSession}
              />
              <MobileAdvancedMoreSheet
                open={mobileMoreSheetOpen}
                onClose={() => setMobileMoreSheetOpen(false)}
                onNewChat={() => void handleCreateStandaloneSession()}
                onNewCaptain={() => void handleCreateCaptainSession(null)}
                onOpenWorkflows={() => openWorkflowLibrary()}
                onOpenPullRequests={() => openPullRequestInboxTab()}
                onOpenIssues={() => openIssuesInboxTab()}
                onOpenCommandPalette={() => setShowPalette(true)}
                onOpenSettings={() => openSettings("chat")}
                onOpenMemory={() => setShowMemory(true)}
                onOpenMcpServers={() => setShowMcpServers(true)}
                onOpenImportSessions={() => setShowImportSessions(true)}
                darkMode={darkMode}
                onToggleDarkMode={() => setDarkMode(!darkMode)}
                prBadgeCount={prReviewBadgeCount}
                showWorkflows={settings.showSidebarWorkflows}
                showPullRequests={settings.showSidebarPullRequests}
                showIssues={settings.showSidebarIssues}
                isCreatingSession={isCreatingSession}
              />
            </>
          );
        })()}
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

      {settings.experimentalProjectWorkerSync && workerSyncProject && (
        <ProjectWorkerSyncModal
          project={workerSyncProject}
          onClose={() => setWorkerSyncProject(null)}
          onSynced={(res) => {
            void loadProjects();
            void refreshProjectSessions(res.projectId);
          }}
        />
      )}

      {settings.experimentalProjectWorkerSync && showPullRemoteProject && (
        <PullRemoteProjectModal
          onClose={() => setShowPullRemoteProject(false)}
          onPulled={(res) => {
            void loadProjects();
            void refreshProjectSessions(res.projectId);
            openProjectTab(res.projectId);
          }}
        />
      )}

      {showImportSessions && (
        <PanelErrorBoundary label="Import sessions" overlay>
        <ImportSessionsModal
          projects={projects}
          onClose={() => setShowImportSessions(false)}
          onImported={async (result) => {
            const touchedProjects = new Set<string>();
            let touchedStandalone = false;
            for (const item of result.imported) {
              if (item.projectId) {
                touchedProjects.add(item.projectId);
              } else {
                touchedStandalone = true;
              }
            }
            for (const pid of touchedProjects) {
              await refreshProjectSessions(pid).catch(() => {});
            }
            let latestStandalone: Session[] = [];
            if (touchedStandalone) {
              latestStandalone = await listStandaloneSessions().catch(() => []);
              setStandaloneSessions(latestStandalone);
            }
            const first = result.imported[0];
            if (first) {
              let match: Session | undefined;
              if (first.projectId) {
                const list = await listSessionsForProject(first.projectId).catch(() => []);
                match = list.find((s) => s.id === first.sessionId);
              } else {
                match = latestStandalone.find((s) => s.id === first.sessionId);
              }
              if (match) {
                openSession(match, "focus");
              }
            }
          }}
        />
        </PanelErrorBoundary>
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
          onUpdateSettings={(patch) =>
            commitSettings((prev) => ({ ...prev, ...patch }))
          }
          onChangeUiMode={handleChangeUiMode}
          onResetSettings={() => commitSettings({ ...DEFAULT_SETTINGS })}
          onUpdateAppearance={updateAppearance}
          onResetAppearance={() => commitAppearance(resetAppearance())}
          onSaveCustomTheme={handleSaveCustomTheme}
          onDeleteCustomTheme={handleDeleteCustomTheme}
          onOpenMemoryExplorer={() => {
            setShowSettings(false);
            setShowMemory(true);
          }}
          onOpenSession={(sessionId) => {
            setShowSettings(false);
            void getSession(sessionId)
              .then((s) => openSession(s, "focus"))
              .catch(() => {});
          }}
          onOpenOnboardingWizard={() => {
            setShowSettings(false);
            setManualOnboardingOpen(true);
          }}
          onOpenImportSessions={() => {
            setShowSettings(false);
            setShowImportSessions(true);
          }}
          availableUpdate={availableUpdate}
          isInstallingUpdate={isInstallingUpdate}
          updateProgress={updateProgress}
          updateStage={updateStage}
          updateError={updateError}
          onInstallUpdate={handleInstallUpdate}
          onUpdateFound={setAvailableUpdate}
          onClose={() => setShowSettings(false)}
        />
      )}

      {showOnboardingWizard && (
        <FirstRunWizardModal
          initialUiMode={settings.onboardingCompleted ? settings.uiMode : "simple"}
          existingAgents={agentConnections}
          onAgentsChanged={() => {
            listAgentConnections()
              .then(setAgentConnections)
              .catch(() => {});
          }}
          onCreateProject={handleCreateProjectFromWizard}
          onOpenImportSessions={() => {
            setShowImportSessions(true);
          }}
          onComplete={handleOnboardingComplete}
          onSkip={handleOnboardingSkip}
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
            setBootstrapStatus("loading");
            setSelectedProjectId(null);
            setOpenSessions([]);
            setOpenProjectTabIds([]);
            setFocusedProjectTabId(null);
            setOpenPrTabs([]);
            setFocusedPrTabId(null);
            setOpenIssueTabs([]);
            setFocusedIssueTabId(null);
            setOpenMissionControlTab(true);
            setShowMissionControl(false);
            setOpenInboxTab(false);
            setShowInbox(false);
            setShowWorkflows(false);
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
          activeSession={
            openSessions.find(
              (s) => s.id === focusedSessionId && !s.parent_session_id,
            ) ?? null
          }
          onSelectProject={(id) => {
            openProjectTab(id);
          }}
          onSelectSession={(sess) =>
            isSimpleMode
              ? pushSimpleOverlaySession(sess)
              : openSession(sess, "focus")
          }
          onSelectSearchHit={(hit) => void handleSelectSearchHit(hit)}
          onMoveSessionToProject={handleMoveSessionToProject}
          onNewProject={() => {
            setPendingNewProjectForSessionId(null);
            setShowCreateProject(true);
          }}
          onNewQuickChat={handleCreateStandaloneSession}
          onOpenAgents={() => openSettings("agents")}
          onOpenBackends={() => setShowBackends(true)}
          onOpenImportSessions={() => setShowImportSessions(true)}
          onOpenMemory={() => setShowMemory(true)}
          onOpenMissionControl={openMissionControl}
          onOpenWorkflowLibrary={() => openWorkflowLibrary()}
          onNewWorkflow={() => openNewWorkflowEditor(workflowsLibraryProjectId)}
          onOpenInbox={openInbox}
          onOpenPullRequests={openPullRequestInboxTab}
          onOpenIssues={() => openIssuesInboxTab()}
          onTogglePinProject={handleTogglePinProject}
          onSetProjectLifecycle={handleSetProjectLifecycle}
          onSetProjectGroup={handleSetProjectGroup}
          onOpenMcpServers={() => setShowMcpServers(true)}
          onOpenSettings={() => openSettings("chat")}
          uiMode={settings.uiMode}
          onChangeUiMode={handleChangeUiMode}
          appearance={appearance}
          customThemes={customThemes}
          systemPrefersDark={systemPrefersDarkState}
          onUpdateAppearance={updateAppearance}
          onOpenAppearanceSettings={() => openSettings("appearance")}
          onJumpToNextAttentionTab={handleJumpToNextAttentionTab}
          attentionTabCount={attentionTabCount}
          attentionShortcutLabel={ATTENTION_JUMP_SHORTCUT_LABEL}
          onClose={() => {
            setShowPalette(false);
            if (focusedSessionIdRef.current) {
              requestComposerFocus(focusedSessionIdRef.current);
            }
          }}
        />
      )}

      {showShortcutsModal && (
        <KeyboardShortcutsModal
          shortcuts={settings.workspaceShortcuts}
          isDesktopApp={isTauriEnv()}
          onEditInSettings={() => {
            setShowShortcutsModal(false);
            openSettings("shortcuts");
          }}
          onClose={() => setShowShortcutsModal(false)}
        />
      )}
      <FileDownloadsTray />
      <DeleteRunningSessionModal
        context={pendingDeleteSession}
        isDeleting={isDeletingPendingSession}
        onCancel={() => setPendingDeleteSession(null)}
        onConfirm={() => void handleConfirmDeleteRunningSession()}
      />
      <NeedsAttentionDrawer
        open={needsAttentionDrawerOpen}
        onClose={() => setNeedsAttentionDrawerOpen(false)}
        allItems={globalPendingActions.allItems}
        sessionItems={globalPendingActions.sessionItems}
        activeSessionId={activeFocusedSessionForDrawer?.id ?? null}
        activeSessionTitle={activeFocusedSessionForDrawer?.title ?? null}
        activeSessionIsCaptain={
          activeFocusedSessionForDrawer?.session_kind === "captain"
        }
        onOpenSession={(sid, pid, opts) => {
          if (
            isSimpleMode &&
            sid !== activeFocusedSessionForDrawer?.id
          ) {
            const targetSess = allSessions.find((s) => s.id === sid);
            if (targetSess && targetSess.session_kind !== "captain") {
              void handleOpenSessionInSimpleOverlay(sid, pid, opts);
              return;
            }
          }
          void handleOpenSessionById(sid, pid, opts);
        }}
        onOpenFullInbox={() => {
          setShowWorkflows(false);
          if (isSimpleMode) {
            setSimpleOverlayStack([]);
            setSimpleShowInbox(true);
          } else {
            openInbox();
          }
        }}
        onOpenTaskReview={(_taskId, projectId) => {
          openMissionControlTaskQueue(projectId ?? undefined);
        }}
        onResolved={refreshInboxSummary}
        onCaptainCardAction={
          activeFocusedSessionForDrawer?.session_kind === "captain"
            ? (args) => {
                if (args.sessionId === activeFocusedSessionForDrawer.id) {
                  window.dispatchEvent(
                    new CustomEvent("helix-captain-drawer-card-action", {
                      detail: args,
                    }),
                  );
                }
              }
            : undefined
        }
      />
      <WorkflowEditorModal
        open={workflowEditorState.open}
        onClose={() =>
          setWorkflowEditorState((prev) => ({ ...prev, open: false }))
        }
        initialRecord={workflowEditorState.initialRecord}
        initialYaml={workflowEditorState.initialYaml}
        initialSlug={workflowEditorState.initialSlug}
        initialTitle={workflowEditorState.initialTitle}
        projectId={workflowEditorState.projectId}
        projectName={
          (workflowEditorState.projectId
            ? projects.find((p) => p.id === workflowEditorState.projectId)?.name
            : null) ?? null
        }
        hasGitProject={Boolean(
          workflowEditorState.projectId &&
            projects
              .find((p) => p.id === workflowEditorState.projectId)
              ?.working_dir?.trim(),
        )}
        projects={projects.filter(
          (p) => p.lifecycle_status !== "archived",
        )}
        onProjectChange={(nextProjectId) => {
          setWorkflowEditorState((prev) =>
            prev.open ? { ...prev, projectId: nextProjectId } : prev,
          );
          refreshTeamPresetsForEditor(nextProjectId);
        }}
        teamPresets={teamPresets}
        workerNodes={workerNodes}
        agentConnections={agentConnections}
        defaultAgentConnectionId={
          (workflowEditorState.projectId
            ? projects.find((p) => p.id === workflowEditorState.projectId)
                ?.default_agent_connection_id
            : null) ??
          agentConnections.find((a) => a.is_default)?.id ??
          agentConnections[0]?.id ??
          null
        }
        initialAiBuilderOpen={workflowEditorState.initialAiBuilderOpen}
        onSaved={() => {
          setWorkflowsRefreshKey((k) => k + 1);
        }}
        onDeleted={() => {
          setWorkflowsRefreshKey((k) => k + 1);
        }}
      />
      <AppContextMenu />
    </div>
    </BrowserHistoryProvider>
  );
}

export default App;
