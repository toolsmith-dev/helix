import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  getLocaleNativeName,
  resolveSystemLocale,
  setLanguagePreference,
  useLanguagePreference,
  type LanguagePreference,
} from "../i18n";
import {
  AlertTriangle,
  Bot,
  Brain,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Compass,
  Cpu,
  Download,
  FolderGit2,
  GitBranch,
  Globe,
  HardDrive,
  Info,
  KeyRound,
  Keyboard,
  MessageSquare,
  Mic,
  Palette,
  PanelLeft,
  RotateCcw,
  Search,
  Send,
  Server,
  Settings,
  Sparkles,
  Volume2,
  X,
  Zap,
} from "lucide-react";
import {
  getActiveRemoteBackend,
  isLocalBackend,
  isTauriEnv,
} from "../backend";
import { getAutostartLabel } from "../utils/platform";
import {
  clearPerfEvents,
  formatPerfLog,
  getPerfEvents,
} from "../utils/perfMonitor";
import RemotePathPickerModal from "./RemotePathPickerModal";
import SearchableConfigSelect from "./SearchableConfigSelect";
import {
  checkForAppUpdate,
  FALLBACK_APP_VERSION,
  getAppVersion,
  type UpdateInfo,
  type UpdateInstallStage,
} from "../updater";
import {
  detectBrowserExecutable,
  getAppControlConfig,
  getAutostartEnabled,
  getBrowserConfig,
  getMemoryConfig,
  getQuickChatPermissionPolicy,
  getServerUpdateConfig,
  getTerminalConfig,
  listAgentConnections,
  listAvailableShells,
  listHindsightBanks,
  listSecrets,
  ensureHindsightBank,
  pickExecutableFile,
  probeAgentConfigOptions,
  setAutostartEnabled,
  testMemoryConnection,
  updateAppControlConfig,
  updateBrowserConfig,
  updateMemoryConfig,
  updateQuickChatPermissionPolicy,
  updateServerUpdateConfig,
  updateTerminalConfig,
  type ServerUpdateConfig,
} from "../api";
import {
  areWorkspaceShortcutsEqual,
  DEFAULT_SETTINGS,
  DEFAULT_WORKSPACE_SHORTCUTS,
  formatKeyboardEventAsShortcut,
  MAX_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS,
  MAX_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
  MAX_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
  MAX_CONCURRENT_LOCAL_WORKSTREAMS,
  MAX_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS,
  MIN_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS,
  MIN_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
  MIN_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
  MIN_CONCURRENT_LOCAL_WORKSTREAMS,
  MIN_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS,
  type AppSettings,
  type ContextTransferDefault,
  type SoundAlertPreset,
  type UiMode,
  type WorkspaceShortcutId,
} from "../settings";
import { playSoundAlert } from "../utils/soundAlerts";
import {
  getDesktopNotificationPermission,
  isDesktopNotificationSupported,
  requestDesktopNotificationPermission,
  type DesktopNotificationPermission,
} from "../utils/desktopNotifications";
import {
  DEFAULT_APPEARANCE,
  type AppearanceSettings,
  type CustomTheme,
  type CustomThemeId,
} from "../themes";
import type {
  AgentConnection,
  BrowserConfig,
  DetectedShell,
  HindsightBank,
  HindsightTimeouts,
  MemoryConfig,
  MemoryHealth,
  PermissionPolicy,
  SecretSummary,
  SessionConfigOption,
  TerminalConfig,
} from "../types";
import { cn } from "../lib/utils";
import {
  findShortcutConflicts,
  formatShortcutForDisplay,
  isComposingEvent,
} from "../utils/keyboard";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import AgentConnectionPanel from "./AgentConnectionPanel";
import AgentSkillsPanel from "./AgentSkillsPanel";
import SecretsPanel from "./SecretsPanel";
import SecretFieldInput from "./SecretFieldInput";
import AppearanceSettingsPanel from "./AppearanceSettingsPanel";
import ChatMacrosSettingsPanel from "./ChatMacrosSettingsPanel";
import VoiceSettingsPanel from "./VoiceSettingsPanel";
import ModelFallbackSettingsSection from "./ModelFallbackSettingsSection";
import SourceControlSettingsPanel from "./sourceControl/SourceControlSettingsPanel";
import PanelErrorBoundary from "./PanelErrorBoundary";
import StorageSettingsPanel from "./StorageSettingsPanel";
import WorkerNodesPanel from "./WorkerNodesPanel";
import AutomationsPanel, { type AutomationsLoadState } from "./AutomationsPanel";
import ConnectorsSettingsPanel from "./ConnectorsSettingsPanel";
import WorktreeSettingsPanel from "./WorktreeSettingsPanel";
import WorktreeStorageSection from "./WorktreeStorageSection";
import {
  getMatchingSettingsTabs,
  groupSettingsSearchMatches,
  searchSettings,
  SETTINGS_GROUPS,
  type SettingsSearchItem,
} from "./settingsSearchIndex";

const DEFAULT_HINDSIGHT_TIMEOUTS: HindsightTimeouts = {
  requestSecs: 15,
  recallSecs: 60,
  retainSecs: 60,
  reflectSecs: 120,
};

function normalizeMemoryConfigState(cfg?: Partial<MemoryConfig> | null): MemoryConfig {
  return {
    provider: cfg?.provider ?? "local",
    retrievalMode: cfg?.retrievalMode ?? "mcp",
    autoRetain: cfg?.autoRetain ?? false,
    autoRetainEveryNTurns: cfg?.autoRetainEveryNTurns ?? 10,
    maxRecallItems: cfg?.maxRecallItems ?? 5,
    hindsightBaseUrl: cfg?.hindsightBaseUrl ?? "http://localhost:8888",
    hindsightApiKey: cfg?.hindsightApiKey ?? "",
    hindsightDefaultBank: cfg?.hindsightDefaultBank ?? "helix-global",
    hindsightScoping: cfg?.hindsightScoping ?? "tagged",
    hindsightRecallBudget: cfg?.hindsightRecallBudget ?? "low",
    hindsightRecallMaxTokens: cfg?.hindsightRecallMaxTokens ?? 1024,
    hindsightTimeouts: {
      ...DEFAULT_HINDSIGHT_TIMEOUTS,
      ...(cfg?.hindsightTimeouts ?? {}),
    },
  };
}

export type SettingsTab =
  | "chat"
  | "captain"
  | "macros"
  | "automations"
  | "skills"
  | "voice"
  | "agents"
  | "connectors"
  | "worker_nodes"
  | "secrets"
  | "source_control"
  | "worktrees"
  | "memory"
  | "browser"
  | "storage"
  | "appearance"
  | "navigation"
  | "shortcuts"
  | "about";

interface SettingsModalProps {
  settings: AppSettings;
  appearance: AppearanceSettings;
  customThemes?: CustomTheme[];
  systemPrefersDark: boolean;
  initialTab?: SettingsTab;
  onAgentsChanged?: () => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onChangeUiMode?: (mode: UiMode) => void;
  onResetSettings: () => void;
  onUpdateAppearance: (patch: Partial<AppearanceSettings>) => void;
  onResetAppearance: () => void;
  onSaveCustomTheme?: (theme: CustomTheme) => void;
  onDeleteCustomTheme?: (id: CustomThemeId) => void;
  onOpenMemoryExplorer?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenOnboardingWizard?: () => void;
  onOpenImportSessions?: () => void;
  availableUpdate?: UpdateInfo | null;
  isInstallingUpdate?: boolean;
  updateProgress?: number | null;
  updateStage?: UpdateInstallStage | null;
  updateError?: string | null;
  onInstallUpdate?: () => void;
  onUpdateFound?: (info: UpdateInfo) => void;
  onClose: () => void;
}

interface ToggleRowProps {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}

function ToggleRow({
  id,
  label,
  description,
  checked,
  disabled = false,
  onChange,
}: ToggleRowProps) {
  return (
    <div
      data-setting-id={id}
      className={cn(
        "flex items-center justify-between gap-4 py-3",
        disabled && "opacity-50",
      )}
    >
      <div className="min-w-0 space-y-0.5">
        <label htmlFor={id} className="block text-sm font-medium text-foreground cursor-pointer">
          {label}
        </label>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:cursor-not-allowed",
          checked
            ? "bg-primary border-primary"
            : "bg-muted border-border",
        )}
      >
        <span
          className={cn(
            "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
            checked ? "translate-x-4" : "translate-x-0.5",
          )}
        />
      </button>
    </div>
  );
}

const SHORTCUTS = [
  { keys: "Ctrl+K", labelKey: "modals:shortcuts.items.commandPalette" as const },
  { keys: "Ctrl+,", labelKey: "modals:shortcuts.items.openSettings" as const },
  { keys: "Ctrl+Shift+A", labelKey: "modals:shortcuts.items.jumpAttention" as const },
  { keys: "Ctrl+N", labelKey: "modals:shortcuts.items.newQuickChat" as const },
  { keys: "Ctrl+Shift+N", labelKey: "modals:shortcuts.items.newTeamwork" as const },
  { keys: "Enter", labelKey: "modals:shortcuts.items.sendMessage" as const },
  { keys: "Shift+Enter", labelKey: "modals:shortcuts.items.insertNewline" as const },
  { keys: "/", labelKey: "modals:shortcuts.items.slashCommands" as const },
  { keys: "@", labelKey: "modals:shortcuts.items.mentionFiles" as const },
  {
    keys: "Ctrl+Shift+D",
    labelKey: "modals:shortcuts.items.voiceDictation" as const,
    desktopOnly: true,
  },
] as const;

const CONFIGURABLE_SHORTCUT_GROUPS = [
  {
    id: "workspacePanels" as const,
    titleKey: "settings:shortcuts.groups.workspacePanels" as const,
    items: [
      "missionControl",
      "inbox",
      "pullRequests",
      "issues",
      "toggleSidebar",
      "toggleTerminal",
      "toggleDiffReview",
      "previousTab",
      "nextTab",
      "openShortcutsModal",
    ] as WorkspaceShortcutId[],
  },
  {
    id: "composer" as const,
    titleKey: "settings:shortcuts.groups.composer" as const,
    items: [
      "cycleMode",
      "decreaseEffort",
      "increaseEffort",
      "openModelPicker",
      "stopTurn",
    ] as WorkspaceShortcutId[],
  },
] as const;

export default function SettingsModal({
  settings,
  appearance,
  customThemes = [],
  systemPrefersDark,
  initialTab = "chat",
  onAgentsChanged,
  onUpdateSettings,
  onChangeUiMode,
  onResetSettings,
  onUpdateAppearance,
  onResetAppearance,
  onSaveCustomTheme,
  onDeleteCustomTheme,
  onOpenMemoryExplorer,
  onOpenSession,
  onOpenOnboardingWizard,
  onOpenImportSessions,
  availableUpdate = null,
  isInstallingUpdate = false,
  updateProgress = null,
  updateStage = null,
  updateError = null,
  onInstallUpdate,
  onUpdateFound,
  onClose,
}: SettingsModalProps) {
  const { t } = useTranslation(["settings", "common", "modals"]);
  const languagePreference = useLanguagePreference();
  const detectedSystemLocale = resolveSystemLocale();
  const isDesktopApp = isTauriEnv();
  const resolveTab = (tab: SettingsTab): SettingsTab =>
    !isDesktopApp && tab === "voice" ? "chat" : tab;
  const [activeTab, setActiveTab] = useState<SettingsTab>(() =>
    resolveTab(initialTab),
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedAnchorId, setHighlightedAnchorId] = useState<string | null>(
    null,
  );
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const [perfLogVersion, setPerfLogVersion] = useState(0);
  const [perfCopied, setPerfCopied] = useState(false);
  const [showRemoteBrowserExePicker, setShowRemoteBrowserExePicker] =
    useState(false);
  const [showCaptainPromptModal, setShowCaptainPromptModal] = useState(false);
  const [captainPromptDraft, setCaptainPromptDraft] = useState(
    settings.captainCustomInstructions,
  );
  const [captainChildAgents, setCaptainChildAgents] = useState<
    AgentConnection[]
  >([]);
  const [captainChildConfigOptions, setCaptainChildConfigOptions] = useState<
    SessionConfigOption[]
  >([]);
  const [isProbingCaptainChildAgent, setIsProbingCaptainChildAgent] =
    useState(false);

  useEffect(() => {
    if (activeTab !== "captain") return;
    let active = true;
    listAgentConnections()
      .then((list) => {
        if (active) setCaptainChildAgents(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (active) setCaptainChildAgents([]);
      });
    return () => {
      active = false;
    };
  }, [activeTab]);

  const effectiveCaptainChildProbeAgentId = useMemo(() => {
    if (settings.captainDefaultChildAgentId) {
      const exists = captainChildAgents.some(
        (a) => a.id === settings.captainDefaultChildAgentId,
      );
      return exists ? settings.captainDefaultChildAgentId : "";
    }
    const def = captainChildAgents.find((a) => a.is_default);
    return def ? def.id : (captainChildAgents[0]?.id ?? "");
  }, [settings.captainDefaultChildAgentId, captainChildAgents]);

  useEffect(() => {
    if (activeTab !== "captain" || !effectiveCaptainChildProbeAgentId) {
      setCaptainChildConfigOptions([]);
      setIsProbingCaptainChildAgent(false);
      return;
    }
    let active = true;
    setIsProbingCaptainChildAgent(true);
    probeAgentConfigOptions(effectiveCaptainChildProbeAgentId)
      .then((opts) => {
        if (active) {
          setCaptainChildConfigOptions(Array.isArray(opts) ? opts : []);
        }
      })
      .catch(() => {
        if (active) setCaptainChildConfigOptions([]);
      })
      .finally(() => {
        if (active) setIsProbingCaptainChildAgent(false);
      });
    return () => {
      active = false;
    };
  }, [activeTab, effectiveCaptainChildProbeAgentId]);
  useEffect(() => {
    setActiveTab(resolveTab(initialTab));
  }, [initialTab, isDesktopApp]);
  const [memConfig, setMemConfig] = useState<MemoryConfig>(() =>
    normalizeMemoryConfigState(),
  );
  const memConfigRef = useRef<MemoryConfig>(memConfig);
  memConfigRef.current = memConfig;
  const memSaveTimerRef = useRef<number | null>(null);
  const memSaveSeqRef = useRef(0);
  const [memSaveError, setMemSaveError] = useState<string | null>(null);
  const [memHealth, setMemHealth] = useState<MemoryHealth | null>(null);
  const [isTestingMem, setIsTestingMem] = useState(false);
  const [memorySecrets, setMemorySecrets] = useState<SecretSummary[]>([]);
  const [showAdvancedTimeouts, setShowAdvancedTimeouts] = useState(false);
  const [hindsightBanks, setHindsightBanks] = useState<HindsightBank[]>([]);
  const [isLoadingBanks, setIsLoadingBanks] = useState(false);
  const [isCreatingBank, setIsCreatingBank] = useState(false);
  const [banksLoaded, setBanksLoaded] = useState(false);
  const [browserConfig, setBrowserConfig] = useState<BrowserConfig>({
    enabled: true,
    headless: true,
    executablePath: "",
    allowedDomains: [],
  });
  const [detectedBrowser, setDetectedBrowser] = useState<string | null>(null);
  const [quickChatPermissionPolicy, setQuickChatPermissionPolicy] =
    useState<PermissionPolicy>("ask");
  const [terminalConfig, setTerminalConfig] = useState<TerminalConfig>({
    preferredShell: "auto",
  });
  const [availableShells, setAvailableShells] = useState<DetectedShell[]>([]);
  const [appControlEnabled, setAppControlEnabled] = useState(false);
  const [appControlWorkspaceEnabled, setAppControlWorkspaceEnabled] =
    useState(false);
  const [notificationPermission, setNotificationPermission] =
    useState<DesktopNotificationPermission>(() =>
      getDesktopNotificationPermission(),
    );
  const [autostartEnabled, setAutostartEnabledState] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [upToDateMessage, setUpToDateMessage] = useState<string | null>(null);
  const [foundUpdate, setFoundUpdate] = useState<UpdateInfo | null>(null);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [localUpdateProgress, setLocalUpdateProgress] = useState<number | null>(
    null,
  );
  const [localUpdateStage, setLocalUpdateStage] =
    useState<UpdateInstallStage | null>(null);
  const [localUpdateError, setLocalUpdateError] = useState<string | null>(null);
  const [serverUpdateConfig, setServerUpdateConfig] =
    useState<ServerUpdateConfig | null>(null);
  const [savingServerUpdateConfig, setSavingServerUpdateConfig] =
    useState(false);

  const isRemoteServer = !isLocalBackend() && Boolean(getActiveRemoteBackend());
  const updatesSupported = isTauriEnv() || isRemoteServer;
  const [appVersion, setAppVersion] = useState<string>(FALLBACK_APP_VERSION);

  const effectiveUpdate = foundUpdate ?? availableUpdate ?? null;
  const effectiveInstalling = installingUpdate || Boolean(isInstallingUpdate);
  const effectiveProgress = isInstallingUpdate
    ? updateProgress
    : localUpdateProgress;
  const effectiveStage = isInstallingUpdate ? updateStage : localUpdateStage;
  const effectiveUpdateError = updateError ?? localUpdateError;
  const isRemoteDesktopTarget =
    isRemoteServer &&
    (effectiveUpdate?.target === "desktop" ||
      serverUpdateConfig?.target === "desktop");
  const isHeadlessServerTarget = isRemoteServer && !isRemoteDesktopTarget;
  const showServerAutoUpdateToggle =
    isRemoteServer &&
    Boolean(serverUpdateConfig?.selfUpdateSupported) &&
    serverUpdateConfig?.autoUpdateSupported !== false;

  const [automationsLoadState, setAutomationsLoadState] =
    useState<AutomationsLoadState>("idle");

  const scopedFooterNote =
    activeTab === "agents"
      ? "Agent connections are saved automatically"
      : activeTab === "skills"
        ? "Skills are stored as SKILL.md files on disk"
        : activeTab === "worker_nodes"
          ? "Worker nodes are saved automatically"
          : activeTab === "connectors"
            ? "Connector settings are saved automatically"
          : activeTab === "secrets"
            ? "Vault secrets are managed independently"
          : activeTab === "memory" || activeTab === "browser" || activeTab === "storage"
            ? "Changes apply immediately"
            : null;

  // Scoped reset: each preference tab renders its own reset section with
  // inline confirmation, and disables the button once that tab equals defaults.
  const [confirmingResetTab, setConfirmingResetTab] = useState<
    "chat" | "appearance" | null
  >(null);
  const [recordingShortcutId, setRecordingShortcutId] =
    useState<WorkspaceShortcutId | null>(null);
  const appearanceAtDefaults = (
    Object.keys(DEFAULT_APPEARANCE) as Array<keyof AppearanceSettings>
  ).every((key) => appearance[key] === DEFAULT_APPEARANCE[key]);
  const chatSettingsAtDefaults = (
    Object.keys(DEFAULT_SETTINGS) as Array<keyof AppSettings>
  ).every((key) =>
    key === "workspaceShortcuts"
      ? areWorkspaceShortcutsEqual(
          settings.workspaceShortcuts,
          DEFAULT_SETTINGS.workspaceShortcuts,
        )
      : settings[key] === DEFAULT_SETTINGS[key],
  );
  const workspaceShortcutsAtDefaults = areWorkspaceShortcutsEqual(
    settings.workspaceShortcuts,
    DEFAULT_WORKSPACE_SHORTCUTS,
  );
  const sidebarNavigationAtDefaults =
    settings.showSidebarMissionControl ===
      DEFAULT_SETTINGS.showSidebarMissionControl &&
    settings.showSidebarWorkflows === DEFAULT_SETTINGS.showSidebarWorkflows &&
    settings.showSidebarInbox === DEFAULT_SETTINGS.showSidebarInbox &&
    settings.showSidebarPullRequests ===
      DEFAULT_SETTINGS.showSidebarPullRequests &&
    settings.showSidebarIssues === DEFAULT_SETTINGS.showSidebarIssues;

  useEffect(() => {
    setConfirmingResetTab(null);
    setRecordingShortcutId(null);
    const activeBtn = navRef.current?.querySelector<HTMLElement>(
      `[data-settings-tab="${activeTab}"]`,
    );
    if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
      activeBtn.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeTab]);

  useEffect(() => {
    if (!recordingShortcutId) return;
    const handleRecordKeyDown = (e: KeyboardEvent) => {
      if (isComposingEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingShortcutId(null);
        return;
      }
      if (e.key === "Backspace" || e.key === "Delete") {
        onUpdateSettings({
          workspaceShortcuts: {
            ...settings.workspaceShortcuts,
            [recordingShortcutId]: "",
          },
        });
        setRecordingShortcutId(null);
        return;
      }
      const combo = formatKeyboardEventAsShortcut(e);
      if (!combo) return;
      onUpdateSettings({
        workspaceShortcuts: {
          ...settings.workspaceShortcuts,
          [recordingShortcutId]: combo,
        },
      });
      setRecordingShortcutId(null);
    };
    window.addEventListener("keydown", handleRecordKeyDown, true);
    return () =>
      window.removeEventListener("keydown", handleRecordKeyDown, true);
  }, [recordingShortcutId, settings.workspaceShortcuts, onUpdateSettings]);

  const loadMemorySecrets = useCallback(async () => {
    try {
      const list = await listSecrets();
      setMemorySecrets(Array.isArray(list) ? list : []);
    } catch {
      // ignore if secrets endpoint is unavailable in mocked/older environments
    }
  }, []);

  useEffect(() => {
    if (activeTab === "memory") {
      void loadMemorySecrets();
    }
  }, [activeTab, loadMemorySecrets]);

  useEffect(() => {
    return () => {
      if (memSaveTimerRef.current !== null) {
        window.clearTimeout(memSaveTimerRef.current);
        memSaveTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (activeTab !== "memory") {
      return;
    }
    if (memConfig.provider !== "hindsight") {
      setHindsightBanks([]);
      setBanksLoaded(false);
      return;
    }
    const baseUrl = memConfig.hindsightBaseUrl.trim();
    if (!/^https?:\/\/.+/i.test(baseUrl)) {
      setHindsightBanks([]);
      setBanksLoaded(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setIsLoadingBanks(true);
      listHindsightBanks(baseUrl, memConfig.hindsightApiKey)
        .then((banks) => {
          if (!cancelled) {
            setHindsightBanks(banks);
            setBanksLoaded(true);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setHindsightBanks([]);
            setBanksLoaded(false);
          }
        })
        .finally(() => {
          if (!cancelled) setIsLoadingBanks(false);
        });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeTab,
    memConfig.provider,
    memConfig.hindsightBaseUrl,
    memConfig.hindsightApiKey,
  ]);

  useEffect(() => {
    let cancelled = false;
    getAppVersion()
      .then((ver) => {
        if (!cancelled && ver) setAppVersion(ver);
      })
      .catch(() => {});
    if (isRemoteServer) {
      getServerUpdateConfig()
        .then((cfg) => {
          if (!cancelled && cfg) setServerUpdateConfig(cfg);
        })
        .catch(() => {});
    }
    getMemoryConfig()
      .then((cfg) => {
        if (!cancelled && cfg) setMemConfig(normalizeMemoryConfigState(cfg));
      })
      .catch(() => {});
    getBrowserConfig()
      .then((cfg) => {
        if (!cancelled && cfg) setBrowserConfig(cfg);
      })
      .catch(() => {});
    detectBrowserExecutable()
      .then((exe) => {
        if (!cancelled) setDetectedBrowser(exe ? exe.replace(/\\/g, "/") : exe);
      })
      .catch(() => {});
    getQuickChatPermissionPolicy()
      .then((policy) => {
        if (!cancelled && (policy === "ask" || policy === "allow_all")) {
          setQuickChatPermissionPolicy(policy);
        }
      })
      .catch(() => {});
    getTerminalConfig()
      .then((cfg) => {
        if (!cancelled && cfg) setTerminalConfig(cfg);
      })
      .catch(() => {});
    listAvailableShells()
      .then((shells) => {
        if (!cancelled && Array.isArray(shells)) setAvailableShells(shells);
      })
      .catch(() => {});
    getAppControlConfig()
      .then((cfg) => {
        if (!cancelled && cfg) {
          setAppControlEnabled(Boolean(cfg.enabled));
          setAppControlWorkspaceEnabled(Boolean(cfg.workspaceActionsEnabled));
        }
      })
      .catch(() => {});
    if (isLocalBackend()) {
      getAutostartEnabled()
        .then((enabled) => {
          if (!cancelled) setAutostartEnabledState(Boolean(enabled));
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, []);

  const patchBrowser = async (patch: Partial<BrowserConfig>) => {
    const next = { ...browserConfig, ...patch };
    setBrowserConfig(next);
    try {
      await updateBrowserConfig(next);
    } catch {
      // ignore in mocked/test environments
    }
  };

  const patchQuickChatPermissionPolicy = async (policy: PermissionPolicy) => {
    setQuickChatPermissionPolicy(policy);
    try {
      await updateQuickChatPermissionPolicy(policy);
    } catch {
      // ignore in mocked/test environments
    }
  };

  const patchTerminalConfig = async (preferredShell: string) => {
    const next = { ...terminalConfig, preferredShell };
    setTerminalConfig(next);
    try {
      await updateTerminalConfig(next);
    } catch {
      // ignore in mocked/test environments
    }
  };

  const patchAppControlConfig = async (patch: {
    enabled?: boolean;
    workspaceActionsEnabled?: boolean;
  }) => {
    const nextEnabled = patch.enabled ?? appControlEnabled;
    const nextWorkspaceEnabled =
      patch.workspaceActionsEnabled ?? appControlWorkspaceEnabled;
    setAppControlEnabled(nextEnabled);
    setAppControlWorkspaceEnabled(nextWorkspaceEnabled);
    try {
      const saved = await updateAppControlConfig({
        enabled: nextEnabled,
        workspaceActionsEnabled: nextWorkspaceEnabled,
      });
      if (saved) {
        if (typeof saved.enabled === "boolean") {
          setAppControlEnabled(saved.enabled);
        }
        if (typeof saved.workspaceActionsEnabled === "boolean") {
          setAppControlWorkspaceEnabled(saved.workspaceActionsEnabled);
        }
      }
    } catch {
      // ignore in mocked/test environments
    }
  };

  const cancelPendingMemorySave = () => {
    if (memSaveTimerRef.current !== null) {
      window.clearTimeout(memSaveTimerRef.current);
      memSaveTimerRef.current = null;
    }
  };

  const commitMemoryConfig = async (next: MemoryConfig): Promise<boolean> => {
    cancelPendingMemorySave();
    const seq = ++memSaveSeqRef.current;
    try {
      const saved = await updateMemoryConfig(next);
      if (seq === memSaveSeqRef.current) {
        setMemSaveError(null);
        if (saved) {
          setMemConfig(normalizeMemoryConfigState(saved));
        }
      }
      return true;
    } catch (err) {
      if (seq === memSaveSeqRef.current) {
        setMemSaveError(err instanceof Error ? err.message : String(err));
      }
      return false;
    }
  };

  const patchMemory = async (patch: Partial<MemoryConfig>) => {
    const next = normalizeMemoryConfigState({
      ...memConfigRef.current,
      ...patch,
      hindsightTimeouts: {
        ...(memConfigRef.current.hindsightTimeouts ?? DEFAULT_HINDSIGHT_TIMEOUTS),
        ...(patch.hindsightTimeouts ?? {}),
      },
    });
    memConfigRef.current = next;
    setMemConfig(next);
    setMemHealth(null);
    await commitMemoryConfig(next);
  };

  const scheduleMemoryPatch = (patch: Partial<MemoryConfig>) => {
    const next = normalizeMemoryConfigState({
      ...memConfigRef.current,
      ...patch,
      hindsightTimeouts: {
        ...(memConfigRef.current.hindsightTimeouts ?? DEFAULT_HINDSIGHT_TIMEOUTS),
        ...(patch.hindsightTimeouts ?? {}),
      },
    });
    memConfigRef.current = next;
    setMemConfig(next);
    setMemHealth(null);
    cancelPendingMemorySave();
    memSaveTimerRef.current = window.setTimeout(() => {
      memSaveTimerRef.current = null;
      void commitMemoryConfig(memConfigRef.current);
    }, 400);
  };

  const flushMemorySaveOnBlur = () => {
    if (memSaveTimerRef.current !== null) {
      cancelPendingMemorySave();
      void commitMemoryConfig(memConfigRef.current);
    }
  };

  const tabMetaById = useMemo(
    () =>
      ({
        appearance: { id: "appearance", label: t("settings:tabs.appearance"), icon: Palette },
        navigation: { id: "navigation", label: t("settings:tabs.navigation"), icon: PanelLeft },
        chat: { id: "chat", label: t("settings:tabs.chat"), icon: MessageSquare },
        voice: { id: "voice", label: t("settings:tabs.voice"), icon: Mic },
        shortcuts: { id: "shortcuts", label: t("settings:tabs.shortcuts"), icon: Keyboard },
        agents: { id: "agents", label: t("settings:tabs.agents"), icon: Bot },
        captain: { id: "captain", label: t("settings:tabs.captain"), icon: Compass },
        automations: {
          id: "automations",
          label: t("settings:tabs.automations"),
          icon: CalendarClock,
        },
        skills: { id: "skills", label: t("settings:tabs.skills"), icon: Sparkles },
        macros: { id: "macros", label: t("settings:tabs.macros"), icon: Zap },
        source_control: {
          id: "source_control",
          label: t("settings:tabs.source_control"),
          icon: GitBranch,
        },
        worktrees: { id: "worktrees", label: t("settings:tabs.worktrees"), icon: FolderGit2 },
        memory: { id: "memory", label: t("settings:tabs.memory"), icon: Brain },
        browser: { id: "browser", label: t("settings:tabs.browser"), icon: Globe },
        connectors: { id: "connectors", label: t("settings:tabs.connectors"), icon: Send },
        worker_nodes: {
          id: "worker_nodes",
          label: t("settings:tabs.worker_nodes"),
          icon: Server,
        },
        secrets: { id: "secrets", label: t("settings:tabs.secrets"), icon: KeyRound },
        storage: { id: "storage", label: t("settings:tabs.storage"), icon: HardDrive },
        about: { id: "about", label: t("settings:tabs.about"), icon: Info },
      }) satisfies Record<
        SettingsTab,
        { id: SettingsTab; label: string; icon: typeof MessageSquare }
      >,
    [t],
  );

  const groupedTabs = useMemo(
    () =>
      SETTINGS_GROUPS.map((group) => ({
        id: group.id,
        label: t(`settings:groups.${group.id}`),
        tabs: group.tabs
          .filter((tabId) => isDesktopApp || tabId !== "voice")
          .map((tabId) => tabMetaById[tabId]),
      })).filter((group) => group.tabs.length > 0),
    [isDesktopApp, tabMetaById, t],
  );

  const tabIconById = useMemo(
    () =>
      Object.fromEntries(
        Object.values(tabMetaById).map((t) => [t.id, t.icon]),
      ) as Partial<Record<SettingsTab, typeof MessageSquare>>,
    [tabMetaById],
  );

  const trimmedSearchQuery = searchQuery.trim();
  const isSearching = trimmedSearchQuery.length > 0;

  const visibleGroups = useMemo(() => {
    if (!isSearching) return groupedTabs;
    const matchingSet = new Set(
      getMatchingSettingsTabs(trimmedSearchQuery, { isDesktopApp }),
    );
    return groupedTabs
      .map((group) => ({
        ...group,
        tabs: group.tabs.filter((tab) => matchingSet.has(tab.id)),
      }))
      .filter((group) => group.tabs.length > 0);
  }, [groupedTabs, isSearching, trimmedSearchQuery, isDesktopApp]);

  const searchMatches = useMemo(() => {
    if (!isSearching) return [];
    return searchSettings(trimmedSearchQuery, {
      isDesktopApp,
      includeCategories: true,
    });
  }, [isSearching, trimmedSearchQuery, isDesktopApp]);

  const groupedSearchResults = useMemo(
    () => groupSettingsSearchMatches(searchMatches),
    [searchMatches],
  );

  const displayResultCount = useMemo(
    () =>
      groupedSearchResults.reduce((total, group) => {
        const settingMatches = group.matches.filter(
          (m) => m.item.kind === "setting",
        );
        return (
          total +
          (settingMatches.length > 0
            ? settingMatches.length
            : group.matches.length)
        );
      }, 0),
    [groupedSearchResults],
  );

  const clearHighlight = useCallback(() => {
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    setHighlightedAnchorId(null);
  }, []);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const handleModalEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented || recordingShortcutId) return;
      if (showCaptainPromptModal) {
        e.preventDefault();
        setShowCaptainPromptModal(false);
        return;
      }
      if (showRemoteBrowserExePicker) return;
      if (document.querySelectorAll('[role="dialog"]').length > 1) return;

      e.preventDefault();
      if (searchQuery.length > 0) {
        setSearchQuery("");
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", handleModalEscape);
    return () => window.removeEventListener("keydown", handleModalEscape);
  }, [
    recordingShortcutId,
    showCaptainPromptModal,
    showRemoteBrowserExePicker,
    searchQuery,
    onClose,
  ]);

  const handleJumpToSearchItem = useCallback(
    (item: Pick<SettingsSearchItem, "tab" | "anchorId">) => {
      const targetTab = !isDesktopApp && item.tab === "voice" ? "chat" : item.tab;
      setActiveTab(targetTab);
      setSearchQuery("");
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      if (item.anchorId) {
        setHighlightedAnchorId(item.anchorId);
      } else {
        setHighlightedAnchorId(null);
        if (contentScrollRef.current) {
          contentScrollRef.current.scrollTop = 0;
        }
      }
    },
    [isDesktopApp],
  );

  useEffect(() => {
    if (!highlightedAnchorId || isSearching) return;
    const container = contentScrollRef.current;
    if (!container) return;

    let highlightedEl: HTMLElement | null = null;
    const highlightClasses = [
      "ring-2",
      "ring-primary/70",
      "bg-primary/10",
      "rounded-md",
      "transition-colors",
    ];

    const applyHighlight = () => {
      const safeId = highlightedAnchorId.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      let target = container.querySelector<HTMLElement>(
        `[data-setting-id="${safeId}"]`,
      );
      if (!target) {
        const byId = document.getElementById(highlightedAnchorId);
        if (byId && container.contains(byId)) {
          target = byId;
        }
      }
      if (!target) return false;

      highlightedEl = target;
      target.setAttribute("data-setting-highlighted", "true");
      target.classList.add(...highlightClasses);
      if (typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      return true;
    };

    const foundImmediately = applyHighlight();
    let retryTimer: number | null = null;
    if (!foundImmediately) {
      retryTimer = window.setTimeout(() => {
        applyHighlight();
      }, 120);
    }

    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      if (highlightedEl) {
        highlightedEl.removeAttribute("data-setting-highlighted");
        highlightedEl.classList.remove(...highlightClasses);
      }
      setHighlightedAnchorId(null);
    }, 2200);

    return () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
      if (highlightedEl) {
        highlightedEl.removeAttribute("data-setting-highlighted");
        highlightedEl.classList.remove(...highlightClasses);
      }
    };
  }, [highlightedAnchorId, activeTab, isSearching]);

  const handleClearSearch = () => {
    setSearchQuery("");
    searchInputRef.current?.focus();
  };

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] pb-[max(0.375rem,env(safe-area-inset-bottom))] sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("settings:title")}
    >
      <div className="w-full max-w-4xl h-[92dvh] sm:h-[640px] max-h-[92dvh] sm:max-h-[88dvh] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
        <div className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 sm:gap-2.5 px-3 py-2 sm:px-4 sm:py-3 border-b border-border bg-card/60">
          <div className="flex items-center gap-2 shrink-0">
            <Settings className="h-4 w-4 text-primary" />
            <h2 className="text-sm font-semibold">{t("settings:title")}</h2>
          </div>
          <div className="order-3 sm:order-2 w-full sm:flex-1 sm:max-w-sm relative">
            <Search
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              ref={searchInputRef}
              type="text"
              role="searchbox"
              aria-label={t("settings:search.ariaLabel")}
              placeholder={t("settings:search.placeholder")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="h-7 sm:h-8 pl-8 pr-8 text-xs bg-background/80"
            />
            {searchQuery.length > 0 && (
              <button
                type="button"
                aria-label={t("settings:search.clearAria")}
                onClick={handleClearSearch}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 h-6 w-6 rounded inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("settings:closeAria")}
            onClick={onClose}
            className="order-2 sm:order-3 h-9 w-9 sm:h-7 sm:w-7 shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex flex-1 min-h-0 flex-col sm:flex-row">
          <nav
            ref={navRef}
            role="tablist"
            aria-label={t("settings:sectionsAria")}
            className="w-full sm:w-52 shrink-0 border-b sm:border-b-0 sm:border-r border-border bg-muted/20 p-1.5 sm:p-2 flex sm:flex-col gap-2 sm:gap-3 overflow-x-auto max-sm:no-scrollbar sm:overflow-y-auto sm:overflow-x-hidden sm:min-h-0 whitespace-nowrap"
          >
            {visibleGroups.length === 0 ? (
              <div className="px-2.5 py-2 text-[11px] text-muted-foreground whitespace-normal">
                {t("settings:search.noMatchingCategories")}
              </div>
            ) : (
              visibleGroups.map((group, groupIndex) => (
                <div
                  key={group.id}
                  role="group"
                  aria-label={group.label}
                  data-settings-group={group.id}
                  className={cn(
                    "flex flex-col gap-1 shrink-0 sm:shrink sm:w-full",
                    groupIndex > 0 &&
                      "border-l border-border/60 pl-2 sm:border-l-0 sm:pl-0 sm:border-t sm:border-border/50 sm:pt-2.5",
                  )}
                >
                  <div
                    aria-hidden="true"
                    className="px-2 sm:px-2.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/75 select-none"
                  >
                    {group.label}
                  </div>
                  <div className="flex sm:flex-col gap-0.5 sm:gap-0.5">
                    {group.tabs.map((tab) => {
                      const Icon = tab.icon;
                      const selected = !isSearching && activeTab === tab.id;
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          data-settings-tab={tab.id}
                          aria-selected={selected}
                          onClick={() => {
                            setActiveTab(tab.id);
                            if (isSearching) {
                              setSearchQuery("");
                            }
                            clearHighlight();
                          }}
                          className={cn(
                            "flex items-center gap-1.5 sm:gap-2 px-2.5 py-1.5 sm:px-2.5 sm:py-1.5 rounded-md text-xs font-medium transition-colors text-left cursor-pointer border-b-2 sm:border-b-0 sm:border-l-2 shrink-0",
                            selected
                              ? "border-primary bg-primary/10 text-foreground rounded-b-none sm:rounded-b-md sm:rounded-l-none"
                              : "border-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                          )}
                        >
                          <Icon className="h-3.5 w-3.5 shrink-0" />
                          <span>{tab.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </nav>

          <div
            ref={contentScrollRef}
            className="flex-1 overflow-auto p-3 sm:p-4 space-y-3"
          >
            <PanelErrorBoundary key={activeTab} label={`Settings: ${activeTab}`}>
            {isSearching ? (
              groupedSearchResults.length === 0 ? (
                <div
                  role="status"
                  className="flex flex-col items-center justify-center text-center py-12 px-4 space-y-3"
                >
                  <div className="h-10 w-10 rounded-full bg-muted/60 flex items-center justify-center text-muted-foreground">
                    <Search className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div className="space-y-1 max-w-sm">
                    <p className="text-sm font-medium text-foreground">
                      {t("settings:search.noSettingsFound")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:search.noSettingsMatch", { query: trimmedSearchQuery })}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleClearSearch}
                  >
                    {t("settings:search.clearButton")}
                  </Button>
                </div>
              ) : (
                <div className="space-y-4" aria-label={t("settings:search.resultsAria")}>
                  <div className="flex items-center justify-between gap-2 pb-1 border-b border-border/60">
                    <p className="text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">
                        {displayResultCount}{" "}
                        {t("settings:search.result", { count: displayResultCount })}
                      </span>{" "}
                      {t("settings:search.across")} {groupedSearchResults.length}{" "}
                      {t("settings:search.category", { count: groupedSearchResults.length })}
                    </p>
                    <span className="text-[11px] text-muted-foreground hidden sm:inline">
                      {t("settings:search.pressEscToClear")}
                    </span>
                  </div>

                  {groupedSearchResults.map((group) => {
                    const GroupIcon = tabIconById[group.tab] ?? Settings;
                    const localizedCategoryLabel = tabMetaById[group.tab]?.label ?? group.categoryLabel;
                    const settingMatches = group.matches.filter(
                      (m) => m.item.kind === "setting",
                    );
                    const itemsToRender =
                      settingMatches.length > 0
                        ? settingMatches
                        : group.matches;

                    return (
                      <section key={group.tab} className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                            <GroupIcon
                              className="h-3.5 w-3.5 text-primary shrink-0"
                              aria-hidden="true"
                            />
                            <h3>{localizedCategoryLabel}</h3>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              handleJumpToSearchItem({ tab: group.tab })
                            }
                            className="text-[11px] text-muted-foreground hover:text-primary transition-colors cursor-pointer"
                          >
                            {t("settings:search.openCategory", { category: localizedCategoryLabel })}
                          </button>
                        </div>

                        <div className="rounded-lg border border-border/70 divide-y divide-border/60 overflow-hidden bg-card/30">
                          {itemsToRender.map(({ item }) => (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => handleJumpToSearchItem(item)}
                              className="w-full flex items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring transition-colors cursor-pointer"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-xs font-medium text-foreground">
                                    {item.label}
                                  </span>
                                  {item.section &&
                                    item.section !== group.categoryLabel &&
                                    item.section !== item.label && (
                                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                                        {item.section}
                                      </span>
                                    )}
                                </div>
                                <p className="text-[11px] text-muted-foreground line-clamp-2">
                                  {item.description}
                                </p>
                              </div>
                              <ChevronRight
                                className="h-3.5 w-3.5 text-muted-foreground shrink-0"
                                aria-hidden="true"
                              />
                            </button>
                          ))}
                        </div>
                      </section>
                    );
                  })}
                </div>
              )
            ) : (
              <>
            {activeTab === "agents" && (
              <AgentConnectionPanel
                embedded
                onAgentsChanged={onAgentsChanged}
              />
            )}
            {activeTab === "worker_nodes" && <WorkerNodesPanel />}
            {activeTab === "connectors" && <ConnectorsSettingsPanel />}
            {activeTab === "secrets" && <SecretsPanel />}
            {activeTab === "source_control" && <SourceControlSettingsPanel />}
            {activeTab === "worktrees" && (
              <div className="space-y-4">
                <WorktreeSettingsPanel
                  settings={settings}
                  onUpdateSettings={onUpdateSettings}
                />
                <WorktreeStorageSection
                  settings={settings}
                  onUpdateSettings={onUpdateSettings}
                />
              </div>
            )}
            {activeTab === "captain" && (
              <div className="space-y-4">
                <div className="space-y-2">
                  <div>
                    <h3 className="text-sm font-semibold flex items-center gap-1.5">
                      <Compass className="h-4 w-4 text-primary" />
                      {t("settings:captain.title")}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:captain.subtitle")}
                    </p>
                  </div>

                  <div className="border-t border-border/60 divide-y divide-border/60">
                    <ToggleRow
                      id="setting-captain-auto-open-workstreams"
                      label={t("settings:captain.autoOpenWorkstreamsLabel")}
                      description={t("settings:captain.autoOpenWorkstreamsDescription")}
                      checked={settings.captainAutoOpenWorkstreams}
                      onChange={(v) =>
                        onUpdateSettings({ captainAutoOpenWorkstreams: v })
                      }
                    />

                    <ToggleRow
                      id="setting-captain-auto-resume-interrupted-sessions"
                      label={t("settings:captain.autoResumeInterruptedLabel")}
                      description={t(
                        "settings:captain.autoResumeInterruptedDescription",
                      )}
                      checked={settings.autoResumeInterruptedSessions}
                      onChange={(v) =>
                        onUpdateSettings({ autoResumeInterruptedSessions: v })
                      }
                    />

                    <div
                      data-setting-id="setting-captain-default-scope"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-captain-default-scope"
                          className="block text-sm font-medium text-foreground"
                        >
                          {t("settings:captain.defaultScopeLabel")}
                        </label>
                        <p className="text-xs text-muted-foreground">
                          {t("settings:captain.defaultScopeDescription")}
                        </p>
                      </div>
                      <SearchableConfigSelect
                        id="setting-captain-default-scope"
                        ariaLabel={t("settings:captain.defaultScopeLabel")}
                        optionName={t("settings:captain.defaultScopeLabel")}
                        value={settings.captainDefaultScope}
                        choices={[
                          {
                            value: "project",
                            name: t("settings:captain.scopeProject"),
                          },
                          {
                            value: "workspace",
                            name: t("settings:captain.scopeWorkspace"),
                          },
                        ]}
                        onChange={(val) =>
                          onUpdateSettings({
                            captainDefaultScope:
                              val === "workspace" ? "workspace" : "project",
                          })
                        }
                        triggerClassName="w-full sm:w-64"
                      />
                    </div>

                    <div
                      data-setting-id="setting-captain-max-consecutive-autonomous-wakeups"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-captain-max-consecutive-autonomous-wakeups"
                          className="block text-sm font-medium text-foreground"
                        >
                          {t("settings:captain.maxConsecutiveWakeupsLabel")}
                        </label>
                        <p className="text-xs text-muted-foreground">
                          {t(
                            "settings:captain.maxConsecutiveWakeupsDescription",
                          )}
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <input
                          id="setting-captain-max-consecutive-autonomous-wakeups"
                          type="number"
                          min={MIN_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS}
                          max={MAX_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS}
                          step={1}
                          value={settings.maxConsecutiveAutonomousWakeups}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (!Number.isFinite(parsed)) return;
                            onUpdateSettings({
                              maxConsecutiveAutonomousWakeups: Math.min(
                                MAX_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS,
                                Math.max(
                                  MIN_MAX_CONSECUTIVE_AUTONOMOUS_WAKEUPS,
                                  Math.round(parsed),
                                ),
                              ),
                            });
                          }}
                          className="w-20 h-8 px-2 rounded-md border border-border bg-background text-xs text-foreground text-right tabular-nums focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                        <span className="text-xs text-muted-foreground w-16 tabular-nums">
                          {settings.maxConsecutiveAutonomousWakeups === 0
                            ? t("settings:captain.unlimited")
                            : null}
                        </span>
                      </div>
                    </div>

                    <div
                      data-setting-id="setting-captain-heartbeat-interval"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-captain-heartbeat-interval"
                          className="block text-sm font-medium text-foreground"
                        >
                          {t("settings:captain.heartbeatIntervalLabel")}
                        </label>
                        <p className="text-xs text-muted-foreground">
                          {t("settings:captain.heartbeatIntervalDescription")}
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <input
                          id="setting-captain-heartbeat-interval"
                          type="number"
                          min={MIN_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS}
                          max={MAX_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS}
                          step={1}
                          value={settings.captainHeartbeatIntervalSeconds}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (!Number.isFinite(parsed)) return;
                            onUpdateSettings({
                              captainHeartbeatIntervalSeconds: Math.min(
                                MAX_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS,
                                Math.max(
                                  MIN_CAPTAIN_HEARTBEAT_INTERVAL_SECONDS,
                                  Math.round(parsed),
                                ),
                              ),
                            });
                          }}
                          className="w-24 h-8 px-2 rounded-md border border-border bg-background text-xs text-foreground text-right tabular-nums focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {t("settings:captain.secondsUnit")}
                        </span>
                      </div>
                    </div>

                    <div
                      data-setting-id="setting-captain-delegation-preference"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-captain-delegation-preference"
                          className="block text-sm font-medium text-foreground"
                        >
                          {t("settings:captain.delegationPreferenceLabel")}
                        </label>
                        <p className="text-xs text-muted-foreground">
                          {t("settings:captain.delegationPreferenceDescription")}
                        </p>
                      </div>
                      <SearchableConfigSelect
                        id="setting-captain-delegation-preference"
                        dataTestId="setting-captain-delegation-preference"
                        ariaLabel={t(
                          "settings:captain.delegationPreferenceLabel",
                        )}
                        optionName={t(
                          "settings:captain.delegationPreferenceLabel",
                        )}
                        value={settings.captainDelegationPreference}
                        choices={[
                          {
                            value: "auto",
                            name: t("settings:captain.delegationAuto"),
                            description: t(
                              "settings:captain.delegationAutoDescription",
                            ),
                          },
                          {
                            value: "standard",
                            name: t("settings:captain.delegationStandard"),
                            description: t(
                              "settings:captain.delegationStandardDescription",
                            ),
                          },
                          {
                            value: "teamwork",
                            name: t("settings:captain.delegationTeamwork"),
                            description: t(
                              "settings:captain.delegationTeamworkDescription",
                            ),
                          },
                        ]}
                        onChange={(val) =>
                          onUpdateSettings({
                            captainDelegationPreference:
                              val === "standard" || val === "teamwork"
                                ? val
                                : "auto",
                          })
                        }
                        triggerClassName="w-full sm:w-64"
                      />
                    </div>

                    <ToggleRow
                      id="setting-captain-thin-router-guardrail-enabled"
                      label={t(
                        "settings:captain.thinRouterGuardrailEnabledLabel",
                      )}
                      description={t(
                        "settings:captain.thinRouterGuardrailEnabledDescription",
                      )}
                      checked={settings.captainThinRouterGuardrailEnabled}
                      onChange={(v) =>
                        onUpdateSettings({
                          captainThinRouterGuardrailEnabled: v,
                        })
                      }
                    />

                    <div
                      data-setting-id="setting-captain-thin-router-soft-tool-limit"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-captain-thin-router-soft-tool-limit"
                          className="block text-sm font-medium text-foreground"
                        >
                          {t("settings:captain.thinRouterSoftLimitLabel")}
                        </label>
                        <p className="text-xs text-muted-foreground">
                          {t("settings:captain.thinRouterSoftLimitDescription")}
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <input
                          id="setting-captain-thin-router-soft-tool-limit"
                          type="number"
                          min={MIN_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT}
                          max={MAX_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT}
                          step={1}
                          value={settings.captainThinRouterSoftToolLimit}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (!Number.isFinite(parsed)) return;
                            onUpdateSettings({
                              captainThinRouterSoftToolLimit: Math.min(
                                MAX_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
                                Math.max(
                                  MIN_CAPTAIN_THIN_ROUTER_SOFT_TOOL_LIMIT,
                                  Math.round(parsed),
                                ),
                              ),
                            });
                          }}
                          className="w-20 h-8 px-2 rounded-md border border-border bg-background text-xs text-foreground text-right tabular-nums focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {t("settings:captain.toolCallsUnit")}
                        </span>
                      </div>
                    </div>

                    <div
                      data-setting-id="setting-captain-thin-router-hard-tool-limit"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-captain-thin-router-hard-tool-limit"
                          className="block text-sm font-medium text-foreground"
                        >
                          {t("settings:captain.thinRouterHardLimitLabel")}
                        </label>
                        <p className="text-xs text-muted-foreground">
                          {t("settings:captain.thinRouterHardLimitDescription")}
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <input
                          id="setting-captain-thin-router-hard-tool-limit"
                          type="number"
                          min={MIN_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT}
                          max={MAX_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT}
                          step={1}
                          value={settings.captainThinRouterHardToolLimit}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (!Number.isFinite(parsed)) return;
                            onUpdateSettings({
                              captainThinRouterHardToolLimit: Math.min(
                                MAX_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
                                Math.max(
                                  MIN_CAPTAIN_THIN_ROUTER_HARD_TOOL_LIMIT,
                                  Math.round(parsed),
                                ),
                              ),
                            });
                          }}
                          className="w-20 h-8 px-2 rounded-md border border-border bg-background text-xs text-foreground text-right tabular-nums focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                        <span className="text-xs text-muted-foreground tabular-nums">
                          {t("settings:captain.toolCallsUnit")}
                        </span>
                      </div>
                    </div>

                    <ToggleRow
                      id="setting-captain-thin-router-delegation-reminder-only"
                      label={t(
                        "settings:captain.thinRouterReminderOnlyLabel",
                      )}
                      description={t(
                        "settings:captain.thinRouterReminderOnlyDescription",
                      )}
                      checked={
                        settings.captainThinRouterDelegationReminderOnly
                      }
                      onChange={(v) =>
                        onUpdateSettings({
                          captainThinRouterDelegationReminderOnly: v,
                        })
                      }
                    />

                    <div
                      id="setting-captain-prompt"
                      data-setting-id="setting-captain-prompt"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="text-sm font-medium text-foreground">
                          {t("settings:captain.promptCustomizationTitle")}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {settings.captainCustomInstructions.trim()
                            ? t("settings:captain.promptConfigured", {
                                count: settings.captainCustomInstructions.trim().length,
                              })
                            : t("settings:captain.promptUnconfigured")}
                        </p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setCaptainPromptDraft(
                            settings.captainCustomInstructions,
                          );
                          setShowCaptainPromptModal(true);
                        }}
                      >
                        {t("settings:captain.customizePrompt")}
                      </Button>
                    </div>

                    {onOpenOnboardingWizard && (
                      <div
                        id="setting-onboarding-wizard"
                        data-setting-id="setting-onboarding-wizard"
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-sm font-medium text-foreground">
                            {t("settings:captain.firstRunWizardTitle")}
                          </div>
                          <p className="text-xs text-muted-foreground">
                            {t("settings:captain.firstRunWizardDescription")}
                          </p>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          data-testid="reopen-onboarding-wizard-button"
                          onClick={onOpenOnboardingWizard}
                        >
                          <Sparkles className="h-3.5 w-3.5 mr-1.5" />
                          {t("settings:captain.launchSetupWizard")}
                        </Button>
                      </div>
                    )}
                  </div>
                </div>

                <div
                  data-testid="settings-captain-child-defaults-section"
                  className="pt-3 space-y-2 border-t border-border/60"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold flex items-center gap-1.5">
                        <Bot className="h-4 w-4 text-primary" />
                        {t("settings:captain.childDefaultsTitle")}
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        {t("settings:captain.childDefaultsDescription")}
                      </p>
                    </div>
                    {(settings.captainDefaultChildAgentId !== null ||
                      Object.keys(settings.captainDefaultChildConfigOptions)
                        .length > 0) && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-testid="reset-captain-child-defaults-button"
                        onClick={() =>
                          onUpdateSettings({
                            captainDefaultChildAgentId: null,
                            captainDefaultChildConfigOptions: {},
                          })
                        }
                        className="shrink-0 h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                      >
                        <RotateCcw className="h-3 w-3 mr-1" />
                        {t("settings:captain.resetChildDefaults")}
                      </Button>
                    )}
                  </div>

                  <div className="border-t border-border/60 divide-y divide-border/60">
                    <div
                      data-setting-id="setting-captain-default-child-agent"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-captain-default-child-agent"
                          className="block text-sm font-medium text-foreground"
                        >
                          {t("settings:captain.defaultChildAgentLabel")}
                        </label>
                        <p className="text-xs text-muted-foreground">
                          {t("settings:captain.defaultChildAgentDescription")}
                        </p>
                      </div>
                      <SearchableConfigSelect
                        id="setting-captain-default-child-agent"
                        ariaLabel={t("settings:captain.defaultChildAgentLabel")}
                        optionName={t("settings:captain.defaultChildAgentLabel")}
                        value={settings.captainDefaultChildAgentId ?? ""}
                        choices={[
                          {
                            value: "",
                            name: t("settings:captain.inheritFromCaptain"),
                          },
                          ...captainChildAgents.map((agent) => ({
                            value: agent.id,
                            name: agent.is_default
                              ? `${agent.name} (${t("settings:captain.defaultAgentBadge")})`
                              : agent.name,
                          })),
                          ...(settings.captainDefaultChildAgentId &&
                          !captainChildAgents.some(
                            (a) => a.id === settings.captainDefaultChildAgentId,
                          )
                            ? [
                                {
                                  value: settings.captainDefaultChildAgentId,
                                  name: t("settings:captain.unavailableAgent", {
                                    id: settings.captainDefaultChildAgentId,
                                  }),
                                },
                              ]
                            : []),
                        ]}
                        onChange={(val) => {
                          const nextAgentId = val.trim() ? val.trim() : null;
                          const changed =
                            nextAgentId !== settings.captainDefaultChildAgentId;
                          onUpdateSettings(
                            changed
                              ? {
                                  captainDefaultChildAgentId: nextAgentId,
                                  captainDefaultChildConfigOptions: {},
                                }
                              : { captainDefaultChildAgentId: nextAgentId },
                          );
                        }}
                        triggerClassName="w-full sm:w-64"
                      />
                    </div>

                    {isProbingCaptainChildAgent ? (
                      <div className="py-3 text-xs text-muted-foreground">
                        {t("settings:captain.loadingAgentOptions")}
                      </div>
                    ) : captainChildConfigOptions.filter(
                        (opt) => opt.options.length > 0,
                      ).length > 0 ? (
                      captainChildConfigOptions
                        .filter((opt) => opt.options.length > 0)
                        .map((opt) => {
                          const currentVal =
                            settings.captainDefaultChildConfigOptions[opt.id] ??
                            "";
                          const defaultChoiceLabel =
                            settings.captainDefaultChildAgentId
                              ? t("settings:captain.agentDefaultChoice")
                              : t("settings:captain.inheritFromCaptain");
                          return (
                            <div
                              key={opt.id}
                              data-setting-id={`setting-captain-child-config-${opt.id}`}
                              className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <label
                                  htmlFor={`setting-captain-child-config-${opt.id}`}
                                  className="block text-sm font-medium text-foreground"
                                >
                                  {opt.name}
                                </label>
                              </div>
                              <SearchableConfigSelect
                                id={`setting-captain-child-config-${opt.id}`}
                                ariaLabel={opt.name}
                                optionName={opt.name}
                                value={currentVal}
                                choices={[
                                  {
                                    value: "",
                                    name: defaultChoiceLabel,
                                  },
                                  ...opt.options.map((c) => ({
                                    value: c.value,
                                    name: c.name,
                                    description: c.description ?? undefined,
                                    group: c.group ?? undefined,
                                  })),
                                ]}
                                onChange={(val) => {
                                  const next = {
                                    ...settings.captainDefaultChildConfigOptions,
                                  };
                                  if (val.trim()) {
                                    next[opt.id] = val.trim();
                                  } else {
                                    delete next[opt.id];
                                  }
                                  onUpdateSettings({
                                    captainDefaultChildConfigOptions: next,
                                  });
                                }}
                                triggerClassName="w-full sm:w-64"
                              />
                            </div>
                          );
                        })
                    ) : effectiveCaptainChildProbeAgentId ? (
                      <div className="py-3 text-xs text-muted-foreground">
                        {t("settings:captain.noAgentOptionsHint")}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div
                  data-testid="settings-resource-management-section"
                  className="pt-3 space-y-2 border-t border-border/60"
                >
                  <div>
                    <h3 className="text-sm font-semibold flex items-center gap-1.5">
                      <Cpu className="h-4 w-4 text-primary" />
                      {t("settings:captain.resourceManagementTitle")}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:captain.resourceManagementDescription")}
                    </p>
                  </div>

                  <div className="divide-y divide-border/60">
                    <div
                      data-setting-id="setting-max-concurrent-local-workstreams"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-max-concurrent-local-workstreams"
                          className="block text-sm font-medium text-foreground"
                        >
                          {t("settings:captain.maxConcurrentWorkstreamsLabel")}
                        </label>
                        <p className="text-xs text-muted-foreground">
                          {t("settings:captain.maxConcurrentWorkstreamsDescription")}
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <input
                          type="range"
                          min={MIN_CONCURRENT_LOCAL_WORKSTREAMS}
                          max={MAX_CONCURRENT_LOCAL_WORKSTREAMS}
                          step={1}
                          aria-label="Max concurrent local workstreams slider"
                          value={settings.maxConcurrentLocalWorkstreams}
                          onChange={(e) =>
                            onUpdateSettings({
                              maxConcurrentLocalWorkstreams: Math.min(
                                MAX_CONCURRENT_LOCAL_WORKSTREAMS,
                                Math.max(
                                  MIN_CONCURRENT_LOCAL_WORKSTREAMS,
                                  Math.round(Number(e.target.value)),
                                ),
                              ),
                            })
                          }
                          className="w-24 accent-primary cursor-pointer"
                        />
                        <input
                          id="setting-max-concurrent-local-workstreams"
                          type="number"
                          min={MIN_CONCURRENT_LOCAL_WORKSTREAMS}
                          max={MAX_CONCURRENT_LOCAL_WORKSTREAMS}
                          step={1}
                          value={settings.maxConcurrentLocalWorkstreams}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (!Number.isFinite(parsed)) return;
                            onUpdateSettings({
                              maxConcurrentLocalWorkstreams: Math.min(
                                MAX_CONCURRENT_LOCAL_WORKSTREAMS,
                                Math.max(
                                  MIN_CONCURRENT_LOCAL_WORKSTREAMS,
                                  Math.round(parsed),
                                ),
                              ),
                            });
                          }}
                          className="w-16 h-8 px-2 rounded-md border border-border bg-background text-xs text-foreground text-right tabular-nums focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                      </div>
                    </div>

                    <div
                      data-setting-id="setting-resource-guard-max-ram-percent"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-resource-guard-max-ram-percent"
                          className="block text-sm font-medium text-foreground"
                        >
                          RAM pressure threshold (%)
                        </label>
                        <p className="text-xs text-muted-foreground">
                          Queue new local workstreams when host RAM usage reaches this percentage (0 = disabled; first local workstream always starts).
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <input
                          type="range"
                          min={0}
                          max={100}
                          step={5}
                          aria-label="RAM pressure threshold slider"
                          value={settings.resourceGuardMaxRamPercent}
                          onChange={(e) =>
                            onUpdateSettings({
                              resourceGuardMaxRamPercent: Math.min(
                                100,
                                Math.max(0, Math.round(Number(e.target.value))),
                              ),
                            })
                          }
                          className="w-24 accent-primary cursor-pointer"
                        />
                        <input
                          id="setting-resource-guard-max-ram-percent"
                          type="number"
                          min={0}
                          max={100}
                          step={1}
                          value={settings.resourceGuardMaxRamPercent}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (!Number.isFinite(parsed)) return;
                            onUpdateSettings({
                              resourceGuardMaxRamPercent: Math.min(
                                100,
                                Math.max(0, Math.round(parsed)),
                              ),
                            });
                          }}
                          className="w-16 h-8 px-2 rounded-md border border-border bg-background text-xs text-foreground text-right tabular-nums focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                        <span className="text-xs text-muted-foreground w-14 tabular-nums">
                          {settings.resourceGuardMaxRamPercent === 0
                            ? "Disabled"
                            : `${settings.resourceGuardMaxRamPercent}%`}
                        </span>
                      </div>
                    </div>

                    <div
                      data-setting-id="setting-resource-guard-max-cpu-percent"
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-resource-guard-max-cpu-percent"
                          className="block text-sm font-medium text-foreground"
                        >
                          CPU pressure threshold (%)
                        </label>
                        <p className="text-xs text-muted-foreground">
                          Queue new local workstreams when host CPU usage reaches this percentage (0 = disabled; first local workstream always starts).
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <input
                          type="range"
                          min={0}
                          max={100}
                          step={5}
                          aria-label="CPU pressure threshold slider"
                          value={settings.resourceGuardMaxCpuPercent}
                          onChange={(e) =>
                            onUpdateSettings({
                              resourceGuardMaxCpuPercent: Math.min(
                                100,
                                Math.max(0, Math.round(Number(e.target.value))),
                              ),
                            })
                          }
                          className="w-24 accent-primary cursor-pointer"
                        />
                        <input
                          id="setting-resource-guard-max-cpu-percent"
                          type="number"
                          min={0}
                          max={100}
                          step={1}
                          value={settings.resourceGuardMaxCpuPercent}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (!Number.isFinite(parsed)) return;
                            onUpdateSettings({
                              resourceGuardMaxCpuPercent: Math.min(
                                100,
                                Math.max(0, Math.round(parsed)),
                              ),
                            });
                          }}
                          className="w-16 h-8 px-2 rounded-md border border-border bg-background text-xs text-foreground text-right tabular-nums focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                        <span className="text-xs text-muted-foreground w-14 tabular-nums">
                          {settings.resourceGuardMaxCpuPercent === 0
                            ? "Disabled"
                            : `${settings.resourceGuardMaxCpuPercent}%`}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}
            {activeTab === "storage" && (
              <div className="space-y-5">
                <StorageSettingsPanel />
                {onOpenImportSessions && (
                  <div
                    id="setting-storage-import-sessions"
                    data-setting-id="setting-storage-import-sessions"
                    className="rounded-lg border border-border/70 bg-card/40 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-sm font-medium text-foreground">
                        {t("settings:storage.importSessionsTitle")}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t("settings:storage.importSessionsDescription")}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="settings-import-sessions-button"
                      onClick={onOpenImportSessions}
                      className="shrink-0"
                    >
                      <Download className="h-3.5 w-3.5 mr-1.5" />
                      {t("settings:storage.importSessionsButton")}
                    </Button>
                  </div>
                )}
              </div>
            )}
            {activeTab === "macros" && <ChatMacrosSettingsPanel />}
            {activeTab === "automations" && (
              <AutomationsPanel
                onOpenSession={(sid) => {
                  onClose();
                  onOpenSession?.(sid);
                }}
                onLoadStateChange={setAutomationsLoadState}
              />
            )}
            {activeTab === "skills" && <AgentSkillsPanel mode="global" />}
            {activeTab === "voice" && isDesktopApp && (
              <VoiceSettingsPanel
                settings={settings}
                onUpdateSettings={onUpdateSettings}
              />
            )}
            {activeTab === "chat" && (
              <div className="space-y-2.5">
                <div
                  id="setting-workspace-mode"
                  data-setting-id="setting-workspace-mode"
                  className="pb-3 border-b border-border/60"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4">
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-sm font-semibold text-foreground">
                        {t("settings:chat.workspaceMode.title")}
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t("settings:chat.workspaceMode.description")}
                      </p>
                    </div>
                    <div
                      role="group"
                      aria-label={t("settings:chat.workspaceMode.ariaLabel")}
                      data-testid="settings-ui-mode-toggle"
                      className="inline-flex items-center self-start sm:self-auto rounded-lg border border-border bg-muted/50 p-0.5 shrink-0"
                    >
                      <button
                        type="button"
                        aria-pressed={settings.uiMode === "simple"}
                        data-testid="settings-ui-mode-simple"
                        onClick={() => {
                          if (onChangeUiMode) {
                            onChangeUiMode("simple");
                          } else {
                            onUpdateSettings({ uiMode: "simple" });
                          }
                        }}
                        className={cn(
                          "px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer",
                          settings.uiMode === "simple"
                            ? "bg-primary text-primary-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {t("settings:chat.workspaceMode.simple")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={settings.uiMode === "advanced"}
                        data-testid="settings-ui-mode-advanced"
                        onClick={() => {
                          if (onChangeUiMode) {
                            onChangeUiMode("advanced");
                          } else {
                            onUpdateSettings({ uiMode: "advanced" });
                          }
                        }}
                        className={cn(
                          "px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer",
                          settings.uiMode === "advanced"
                            ? "bg-primary text-primary-foreground shadow-xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {t("settings:chat.workspaceMode.advanced")}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="mb-1">
                  <h3 className="text-sm font-semibold">
                    {t("settings:chat.window.title")}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {t("settings:chat.window.description")}
                  </p>
                </div>

                <div className="border-t border-border/60 divide-y divide-border/60">
                <ToggleRow
                  id="setting-show-thinking"
                  label={t("settings:chat.window.showThinkingLabel")}
                  description={t("settings:chat.window.showThinkingDescription")}
                  checked={settings.showThinking}
                  onChange={(v) => onUpdateSettings({ showThinking: v })}
                />
                <ToggleRow
                  id="setting-show-tool-calls"
                  label={t("settings:chat.window.showToolCallsLabel")}
                  description={t("settings:chat.window.showToolCallsDescription")}
                  checked={settings.showToolCalls}
                  onChange={(v) => onUpdateSettings({ showToolCalls: v })}
                />
                <ToggleRow
                  id="setting-show-file-diffs"
                  label={t("settings:chat.window.showFileDiffsLabel")}
                  description={t("settings:chat.window.showFileDiffsDescription")}
                  checked={settings.showFileDiffs}
                  onChange={(v) => onUpdateSettings({ showFileDiffs: v })}
                />
                <ToggleRow
                  id="setting-expand-file-diffs"
                  label={t("settings:chat.window.expandFileDiffsLabel")}
                  description={t("settings:chat.window.expandFileDiffsDescription")}
                  checked={settings.expandFileDiffsByDefault}
                  disabled={!settings.showFileDiffs}
                  onChange={(v) =>
                    onUpdateSettings({ expandFileDiffsByDefault: v })
                  }
                />
                <ToggleRow
                  id="setting-auto-scroll"
                  label={t("settings:chat.window.autoScrollLabel")}
                  description={t("settings:chat.window.autoScrollDescription")}
                  checked={settings.autoScrollChat}
                  onChange={(v) => onUpdateSettings({ autoScrollChat: v })}
                />
                <ToggleRow
                  id="setting-compact-messages"
                  label={t("settings:chat.window.compactMessagesLabel")}
                  description={t("settings:chat.window.compactMessagesDescription")}
                  checked={settings.compactMessages}
                  onChange={(v) => onUpdateSettings({ compactMessages: v })}
                />
                <ToggleRow
                  id="setting-remember-open-sessions"
                  label={t("settings:chat.window.rememberOpenSessionsLabel")}
                  description={t("settings:chat.window.rememberOpenSessionsDescription")}
                  checked={settings.rememberOpenSessions}
                  onChange={(v) =>
                    onUpdateSettings({ rememberOpenSessions: v })
                  }
                />
                </div>

                <ModelFallbackSettingsSection
                  settings={settings}
                  onUpdateSettings={onUpdateSettings}
                />

                <div className="pt-3 space-y-2 border-t border-border/60">
                  <div>
                    <h3 className="text-sm font-semibold">
                      {t("settings:chat.alerts.title")}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:chat.alerts.description")}
                    </p>
                  </div>

                  <div className="divide-y divide-border/60">
                    <ToggleRow
                      id="setting-sound-alerts-enabled"
                      label={t("settings:chat.alerts.enableSoundLabel")}
                      description={t("settings:chat.alerts.enableSoundDescription")}
                      checked={settings.soundAlertsEnabled}
                      onChange={(v) =>
                        onUpdateSettings({ soundAlertsEnabled: v })
                      }
                    />
                    <ToggleRow
                      id="setting-sound-alert-on-finish"
                      label="Run finished"
                      description="Play a sound when an agent completes a prompt or Teamwork run."
                      checked={settings.soundAlertOnFinish}
                      disabled={!settings.soundAlertsEnabled}
                      onChange={(v) =>
                        onUpdateSettings({ soundAlertOnFinish: v })
                      }
                    />
                    <ToggleRow
                      id="setting-sound-alert-on-error"
                      label="Run errored"
                      description="Play a distinct sound when a run fails or encounters an error."
                      checked={settings.soundAlertOnError}
                      disabled={!settings.soundAlertsEnabled}
                      onChange={(v) =>
                        onUpdateSettings({ soundAlertOnError: v })
                      }
                    />
                    <ToggleRow
                      id="setting-sound-alert-on-permission"
                      label="Permission needed"
                      description="Play an alert when an agent is waiting for tool approval."
                      checked={settings.soundAlertOnPermission}
                      disabled={!settings.soundAlertsEnabled}
                      onChange={(v) =>
                        onUpdateSettings({ soundAlertOnPermission: v })
                      }
                    />
                    <ToggleRow
                      id="setting-sound-alert-unfocused"
                      label="Only when unfocused or in background tab"
                      description="Skip sound alerts while you are actively viewing the tab in the focused Helix window."
                      checked={settings.soundAlertOnlyWhenUnfocused}
                      disabled={!settings.soundAlertsEnabled}
                      onChange={(v) =>
                        onUpdateSettings({ soundAlertOnlyWhenUnfocused: v })
                      }
                    />

                    <div
                      className={cn(
                        "flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3",
                        !settings.soundAlertsEnabled && "opacity-50",
                      )}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-sound-alert-preset"
                          className="block text-sm font-medium text-foreground"
                        >
                          Sound preset
                        </label>
                        <p className="text-xs text-muted-foreground">
                          Choose the synthesized tone style for alerts.
                        </p>
                      </div>
                      <SearchableConfigSelect
                        id="setting-sound-alert-preset"
                        ariaLabel="Sound preset"
                        optionName="Sound preset"
                        disabled={!settings.soundAlertsEnabled}
                        choices={[
                          { value: "soft-chime", name: "Soft Chime" },
                          { value: "crisp-ping", name: "Crisp Ping" },
                          { value: "subtle-pop", name: "Subtle Pop" },
                        ]}
                        value={settings.soundAlertPreset}
                        variant="compact"
                        triggerClassName="w-full sm:w-auto sm:min-w-[160px] h-9 sm:h-8 px-2.5 rounded-md border-border text-xs shrink-0"
                        onChange={(val) =>
                          onUpdateSettings({
                            soundAlertPreset: val as SoundAlertPreset,
                          })
                        }
                      />
                    </div>

                    <div
                      className={cn(
                        "flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3",
                        !settings.soundAlertsEnabled && "opacity-50",
                      )}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-sound-alert-volume"
                          className="block text-sm font-medium text-foreground"
                        >
                          Alert volume
                        </label>
                        <p className="text-xs text-muted-foreground">
                          Adjust loudness for synthesized sound alerts.
                        </p>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <input
                          id="setting-sound-alert-volume"
                          type="range"
                          min={0}
                          max={100}
                          step={5}
                          aria-label="Alert volume"
                          disabled={!settings.soundAlertsEnabled}
                          value={Math.round(settings.soundAlertVolume * 100)}
                          onChange={(e) =>
                            onUpdateSettings({
                              soundAlertVolume: Number(e.target.value) / 100,
                            })
                          }
                          className="w-32 accent-primary cursor-pointer disabled:cursor-not-allowed"
                        />
                        <span className="text-xs tabular-nums text-muted-foreground w-9 text-right">
                          {Math.round(settings.soundAlertVolume * 100)}%
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-3">
                      <div className="min-w-0 space-y-0.5">
                        <span className="block text-sm font-medium text-foreground">
                          {t("settings:chat.alerts.previewTitle")}
                        </span>
                        <p className="text-xs text-muted-foreground">
                          {t("settings:chat.alerts.previewDescription")}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          aria-label={t("settings:chat.alerts.previewFinishedAria")}
                          onClick={() =>
                            playSoundAlert("finished", {
                              preset: settings.soundAlertPreset,
                              volume: settings.soundAlertVolume,
                              preview: true,
                            })
                          }
                        >
                          <Volume2 className="h-3 w-3" />
                          Finished
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          aria-label={t("settings:chat.alerts.previewErrorAria")}
                          onClick={() =>
                            playSoundAlert("error", {
                              preset: settings.soundAlertPreset,
                              volume: settings.soundAlertVolume,
                              preview: true,
                            })
                          }
                        >
                          <Volume2 className="h-3 w-3" />
                          Error
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          aria-label={t("settings:chat.alerts.previewPermissionAria")}
                          onClick={() =>
                            playSoundAlert("permission", {
                              preset: settings.soundAlertPreset,
                              volume: settings.soundAlertVolume,
                              preview: true,
                            })
                          }
                        >
                          <Volume2 className="h-3 w-3" />
                          Permission
                        </Button>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <ToggleRow
                        id="setting-desktop-notifications"
                        label="Native OS desktop notifications"
                        description="Show system notifications when agents finish, error, or need approval while Helix is unfocused."
                        checked={settings.desktopNotificationsEnabled}
                        disabled={notificationPermission === "unsupported"}
                        onChange={async (next) => {
                          if (!next) {
                            onUpdateSettings({
                              desktopNotificationsEnabled: false,
                            });
                            return;
                          }
                          if (!isDesktopNotificationSupported()) {
                            setNotificationPermission("unsupported");
                            onUpdateSettings({
                              desktopNotificationsEnabled: false,
                            });
                            return;
                          }
                          const perm =
                            await requestDesktopNotificationPermission();
                          setNotificationPermission(perm);
                          onUpdateSettings({
                            desktopNotificationsEnabled: perm === "granted",
                          });
                        }}
                      />
                      {notificationPermission === "denied" && (
                        <p
                          role="status"
                          className="pb-2 text-xs text-amber-500"
                        >
                          Desktop notifications are blocked by your browser or OS settings. Allow notifications for Helix to enable desktop alerts.
                        </p>
                      )}
                      {notificationPermission === "unsupported" && (
                        <p
                          role="status"
                          className="pb-2 text-xs text-muted-foreground"
                        >
                          Desktop notifications are not supported in this environment.
                        </p>
                      )}
                    </div>
                  </div>
                </div>

                <div className="pt-3 space-y-2 border-t border-border/60">
                  <div>
                    <h3 className="text-sm font-semibold">Experimental</h3>
                    <p className="text-xs text-muted-foreground">
                      Opt-in experimental features that may change or be removed in future versions.
                    </p>
                  </div>
                  <ToggleRow
                    id="setting-experimental-project-worker-sync"
                    label="Project sync with remote workers"
                    description="Enable pushing and pulling full project files, sessions, chats, and metadata to/from remote worker nodes without Git."
                    checked={Boolean(settings.experimentalProjectWorkerSync)}
                    onChange={(next) =>
                      onUpdateSettings({
                        experimentalProjectWorkerSync: next,
                      })
                    }
                  />
                </div>

                <div className="pt-3 space-y-2 border-t border-border/60">
                  <div>
                    <h3 className="text-sm font-semibold">Context Transfer</h3>
                    <p className="text-xs text-muted-foreground">
                      Choose how Helix transfers conversation history when switching ACP agents in a non-empty chat.
                    </p>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-1.5">
                    <div className="min-w-0 space-y-0.5">
                      <label
                        htmlFor="setting-context-transfer-default"
                        className="block text-sm font-medium text-foreground"
                      >
                        Default context transfer mode
                      </label>
                      <p className="text-xs text-muted-foreground">
                        Applies automatically when switching agents, or choose Ask every time to pick per switch.
                      </p>
                    </div>
                    <SearchableConfigSelect
                      id="setting-context-transfer-default"
                      ariaLabel="Default context transfer mode"
                      optionName="Default context transfer mode"
                      choices={[
                        { value: "ask", name: "Ask every time" },
                        { value: "compacted", name: "Compact then transfer" },
                        { value: "recent", name: "Transfer recent context" },
                        { value: "full", name: "Transfer full context" },
                        { value: "fresh", name: "Fresh start" },
                      ]}
                      value={settings.contextTransferDefault}
                      variant="compact"
                      triggerClassName="w-full sm:w-auto sm:min-w-[180px] h-9 sm:h-8 px-2.5 rounded-md border-border text-xs shrink-0"
                      onChange={(val) =>
                        onUpdateSettings({
                          contextTransferDefault: val as ContextTransferDefault,
                        })
                      }
                    />
                  </div>
                </div>

                <div className="pt-3 space-y-2 border-t border-border/60">
                  <div>
                    <h3 className="text-sm font-semibold">Quick Chats</h3>
                    <p className="text-xs text-muted-foreground">
                      Default tool approval policy for Quick Chats (chats not linked to a project).
                    </p>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4 py-1.5">
                    <div className="min-w-0 space-y-0.5">
                      <label
                        htmlFor="setting-quick-chat-permissions"
                        className="block text-sm font-medium text-foreground"
                      >
                        Quick chat tool permissions
                      </label>
                      <p className="text-xs text-muted-foreground">
                        Applies to standalone Quick Chats without a project.
                      </p>
                    </div>
                    <SearchableConfigSelect
                      id="setting-quick-chat-permissions"
                      ariaLabel="Quick chat tool permissions"
                      optionName="Quick chat tool permissions"
                      choices={[
                        { value: "ask", name: "Ask every time" },
                        { value: "allow_all", name: "Allow all tool calls" },
                      ]}
                      value={quickChatPermissionPolicy}
                      variant="compact"
                      triggerClassName="w-full sm:w-auto sm:min-w-[160px] h-9 sm:h-8 px-2.5 rounded-md border-border text-xs shrink-0"
                      onChange={(val) =>
                        patchQuickChatPermissionPolicy(val as PermissionPolicy)
                      }
                    />
                  </div>
                </div>

                <div className="pt-3 space-y-2 border-t border-border/60">
                  <div>
                    <h3 className="text-sm font-semibold">Terminal</h3>
                    <p className="text-xs text-muted-foreground">
                      Choose which shell Helix uses for ACP terminal commands and advertises to agents.
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4">
                      <div className="min-w-0 space-y-0.5">
                        <label
                          htmlFor="setting-preferred-shell"
                          className="block text-sm font-medium text-foreground"
                        >
                          Preferred shell
                        </label>
                        <p className="text-xs text-muted-foreground">
                          Advertised to ACP agents as your preferred host shell.
                        </p>
                      </div>
                      <SearchableConfigSelect
                        id="setting-preferred-shell"
                        ariaLabel="Preferred shell"
                        optionName="Preferred shell"
                        choices={[
                          { value: "auto", name: "Auto (first detected)" },
                          ...availableShells.map((shell) => ({
                            value: shell.id,
                            name: `${shell.name} (${shell.id})`,
                          })),
                        ]}
                        value={terminalConfig.preferredShell}
                        variant="compact"
                        triggerClassName="w-full sm:w-auto sm:min-w-[170px] h-9 sm:h-8 px-2.5 rounded-md border-border text-xs shrink-0"
                        onChange={(val) => patchTerminalConfig(val)}
                      />
                    </div>
                    {availableShells.length > 0 && (
                      <p className="text-[11px] text-muted-foreground">
                        Detected:{" "}
                        {availableShells
                          .map((s) => `${s.name} (${s.id})`)
                          .join(", ")}
                      </p>
                    )}
                  </div>
                </div>

                <div className="pt-3 space-y-2 border-t border-border/60">
                  <div>
                    <h3 className="text-sm font-semibold">Shell Control</h3>
                    <p className="text-xs text-muted-foreground">
                      Optionally allow AI agents to control the Helix app shell and safe UI settings.
                    </p>
                  </div>
                  <div className="divide-y divide-border/60">
                    <ToggleRow
                      id="setting-app-control-enabled"
                      label="Allow AI agents to control app shell"
                      description="Expose helix-app tools so agents can change theme, toggle panels, open files, switch views, and adjust chat settings. Disabling blocks tool calls immediately; enabling applies to new or reconnected sessions."
                      checked={appControlEnabled}
                      onChange={(v) => void patchAppControlConfig({ enabled: v })}
                    />
                    <div className="pl-5 border-l-2 border-border/60 ml-1">
                      <ToggleRow
                        id="setting-app-control-workspace-enabled"
                        label="Allow session & workspace actions"
                        description="Allow agents to list and manage sessions, projects, custom themes, macros, skills, backend settings, MCP servers, and agent connections. Destructive deletes and executable-config edits still require your inline approval."
                        checked={appControlWorkspaceEnabled}
                        disabled={!appControlEnabled}
                        onChange={(v) =>
                          void patchAppControlConfig({
                            workspaceActionsEnabled: v,
                          })
                        }
                      />
                    </div>
                  </div>
                </div>

                {isLocalBackend() && (
                  <div className="pt-3 space-y-2 border-t border-border/60">
                    <div>
                      <h3 className="text-sm font-semibold">Desktop</h3>
                      <p className="text-xs text-muted-foreground">
                        Startup and system tray behavior for the desktop app.
                      </p>
                    </div>
                    <ToggleRow
                      id="setting-autostart"
                      label={getAutostartLabel()}
                      description="Automatically launch Helix when you sign in. Closing the window keeps Helix running in the system tray."
                      checked={autostartEnabled}
                      onChange={async (next) => {
                        setAutostartEnabledState(next);
                        try {
                          const actual = await setAutostartEnabled(next);
                          setAutostartEnabledState(Boolean(actual));
                        } catch {
                          // ignore in mocked/test environments
                        }
                      }}
                    />
                  </div>
                )}

                <div
                  id="setting-chat-reset"
                  data-setting-id="setting-chat-reset"
                  className="pt-3 border-t border-border/60 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold">
                      {t("settings:chat.reset.title")}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:chat.reset.description")}
                    </p>
                  </div>
                  {confirmingResetTab === "chat" && !chatSettingsAtDefaults ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-muted-foreground">
                        {t("settings:chat.reset.confirmPrompt")}
                      </span>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        onClick={() => {
                          setConfirmingResetTab(null);
                          onResetSettings();
                        }}
                      >
                        {t("settings:appearance.reset.confirmButton")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmingResetTab(null)}
                      >
                        {t("common:actions.cancel")}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={chatSettingsAtDefaults}
                      onClick={() => setConfirmingResetTab("chat")}
                      className="shrink-0"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {t("settings:chat.reset.button")}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {activeTab === "memory" && (
              <div className="space-y-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold">
                      {t("settings:memory.title")}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:memory.subtitle")}
                    </p>
                  </div>
                  {onOpenMemoryExplorer && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={onOpenMemoryExplorer}
                    >
                      {t("settings:memory.openExplorer")}
                    </Button>
                  )}
                </div>

                {memSaveError && (
                  <div
                    role="alert"
                    className="p-2.5 rounded-md border border-destructive/40 bg-destructive/15 text-destructive text-xs"
                  >
                    {memSaveError}
                  </div>
                )}

                <div className="space-y-1">
                  <label
                    htmlFor="memory-provider-select"
                    className="block font-medium"
                  >
                    {t("settings:memory.activeProviderLabel")}
                  </label>
                  <SearchableConfigSelect
                    id="memory-provider-select"
                    ariaLabel={t("settings:memory.activeProviderLabel")}
                    optionName={t("settings:memory.activeProviderLabel")}
                    choices={[
                      { value: "local", name: t("settings:memory.providerLocal") },
                      { value: "hindsight", name: t("settings:memory.providerHindsight") },
                      { value: "none", name: t("settings:memory.providerDisabled") },
                    ]}
                    value={memConfig.provider}
                    variant="compact"
                    triggerClassName="h-8 px-2.5 rounded-md text-xs"
                    onChange={(val) => void patchMemory({ provider: val })}
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label
                      htmlFor="memory-retrieval-select"
                      className="block font-medium"
                    >
                      {t("settings:memory.retrievalModeLabel")}
                    </label>
                    <SearchableConfigSelect
                      id="memory-retrieval-select"
                      ariaLabel={t("settings:memory.retrievalModeLabel")}
                      optionName={t("settings:memory.retrievalModeLabel")}
                      choices={[
                        {
                          value: "mcp",
                          name: t("settings:memory.retrievalMcp"),
                        },
                        { value: "auto_recall", name: t("settings:memory.retrievalAutoRecall") },
                        { value: "both", name: t("settings:memory.retrievalBoth") },
                        { value: "manual", name: t("settings:memory.retrievalManual") },
                      ]}
                      value={memConfig.retrievalMode}
                      variant="compact"
                      triggerClassName="h-8 px-2.5 rounded-md text-xs"
                      onChange={(val) => void patchMemory({ retrievalMode: val })}
                    />
                  </div>

                  <div className="space-y-1">
                    <label
                      htmlFor="memory-max-recall-items"
                      className="block font-medium"
                    >
                      {t("settings:memory.maxRecallItemsLabel")}
                    </label>
                    <Input
                      id="memory-max-recall-items"
                      type="number"
                      min={1}
                      max={50}
                      aria-label={t("settings:memory.maxRecallItemsLabel")}
                      value={memConfig.maxRecallItems}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        if (!Number.isNaN(parsed)) {
                          scheduleMemoryPatch({ maxRecallItems: parsed });
                        }
                      }}
                      onBlur={flushMemorySaveOnBlur}
                      className="h-8 text-xs font-mono"
                    />
                  </div>
                </div>

                {memConfig.provider === "hindsight" && (
                  <div className="border-l-2 border-border/70 pl-3.5 space-y-2.5">
                    <div className="space-y-1">
                      <label className="block font-medium">
                        Hindsight Base URL
                      </label>
                      <Input
                        aria-label="Hindsight Base URL"
                        value={memConfig.hindsightBaseUrl}
                        onChange={(e) =>
                          scheduleMemoryPatch({
                            hindsightBaseUrl: e.target.value,
                          })
                        }
                        onBlur={flushMemorySaveOnBlur}
                        placeholder="http://localhost:8888"
                        className="h-8 text-xs font-mono"
                      />
                    </div>

                    <div className="space-y-1">
                      <SecretFieldInput
                        label="API Key (optional)"
                        ariaLabel="Hindsight API Key"
                        value={memConfig.hindsightApiKey}
                        secrets={memorySecrets}
                        suggestedName="hindsight-api-key"
                        placeholder="Enter Hindsight API key…"
                        onChange={(nextVal) =>
                          void patchMemory({ hindsightApiKey: nextVal })
                        }
                        onSecretCreated={loadMemorySecrets}
                      />
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label className="block font-medium">
                          Default Bank ID
                        </label>
                        <Input
                          aria-label="Default Bank ID"
                          value={memConfig.hindsightDefaultBank}
                          onChange={(e) =>
                            scheduleMemoryPatch({
                              hindsightDefaultBank: e.target.value,
                            })
                          }
                          onBlur={flushMemorySaveOnBlur}
                          placeholder="helix-global"
                          className="h-8 text-xs font-mono"
                        />
                      </div>

                      <div className="space-y-1">
                        <label
                          htmlFor="memory-hindsight-scoping"
                          className="block font-medium"
                        >
                          Project Scoping
                        </label>
                        <SearchableConfigSelect
                          id="memory-hindsight-scoping"
                          ariaLabel="Project Scoping"
                          optionName="Project Scoping"
                          choices={[
                            {
                              value: "tagged",
                              name: "Tagged in shared bank (Recommended)",
                            },
                            {
                              value: "per_project_bank",
                              name: "Per-project bank",
                            },
                            { value: "global", name: "Global bank only" },
                          ]}
                          value={memConfig.hindsightScoping ?? "tagged"}
                          variant="compact"
                          triggerClassName="h-8 px-2.5 rounded-md text-xs"
                          onChange={(val) =>
                            void patchMemory({ hindsightScoping: val })
                          }
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label
                          htmlFor="memory-hindsight-budget"
                          className="block font-medium"
                        >
                          Recall Budget
                        </label>
                        <SearchableConfigSelect
                          id="memory-hindsight-budget"
                          ariaLabel="Recall Budget"
                          optionName="Recall Budget"
                          choices={[
                            { value: "low", name: "Low (Fastest)" },
                            { value: "mid", name: "Medium (Balanced)" },
                            { value: "high", name: "High (Thorough)" },
                          ]}
                          value={memConfig.hindsightRecallBudget ?? "low"}
                          variant="compact"
                          triggerClassName="h-8 px-2.5 rounded-md text-xs"
                          onChange={(val) =>
                            void patchMemory({ hindsightRecallBudget: val })
                          }
                        />
                      </div>

                      <div className="space-y-1">
                        <label
                          htmlFor="memory-hindsight-max-tokens"
                          className="block font-medium"
                        >
                          Recall Max Tokens
                        </label>
                        <Input
                          id="memory-hindsight-max-tokens"
                          type="number"
                          min={64}
                          max={16384}
                          aria-label="Recall Max Tokens"
                          value={memConfig.hindsightRecallMaxTokens ?? 1024}
                          onChange={(e) => {
                            const parsed = Number.parseInt(e.target.value, 10);
                            if (!Number.isNaN(parsed)) {
                              scheduleMemoryPatch({
                                hindsightRecallMaxTokens: parsed,
                              });
                            }
                          }}
                          onBlur={flushMemorySaveOnBlur}
                          className="h-8 text-xs font-mono"
                        />
                      </div>
                    </div>

                    {(() => {
                      const targetBank =
                        memConfig.hindsightDefaultBank.trim() || "helix-global";
                      const bankExists = hindsightBanks.some(
                        (b) => b.bankId === targetBank,
                      );
                      const refreshBanks = async () => {
                        const baseUrl = memConfig.hindsightBaseUrl.trim();
                        if (!/^https?:\/\/.+/i.test(baseUrl)) return;
                        setIsLoadingBanks(true);
                        try {
                          const banks = await listHindsightBanks(
                            baseUrl,
                            memConfig.hindsightApiKey,
                          );
                          setHindsightBanks(banks);
                          setBanksLoaded(true);
                        } catch {
                          setBanksLoaded(false);
                        } finally {
                          setIsLoadingBanks(false);
                        }
                      };
                      return (
                        <div className="pt-1 space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] text-muted-foreground">
                              {isLoadingBanks
                                ? "Loading banks…"
                                : banksLoaded
                                  ? `Existing banks (${hindsightBanks.length})`
                                  : "Enter URL to load existing banks"}
                            </span>
                            <div className="flex items-center gap-1.5">
                              {banksLoaded && !bankExists && (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="outline"
                                  disabled={isCreatingBank}
                                  onClick={async () => {
                                    setIsCreatingBank(true);
                                    try {
                                      await ensureHindsightBank(
                                        targetBank,
                                        memConfig.hindsightBaseUrl,
                                        memConfig.hindsightApiKey,
                                      );
                                      await refreshBanks();
                                      setMemHealth({
                                        ok: true,
                                        provider: "hindsight",
                                        message: `Bank '${targetBank}' ready.`,
                                      });
                                    } catch (err) {
                                      setMemHealth({
                                        ok: false,
                                        provider: "hindsight",
                                        message: String(err),
                                      });
                                    } finally {
                                      setIsCreatingBank(false);
                                    }
                                  }}
                                >
                                  {isCreatingBank
                                    ? "Creating…"
                                    : `Create "${targetBank}"`}
                                </Button>
                              )}
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={isLoadingBanks}
                                onClick={() => void refreshBanks()}
                              >
                                Refresh
                              </Button>
                            </div>
                          </div>
                          {hindsightBanks.length > 0 && (
                            <div className="flex flex-wrap gap-1">
                              {hindsightBanks.map((b) => {
                                const isActive = b.bankId === targetBank;
                                return (
                                  <button
                                    key={b.bankId}
                                    type="button"
                                    onClick={() =>
                                      void patchMemory({
                                        hindsightDefaultBank: b.bankId,
                                      })
                                    }
                                    className={cn(
                                      "px-2 py-0.5 rounded-full text-[11px] font-mono border transition-colors",
                                      isActive
                                        ? "border-primary bg-primary/15 text-primary font-medium"
                                        : "border-border bg-background/60 text-muted-foreground hover:text-foreground hover:bg-accent",
                                    )}
                                  >
                                    {b.bankId}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })()}

                    <div className="pt-1 border-t border-border/50 space-y-2">
                      <button
                        type="button"
                        aria-expanded={showAdvancedTimeouts}
                        onClick={() => setShowAdvancedTimeouts((v) => !v)}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                      >
                        {showAdvancedTimeouts ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                        Advanced timeouts
                      </button>
                      {showAdvancedTimeouts && (
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                          {(
                            [
                              ["requestSecs", "Request (s)", 1, 300],
                              ["recallSecs", "Recall (s)", 1, 300],
                              ["retainSecs", "Retain (s)", 1, 300],
                              ["reflectSecs", "Reflect (s)", 1, 600],
                            ] as const
                          ).map(([field, label, min, max]) => (
                            <div key={field} className="space-y-1">
                              <label
                                htmlFor={`hindsight-timeout-${field}`}
                                className="block text-[11px] text-muted-foreground"
                              >
                                {label}
                              </label>
                              <Input
                                id={`hindsight-timeout-${field}`}
                                type="number"
                                min={min}
                                max={max}
                                aria-label={`Hindsight ${label} timeout`}
                                value={
                                  (memConfig.hindsightTimeouts ??
                                    DEFAULT_HINDSIGHT_TIMEOUTS)[field]
                                }
                                onChange={(e) => {
                                  const parsed = Number.parseInt(
                                    e.target.value,
                                    10,
                                  );
                                  if (!Number.isNaN(parsed)) {
                                    scheduleMemoryPatch({
                                      hindsightTimeouts: {
                                        ...(memConfig.hindsightTimeouts ??
                                          DEFAULT_HINDSIGHT_TIMEOUTS),
                                        [field]: parsed,
                                      },
                                    });
                                  }
                                }}
                                onBlur={flushMemorySaveOnBlur}
                                className="h-7 text-xs font-mono"
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                <div className="border-t border-border/60 space-y-2 pt-1">
                  <ToggleRow
                    id="setting-auto-retain"
                    label="Auto-retain completed turns"
                    description="Periodically upsert a session transcript summary to Hindsight every N turns."
                    checked={memConfig.autoRetain}
                    onChange={(v) => void patchMemory({ autoRetain: v })}
                  />
                  {memConfig.autoRetain && (
                    <div className="flex items-center justify-between gap-3 pl-1 pb-1">
                      <label
                        htmlFor="memory-auto-retain-turns"
                        className="text-xs text-muted-foreground"
                      >
                        Auto-retain every N turns
                      </label>
                      <Input
                        id="memory-auto-retain-turns"
                        type="number"
                        min={1}
                        max={100}
                        aria-label="Auto-retain every N turns"
                        value={memConfig.autoRetainEveryNTurns ?? 10}
                        onChange={(e) => {
                          const parsed = Number.parseInt(e.target.value, 10);
                          if (!Number.isNaN(parsed)) {
                            scheduleMemoryPatch({
                              autoRetainEveryNTurns: parsed,
                            });
                          }
                        }}
                        onBlur={flushMemorySaveOnBlur}
                        className="h-7 w-24 text-xs font-mono"
                      />
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={isTestingMem}
                    onClick={async () => {
                      setIsTestingMem(true);
                      try {
                        const saved = await commitMemoryConfig(
                          memConfigRef.current,
                        );
                        if (!saved) return;
                        const h = await testMemoryConnection();
                        setMemHealth(h);
                        if (
                          memConfigRef.current.provider === "hindsight" &&
                          h.ok
                        ) {
                          listHindsightBanks(
                            memConfigRef.current.hindsightBaseUrl,
                            memConfigRef.current.hindsightApiKey,
                          )
                            .then((banks) => {
                              setHindsightBanks(banks);
                              setBanksLoaded(true);
                            })
                            .catch(() => {});
                        }
                      } catch (err) {
                        setMemHealth({
                          ok: false,
                          provider: memConfigRef.current.provider,
                          message: String(err),
                        });
                      } finally {
                        setIsTestingMem(false);
                      }
                    }}
                  >
                    {isTestingMem ? "Testing…" : "Test Connection"}
                  </Button>
                  {memHealth && (
                    <span
                      className={cn(
                        "text-xs truncate",
                        memHealth.ok ? "text-emerald-400" : "text-rose-400",
                      )}
                    >
                      {memHealth.message}
                    </span>
                  )}
                </div>
              </div>
            )}

            {activeTab === "browser" && (
              <div className="space-y-3">
                <div className="mb-1">
                  <h3 className="text-sm font-semibold">
                    {t("settings:browser.title")}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {t("settings:browser.subtitle")}
                  </p>
                </div>
                <div className="border-t border-border/60 divide-y divide-border/60">
                <ToggleRow
                  id="setting-browser-auto-open"
                  label={t("settings:browser.autoOpenLabel")}
                  description={t("settings:browser.autoOpenDescription")}
                  checked={settings.autoOpenBrowserPanel}
                  onChange={(v) => onUpdateSettings({ autoOpenBrowserPanel: v })}
                />
                <ToggleRow
                  id="setting-browser-enabled"
                  label={t("settings:browser.enableMcpLabel")}
                  description={t("settings:browser.enableMcpDescription")}
                  checked={browserConfig.enabled}
                  onChange={(v) => void patchBrowser({ enabled: v })}
                />
                <ToggleRow
                  id="setting-browser-headless"
                  label={t("settings:browser.headlessLabel")}
                  description={t("settings:browser.headlessDescription")}
                  checked={browserConfig.headless}
                  onChange={(v) => void patchBrowser({ headless: v })}
                />
                </div>
                <div className="space-y-1.5 border-t border-border/60 pt-3">
                  <label
                    htmlFor="browser-exe-path"
                    className="block text-xs font-medium text-foreground"
                  >
                    {t("settings:browser.executablePathLabel")}
                  </label>
                  <div className="flex gap-1.5">
                    <Input
                      id="browser-exe-path"
                      aria-label={t("settings:browser.executablePathAria")}
                      value={browserConfig.executablePath}
                      onChange={(e) =>
                        void patchBrowser({ executablePath: e.target.value })
                      }
                      placeholder={
                        detectedBrowser || t("settings:browser.autoDetectPlaceholder")
                      }
                      className="h-8 text-xs flex-1 font-mono"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={async () => {
                        if (!isLocalBackend()) {
                          setShowRemoteBrowserExePicker(true);
                          return;
                        }
                        const picked = await pickExecutableFile();
                        if (picked) {
                          void patchBrowser({ executablePath: picked });
                        }
                      }}
                    >
                      {t("settings:browser.browse")}
                    </Button>
                  </div>
                  {detectedBrowser && (
                    <p className="text-[11px] text-muted-foreground truncate">
                      {t("settings:browser.autoDetected", {
                        path: detectedBrowser,
                      })}
                    </p>
                  )}
                </div>
                <div className="space-y-1.5 border-t border-border/60 pt-3">
                  <label
                    htmlFor="browser-allowed-domains"
                    className="block text-xs font-medium text-foreground"
                  >
                    {t("settings:browser.allowedDomainsLabel")}
                  </label>
                  <Input
                    id="browser-allowed-domains"
                    aria-label={t("settings:browser.allowedDomainsAria")}
                    value={browserConfig.allowedDomains.join(", ")}
                    onChange={(e) =>
                      void patchBrowser({
                        allowedDomains: e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                    placeholder={t("settings:browser.allowedDomainsPlaceholder")}
                    className="h-8 text-xs"
                  />
                </div>
              </div>
            )}

            {activeTab === "appearance" && (
              <div className="space-y-5">
                <AppearanceSettingsPanel
                  appearance={appearance}
                  customThemes={customThemes}
                  systemPrefersDark={systemPrefersDark}
                  onUpdateAppearance={onUpdateAppearance}
                  onSaveCustomTheme={onSaveCustomTheme}
                  onDeleteCustomTheme={onDeleteCustomTheme}
                />

                <div
                  id="setting-appearance-language"
                  data-setting-id="setting-appearance-language"
                  className="pt-4 space-y-2.5 border-t border-border/60"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="min-w-0 space-y-0.5">
                      <label
                        htmlFor="appearance-language-select"
                        className="flex items-center gap-1.5 text-sm font-semibold text-foreground"
                      >
                        <Globe className="h-3.5 w-3.5 text-primary shrink-0" aria-hidden="true" />
                        <span>{t("settings:appearance.language.title")}</span>
                      </label>
                      <p className="text-xs text-muted-foreground">
                        {t("settings:appearance.language.description")}
                      </p>
                    </div>
                    <div className="w-full sm:w-52 shrink-0">
                      <SearchableConfigSelect
                        id="appearance-language-select"
                        ariaLabel={t("settings:appearance.language.ariaLabel")}
                        optionName={t("settings:appearance.language.title")}
                        value={languagePreference}
                        choices={[
                          {
                            value: "auto",
                            name: t("settings:appearance.language.options.auto"),
                          },
                          {
                            value: "en",
                            name: t("settings:appearance.language.options.en"),
                          },
                          {
                            value: "zh-CN",
                            name: t("settings:appearance.language.options.zh-CN"),
                          },
                          {
                            value: "es",
                            name: t("settings:appearance.language.options.es"),
                          },
                          {
                            value: "de",
                            name: t("settings:appearance.language.options.de"),
                          },
                          {
                            value: "fr",
                            name: t("settings:appearance.language.options.fr"),
                          },
                        ]}
                        onChange={(val) => {
                          void setLanguagePreference(val as LanguagePreference);
                        }}
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span>{t("settings:appearance.language.hint")}</span>
                    {languagePreference === "auto" && (
                      <span className="shrink-0 rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-[10px] font-medium text-foreground/80">
                        {t("settings:appearance.language.detected", {
                          language: getLocaleNativeName(detectedSystemLocale),
                        })}
                      </span>
                    )}
                  </div>
                </div>

                <div
                  id="setting-appearance-reset"
                  data-setting-id="setting-appearance-reset"
                  className="pt-3 border-t border-border/60 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold">
                      {t("settings:appearance.reset.title")}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:appearance.reset.description")}
                    </p>
                  </div>
                  {confirmingResetTab === "appearance" && !appearanceAtDefaults ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-muted-foreground">
                        {t("settings:appearance.reset.confirmPrompt")}
                      </span>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        onClick={() => {
                          setConfirmingResetTab(null);
                          onResetAppearance();
                        }}
                      >
                        {t("settings:appearance.reset.confirmButton")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmingResetTab(null)}
                      >
                        {t("common:actions.cancel")}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={appearanceAtDefaults}
                      onClick={() => setConfirmingResetTab("appearance")}
                      className="shrink-0"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {t("settings:appearance.reset.button")}
                    </Button>
                  )}
                </div>
              </div>
            )}

            {activeTab === "navigation" && (
              <div className="space-y-4">
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold flex items-center gap-1.5">
                        <PanelLeft
                          className="h-4 w-4 text-primary shrink-0"
                          aria-hidden="true"
                        />
                        <span>{t("settings:navigation.title")}</span>
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        {t("settings:navigation.description")}
                      </p>
                    </div>
                    {!sidebarNavigationAtDefaults && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="shrink-0"
                        onClick={() =>
                          onUpdateSettings({
                            showSidebarMissionControl:
                              DEFAULT_SETTINGS.showSidebarMissionControl,
                            showSidebarWorkflows:
                              DEFAULT_SETTINGS.showSidebarWorkflows,
                            showSidebarInbox: DEFAULT_SETTINGS.showSidebarInbox,
                            showSidebarPullRequests:
                              DEFAULT_SETTINGS.showSidebarPullRequests,
                            showSidebarIssues:
                              DEFAULT_SETTINGS.showSidebarIssues,
                          })
                        }
                      >
                        <RotateCcw className="h-3 w-3" />
                        {t("settings:navigation.resetButton")}
                      </Button>
                    )}
                  </div>

                  <div className="border-t border-border/60 divide-y divide-border/60">
                    <ToggleRow
                      id="setting-show-sidebar-mission-control"
                      label={t("settings:navigation.showMissionControlLabel")}
                      description={
                        settings.workspaceShortcuts.missionControl
                          ? t(
                              "settings:navigation.showMissionControlDescriptionWithShortcut",
                              {
                                shortcut:
                                  settings.workspaceShortcuts.missionControl,
                              },
                            )
                          : t(
                              "settings:navigation.showMissionControlDescription",
                            )
                      }
                      checked={settings.showSidebarMissionControl}
                      onChange={(v) =>
                        onUpdateSettings({ showSidebarMissionControl: v })
                      }
                    />
                    <ToggleRow
                      id="setting-show-sidebar-workflows"
                      label={t("settings:navigation.showWorkflowsLabel")}
                      description={t(
                        "settings:navigation.showWorkflowsDescription",
                      )}
                      checked={settings.showSidebarWorkflows}
                      onChange={(v) =>
                        onUpdateSettings({ showSidebarWorkflows: v })
                      }
                    />
                    <ToggleRow
                      id="setting-show-sidebar-inbox"
                      label={t("settings:navigation.showInboxLabel")}
                      description={
                        settings.workspaceShortcuts.inbox
                          ? t(
                              "settings:navigation.showInboxDescriptionWithShortcut",
                              {
                                shortcut: settings.workspaceShortcuts.inbox,
                              },
                            )
                          : t("settings:navigation.showInboxDescription")
                      }
                      checked={settings.showSidebarInbox}
                      onChange={(v) =>
                        onUpdateSettings({ showSidebarInbox: v })
                      }
                    />
                    <ToggleRow
                      id="setting-show-sidebar-pull-requests"
                      label={t("settings:navigation.showPullRequestsLabel")}
                      description={
                        settings.workspaceShortcuts.pullRequests
                          ? t(
                              "settings:navigation.showPullRequestsDescriptionWithShortcut",
                              {
                                shortcut:
                                  settings.workspaceShortcuts.pullRequests,
                              },
                            )
                          : t("settings:navigation.showPullRequestsDescription")
                      }
                      checked={settings.showSidebarPullRequests}
                      onChange={(v) =>
                        onUpdateSettings({ showSidebarPullRequests: v })
                      }
                    />
                    <ToggleRow
                      id="setting-show-sidebar-issues"
                      label={t("settings:navigation.showIssuesLabel")}
                      description={
                        settings.workspaceShortcuts.issues
                          ? t(
                              "settings:navigation.showIssuesDescriptionWithShortcut",
                              {
                                shortcut: settings.workspaceShortcuts.issues,
                              },
                            )
                          : t("settings:navigation.showIssuesDescription")
                      }
                      checked={settings.showSidebarIssues}
                      onChange={(v) =>
                        onUpdateSettings({ showSidebarIssues: v })
                      }
                    />
                  </div>
                </div>
              </div>
            )}

            {activeTab === "shortcuts" && (() => {
              const shortcutConflicts = findShortcutConflicts(
                settings.workspaceShortcuts,
              );
              const shortcutLabel = (id: WorkspaceShortcutId) =>
                t(`settings:shortcuts.items.${id}.label`);
              return (
              <div className="space-y-5">
                <div
                  id="setting-shortcuts-workspace"
                  data-setting-id="setting-shortcuts-workspace"
                  className="flex items-start justify-between gap-3"
                >
                  <div>
                    <h3 className="text-sm font-semibold">
                      {t("settings:shortcuts.workspaceTitle")}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:shortcuts.workspaceDescription")}
                    </p>
                  </div>
                  {!workspaceShortcutsAtDefaults && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        setRecordingShortcutId(null);
                        onUpdateSettings({
                          workspaceShortcuts: { ...DEFAULT_WORKSPACE_SHORTCUTS },
                        });
                      }}
                    >
                      <RotateCcw className="h-3 w-3" />
                      {t("settings:shortcuts.resetShortcuts")}
                    </Button>
                  )}
                </div>

                {CONFIGURABLE_SHORTCUT_GROUPS.map((group) => (
                  <div key={group.id} className="space-y-1.5">
                    <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {t(group.titleKey)}
                    </h4>
                    <div className="border-t border-border/60 divide-y divide-border/60">
                      {group.items.map((id) => {
                        const label = shortcutLabel(id);
                        const description = t(
                          `settings:shortcuts.items.${id}.description`,
                        );
                        const current = settings.workspaceShortcuts[id];
                        const defaultVal = DEFAULT_WORKSPACE_SHORTCUTS[id];
                        const isRecording = recordingShortcutId === id;
                        const isModified = current !== defaultVal;
                        const conflictingIds = shortcutConflicts[id] ?? [];
                        const hasConflict = conflictingIds.length > 0;
                        const displayCurrent = current
                          ? formatShortcutForDisplay(current)
                          : "";
                        const displayDefault = defaultVal
                          ? formatShortcutForDisplay(defaultVal)
                          : "";
                        return (
                          <div
                            key={id}
                            data-testid={`shortcut-row-${id}`}
                            className="flex items-center justify-between gap-3 py-2.5 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-medium text-foreground">
                                {label}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                {description}
                              </div>
                              {hasConflict && (
                                <div
                                  role="alert"
                                  data-testid={`shortcut-conflict-${id}`}
                                  className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-amber-600 dark:text-amber-400"
                                >
                                  <AlertTriangle className="h-3 w-3 shrink-0" />
                                  <span>
                                    {t("settings:shortcuts.conflictWarning", {
                                      others: conflictingIds
                                        .map((otherId) => shortcutLabel(otherId))
                                        .join(", "),
                                    })}
                                  </span>
                                </div>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                aria-label={t(
                                  "settings:shortcuts.configureAria",
                                  { label },
                                )}
                                data-shortcut-recorder-active={
                                  isRecording ? "true" : undefined
                                }
                                onClick={() =>
                                  setRecordingShortcutId(isRecording ? null : id)
                                }
                                className={cn(
                                  "px-2.5 py-1 rounded border font-mono text-[11px] transition-colors cursor-pointer min-w-[108px] text-center",
                                  isRecording
                                    ? "border-primary bg-primary/15 text-primary animate-pulse"
                                    : hasConflict
                                      ? "border-amber-500/70 bg-amber-500/10 text-amber-700 dark:text-amber-300 hover:border-amber-500"
                                      : current
                                        ? "border-border bg-muted text-foreground hover:border-primary/60"
                                        : "border-dashed border-border bg-transparent text-muted-foreground hover:border-primary/60",
                                )}
                              >
                                {isRecording
                                  ? t("settings:shortcuts.pressKeys")
                                  : displayCurrent ||
                                    t("settings:shortcuts.notSet")}
                              </button>
                              {current && !isRecording && (
                                <button
                                  type="button"
                                  aria-label={t(
                                    "settings:shortcuts.clearAria",
                                    { label },
                                  )}
                                  title={t("settings:shortcuts.clearShortcutTitle")}
                                  onClick={() =>
                                    onUpdateSettings({
                                      workspaceShortcuts: {
                                        ...settings.workspaceShortcuts,
                                        [id]: "",
                                      },
                                    })
                                  }
                                  className="h-6 w-6 rounded inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              )}
                              {isModified && !isRecording && (
                                <button
                                  type="button"
                                  aria-label={t(
                                    "settings:shortcuts.resetAria",
                                    { label },
                                  )}
                                  title={t(
                                    "settings:shortcuts.resetToDefaultTitle",
                                    {
                                      value: displayDefault || defaultVal,
                                    },
                                  )}
                                  onClick={() =>
                                    onUpdateSettings({
                                      workspaceShortcuts: {
                                        ...settings.workspaceShortcuts,
                                        [id]: defaultVal,
                                      },
                                    })
                                  }
                                  className="h-6 w-6 rounded inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}

                <div
                  id="setting-shortcuts-general"
                  data-setting-id="setting-shortcuts-general"
                  className="pt-2 space-y-2 border-t border-border/60"
                >
                  <div>
                    <h3 className="text-sm font-semibold">
                      {t("settings:shortcuts.generalTitle")}
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      {t("settings:shortcuts.generalDescription")}
                    </p>
                  </div>
                  <div className="border-t border-border/60 divide-y divide-border/60">
                    {SHORTCUTS.filter((item) => !("desktopOnly" in item && item.desktopOnly) || isDesktopApp).map((item) => (
                      <div
                        key={item.keys}
                        className="flex items-center justify-between gap-3 py-2.5 text-xs"
                      >
                        <span className="text-foreground">{t(item.labelKey)}</span>
                        <kbd className="px-2 py-0.5 rounded border border-border bg-muted font-mono text-[11px] text-muted-foreground shrink-0">
                          {formatShortcutForDisplay(item.keys) || item.keys}
                        </kbd>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
              );
            })()}

            {activeTab === "about" && (
              <div className="space-y-3">
                <div className="mb-1">
                  <h3 className="text-sm font-semibold">
                    {t("settings:about.title")}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    {t("settings:about.subtitle")}
                  </p>
                </div>

                <div
                  id="setting-about-info"
                  data-setting-id="setting-about-info"
                  className="border-t border-border/60 divide-y divide-border/60"
                >
                  <div className="flex items-center justify-between gap-3 py-2.5 text-xs">
                    <span className="text-muted-foreground">
                      {t("settings:about.application")}
                    </span>
                    <span className="font-medium text-foreground">Helix</span>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2.5 text-xs">
                    <span className="text-muted-foreground">
                      {t("settings:about.version")}
                    </span>
                    <span className="font-mono font-medium text-foreground">
                      v{appVersion}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2.5 text-xs">
                    <span className="text-muted-foreground">
                      {t("settings:about.environment")}
                    </span>
                    <span className="text-foreground">
                      {isTauriEnv()
                        ? t("settings:about.envDesktop")
                        : t("settings:about.envWeb")}
                    </span>
                  </div>
                </div>

                <div
                  id="setting-about-updates"
                  data-setting-id="setting-about-updates"
                  className="border-t border-border/60 pt-4 space-y-2.5"
                >
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-sm font-medium text-foreground">
                        {isHeadlessServerTarget
                          ? t("settings:about.serverUpdates")
                          : t("settings:about.updates")}
                      </p>
                      {updatesSupported ? (
                        <p className="text-xs text-muted-foreground break-words">
                          {effectiveInstalling && effectiveStage === "restarting"
                            ? t("settings:about.restartingWait", {
                                target:
                                  effectiveUpdate?.target === "server"
                                    ? "Helix Server"
                                    : "Helix",
                              })
                            : effectiveUpdate
                              ? t("settings:about.updateAvailable", {
                                  target:
                                    effectiveUpdate.target === "server"
                                      ? "Helix Server"
                                      : "Helix",
                                  version: effectiveUpdate.version,
                                })
                              : upToDateMessage ??
                                (isRemoteDesktopTarget
                                  ? t("settings:about.desktopRemoteUpdatesHint")
                                  : isHeadlessServerTarget
                                    ? t("settings:about.serverUpdatesHint")
                                    : t("settings:about.desktopUpdatesHint"))}
                        </p>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          {t("settings:about.updatesUnsupported")}
                        </p>
                      )}
                    </div>
                    {updatesSupported && (
                      effectiveUpdate ? (
                        <Button
                          type="button"
                          size="sm"
                          className="shrink-0 self-start"
                          disabled={effectiveInstalling}
                          onClick={() => {
                            if (onInstallUpdate && availableUpdate) {
                              onInstallUpdate();
                              return;
                            }
                            setInstallingUpdate(true);
                            setLocalUpdateError(null);
                            setLocalUpdateProgress(null);
                            setLocalUpdateStage("downloading");
                            effectiveUpdate
                              .install(
                                (pct) => setLocalUpdateProgress(pct),
                                (status) => setLocalUpdateStage(status.stage),
                              )
                              .catch((err) => {
                                setLocalUpdateError(
                                  err instanceof Error
                                    ? err.message
                                    : String(err),
                                );
                                setInstallingUpdate(false);
                                setLocalUpdateStage(null);
                              });
                          }}
                        >
                          <Download className="h-3.5 w-3.5" />
                          {effectiveInstalling
                            ? effectiveStage === "restarting"
                              ? t("settings:about.restarting")
                              : effectiveStage === "installing"
                                ? t("settings:about.installing")
                                : effectiveStage === "verifying"
                                  ? t("settings:about.verifying")
                                  : effectiveProgress != null
                                    ? t("settings:about.updatingProgress", {
                                        progress: effectiveProgress,
                                      })
                                    : t("settings:about.updating")
                            : t("settings:about.updateAndRestart")}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="shrink-0 self-start"
                          disabled={checkingUpdate}
                          onClick={() => {
                            setCheckingUpdate(true);
                            setUpToDateMessage(null);
                            setLocalUpdateError(null);
                            checkForAppUpdate()
                              .then((info) => {
                                if (info) {
                                  setFoundUpdate(info);
                                  onUpdateFound?.(info);
                                } else {
                                  setUpToDateMessage(t("settings:about.upToDate"));
                                }
                              })
                              .catch((err) => {
                                const detail =
                                  err instanceof Error
                                    ? err.message
                                    : typeof err === "string"
                                      ? err
                                      : "";
                                setLocalUpdateError(
                                  detail.trim()
                                    ? t("settings:about.updateCheckFailedWithDetail", {
                                        detail: detail.trim(),
                                      })
                                    : t("settings:about.updateCheckFailed"),
                                );
                              })
                              .finally(() => setCheckingUpdate(false));
                          }}
                        >
                          <Download className="h-3.5 w-3.5" />
                          {checkingUpdate
                            ? t("settings:about.checking")
                            : t("settings:about.checkForUpdates")}
                        </Button>
                      )
                    )}
                  </div>

                  {showServerAutoUpdateToggle && serverUpdateConfig && (
                    <label
                      id="setting-about-server-auto-update"
                      data-setting-id="setting-about-server-auto-update"
                      className="flex items-center justify-between gap-3 pt-2 border-t border-border/50 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-foreground">
                          Automatic server updates (when idle)
                        </p>
                        <p className="text-[11px] text-muted-foreground">
                          Periodically install new helix-server releases automatically when no chats or Teamwork runs are active.
                        </p>
                      </div>
                      <input
                        type="checkbox"
                        checked={serverUpdateConfig.autoUpdateEnabled}
                        disabled={savingServerUpdateConfig}
                        onChange={(e) => {
                          const nextEnabled = e.target.checked;
                          setSavingServerUpdateConfig(true);
                          updateServerUpdateConfig(
                            nextEnabled,
                            serverUpdateConfig.checkIntervalMinutes,
                          )
                            .then((updated) => setServerUpdateConfig(updated))
                            .catch((err) =>
                              setLocalUpdateError(
                                `Failed to save auto-update setting: ${String(err)}`,
                              ),
                            )
                            .finally(() => setSavingServerUpdateConfig(false));
                        }}
                        className="h-4 w-4 accent-primary rounded"
                      />
                    </label>
                  )}

                  {effectiveUpdate?.notes && (
                    <div className="rounded-md border border-border/60 bg-muted/30 p-2.5 text-xs text-muted-foreground whitespace-pre-wrap max-h-32 overflow-auto">
                      {effectiveUpdate.notes}
                    </div>
                  )}

                  {effectiveUpdateError && (
                    <p className="text-xs text-destructive">
                      {effectiveUpdateError}
                    </p>
                  )}
                </div>

                <div
                  id="setting-about-perf-log"
                  data-setting-id="setting-about-perf-log"
                  className="border-t border-border/60 pt-4 space-y-2.5"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-sm font-medium text-foreground">
                        Performance &amp; Freeze Log
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Captures UI main-thread stalls (&gt;120ms) and slow IPC calls (&gt;150ms) with active in-flight commands ({(() => {
                          void perfLogVersion;
                          return getPerfEvents().length;
                        })()} recorded).
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setPerfLogVersion((v) => v + 1)}
                      >
                        Refresh
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          const text = formatPerfLog();
                          if (navigator.clipboard?.writeText) {
                            void navigator.clipboard.writeText(text).then(() => {
                              setPerfCopied(true);
                              setTimeout(() => setPerfCopied(false), 1500);
                            });
                          }
                        }}
                      >
                        {perfCopied ? "Copied" : "Copy log"}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          clearPerfEvents();
                          setPerfLogVersion((v) => v + 1);
                        }}
                      >
                        Clear
                      </Button>
                    </div>
                  </div>
                  <pre className="rounded-md border border-border/60 bg-muted/30 p-2.5 text-[11px] font-mono text-muted-foreground whitespace-pre-wrap max-h-40 overflow-auto select-text">
                    {(() => {
                      void perfLogVersion;
                      return formatPerfLog();
                    })()}
                  </pre>
                </div>
              </div>
            )}
              </>
            )}
            </PanelErrorBoundary>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-border bg-card/40">
          <div className="flex items-center gap-2 min-w-0">
            {scopedFooterNote ? (
              <span className="hidden md:inline text-[11px] text-muted-foreground leading-snug">
                {scopedFooterNote}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-3">
            {activeTab === "automations" && automationsLoadState === "loading" ? (
              <span className="text-[11px] text-muted-foreground">
                {t("settings:automations.loading")}
              </span>
            ) : activeTab !== "shortcuts" &&
              activeTab !== "about" &&
              !(activeTab === "automations" && automationsLoadState === "error") ? (
              <span className="text-[11px] text-muted-foreground">
                {t("settings:footer.allChangesSaved")}
              </span>
            ) : null}
            <Button type="button" variant="secondary" size="sm" onClick={onClose}>
              {t("settings:footer.close")}
            </Button>
          </div>
        </div>
      </div>
      {showRemoteBrowserExePicker && (
        <RemotePathPickerModal
          mode="file"
          initialPath={browserConfig.executablePath}
          title="Select Browser Executable"
          onSelect={(picked) => {
            setShowRemoteBrowserExePicker(false);
            void patchBrowser({ executablePath: picked });
          }}
          onClose={() => setShowRemoteBrowserExePicker(false)}
        />
      )}
      {showCaptainPromptModal &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Customize Captain Prompt"
            className="fixed inset-0 z-[65] flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
            onClick={() => setShowCaptainPromptModal(false)}
          >
            <div
              className="w-full max-w-lg rounded-xl border border-border bg-card text-foreground shadow-2xl overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between px-4 py-3 border-b border-border">
                <div className="flex items-center gap-2">
                  <Compass className="h-4 w-4 text-primary" />
                  <h4 className="text-sm font-semibold">
                    Customize Captain Instructions
                  </h4>
                </div>
                <button
                  type="button"
                  aria-label="Close Captain prompt dialog"
                  onClick={() => setShowCaptainPromptModal(false)}
                  className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="p-4 space-y-2">
                <p className="text-xs text-muted-foreground">
                  Optional guidance appended to your Captain workflow preferences
                  (e.g., communication tone, preferred review criteria, or branch
                  naming conventions).
                </p>
                <textarea
                  aria-label="Captain custom instructions"
                  rows={6}
                  maxLength={8000}
                  value={captainPromptDraft}
                  onChange={(e) => setCaptainPromptDraft(e.target.value)}
                  placeholder="Example: Keep updates to 3 bullets max. Always use feat/ branch prefixes for new workstreams."
                  className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50 resize-y"
                />
              </div>
              <div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-border bg-card/60">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setCaptainPromptDraft("")}
                >
                  {t("settings:captain.resetToDefault")}
                </Button>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => setShowCaptainPromptModal(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      onUpdateSettings({
                        captainCustomInstructions: captainPromptDraft.trim(),
                      });
                      setShowCaptainPromptModal(false);
                    }}
                  >
                    Save Instructions
                  </Button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
