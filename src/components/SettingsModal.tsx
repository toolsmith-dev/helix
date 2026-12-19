import { useEffect, useState } from "react";
import {
  Bot,
  Brain,
  Download,
  Eye,
  EyeOff,
  GitBranch,
  Globe,
  Info,
  KeyRound,
  Keyboard,
  MessageSquare,
  Mic,
  Palette,
  RotateCcw,
  Server,
  Settings,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { isLocalBackend, isTauriEnv } from "../backend";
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
} from "../updater";
import {
  detectBrowserExecutable,
  getAppControlConfig,
  getAutostartEnabled,
  getBrowserConfig,
  getMemoryConfig,
  getQuickChatPermissionPolicy,
  getTerminalConfig,
  listAvailableShells,
  listHindsightBanks,
  ensureHindsightBank,
  pickExecutableFile,
  setAutostartEnabled,
  testMemoryConnection,
  updateAppControlConfig,
  updateBrowserConfig,
  updateMemoryConfig,
  updateQuickChatPermissionPolicy,
  updateTerminalConfig,
} from "../api";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type ContextTransferDefault,
} from "../settings";
import {
  DEFAULT_APPEARANCE,
  type AppearanceSettings,
  type CustomTheme,
  type CustomThemeId,
} from "../themes";
import type {
  BrowserConfig,
  DetectedShell,
  HindsightBank,
  MemoryConfig,
  MemoryHealth,
  PermissionPolicy,
  TerminalConfig,
  VoiceLiveConfig,
} from "../types";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import AgentConnectionPanel from "./AgentConnectionPanel";
import AgentSkillsPanel from "./AgentSkillsPanel";
import SecretsPanel from "./SecretsPanel";
import AppearanceSettingsPanel from "./AppearanceSettingsPanel";
import ChatMacrosSettingsPanel from "./ChatMacrosSettingsPanel";
import VoiceSettingsPanel from "./VoiceSettingsPanel";
import SourceControlSettingsPanel from "./sourceControl/SourceControlSettingsPanel";
import WorkerNodesPanel from "./WorkerNodesPanel";

export type SettingsTab =
  | "chat"
  | "macros"
  | "skills"
  | "voice"
  | "agents"
  | "worker_nodes"
  | "secrets"
  | "source_control"
  | "memory"
  | "browser"
  | "appearance"
  | "shortcuts"
  | "about";

interface SettingsModalProps {
  settings: AppSettings;
  appearance: AppearanceSettings;
  customThemes?: CustomTheme[];
  systemPrefersDark: boolean;
  initialTab?: SettingsTab;
  onAgentsChanged?: () => void;
  onVoiceLiveConfigChanged?: (config: VoiceLiveConfig) => void;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onResetSettings: () => void;
  onUpdateAppearance: (patch: Partial<AppearanceSettings>) => void;
  onResetAppearance: () => void;
  onSaveCustomTheme?: (theme: CustomTheme) => void;
  onDeleteCustomTheme?: (id: CustomThemeId) => void;
  onOpenMemoryExplorer?: () => void;
  availableUpdate?: UpdateInfo | null;
  isInstallingUpdate?: boolean;
  updateProgress?: number | null;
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

const SHORTCUTS: Array<{ keys: string; description: string; desktopOnly?: boolean }> = [
  { keys: "Ctrl+K", description: "Open command palette / search" },
  { keys: "Ctrl+,", description: "Open Settings" },
  { keys: "Enter", description: "Send message" },
  { keys: "Shift+Enter", description: "Insert new line in message" },
  { keys: "/", description: "Trigger slash command picker" },
  { keys: "@", description: "Mention workspace files" },
  { keys: "Ctrl+Shift+D", description: "Start / stop voice dictation", desktopOnly: true },
];

export default function SettingsModal({
  settings,
  appearance,
  customThemes = [],
  systemPrefersDark,
  initialTab = "chat",
  onAgentsChanged,
  onVoiceLiveConfigChanged,
  onUpdateSettings,
  onResetSettings,
  onUpdateAppearance,
  onResetAppearance,
  onSaveCustomTheme,
  onDeleteCustomTheme,
  onOpenMemoryExplorer,
  availableUpdate = null,
  isInstallingUpdate = false,
  updateProgress = null,
  updateError = null,
  onInstallUpdate,
  onUpdateFound,
  onClose,
}: SettingsModalProps) {
  const isDesktopApp = isTauriEnv();
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [perfLogVersion, setPerfLogVersion] = useState(0);
  const [perfCopied, setPerfCopied] = useState(false);
  const [showRemoteBrowserExePicker, setShowRemoteBrowserExePicker] =
    useState(false);
  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);
  const [memConfig, setMemConfig] = useState<MemoryConfig>({
    provider: "local",
    retrievalMode: "mcp",
    autoRetain: false,
    maxRecallItems: 5,
    hindsightBaseUrl: "http://localhost:8888",
    hindsightApiKey: "",
    hindsightDefaultBank: "helix-global",
  });
  const [memHealth, setMemHealth] = useState<MemoryHealth | null>(null);
  const [isTestingMem, setIsTestingMem] = useState(false);
  const [showHindsightKey, setShowHindsightKey] = useState(false);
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
  const [autostartEnabled, setAutostartEnabledState] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [upToDateMessage, setUpToDateMessage] = useState<string | null>(null);
  const [foundUpdate, setFoundUpdate] = useState<UpdateInfo | null>(null);
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [localUpdateProgress, setLocalUpdateProgress] = useState<number | null>(
    null,
  );
  const [localUpdateError, setLocalUpdateError] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState<string>(FALLBACK_APP_VERSION);

  const effectiveUpdate = foundUpdate ?? availableUpdate ?? null;
  const effectiveInstalling = installingUpdate || Boolean(isInstallingUpdate);
  const effectiveProgress = isInstallingUpdate
    ? updateProgress
    : localUpdateProgress;
  const effectiveUpdateError = updateError ?? localUpdateError;

  const scopedFooterNote =
    activeTab === "agents"
      ? "Agent connections are saved automatically"
      : activeTab === "skills"
        ? "Skills are stored as SKILL.md files on disk"
        : activeTab === "worker_nodes"
          ? "Worker nodes are saved automatically"
          : activeTab === "secrets"
            ? "Vault secrets are managed independently"
          : activeTab === "memory" || activeTab === "browser"
            ? "Changes apply immediately"
            : null;

  // Scoped reset: each preference tab renders its own reset section with
  // inline confirmation, and disables the button once that tab equals defaults.
  const [confirmingResetTab, setConfirmingResetTab] = useState<
    "chat" | "appearance" | null
  >(null);
  const appearanceAtDefaults = (
    Object.keys(DEFAULT_APPEARANCE) as Array<keyof AppearanceSettings>
  ).every((key) => appearance[key] === DEFAULT_APPEARANCE[key]);
  const chatSettingsAtDefaults = (
    Object.keys(DEFAULT_SETTINGS) as Array<keyof AppSettings>
  ).every((key) => settings[key] === DEFAULT_SETTINGS[key]);

  useEffect(() => {
    setConfirmingResetTab(null);
  }, [activeTab]);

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
    getMemoryConfig()
      .then((cfg) => {
        if (!cancelled && cfg) setMemConfig(cfg);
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
        if (!cancelled && cfg) setAppControlEnabled(Boolean(cfg.enabled));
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

  const patchAppControlEnabled = async (enabled: boolean) => {
    setAppControlEnabled(enabled);
    try {
      const saved = await updateAppControlConfig({ enabled });
      if (saved && typeof saved.enabled === "boolean") {
        setAppControlEnabled(saved.enabled);
      }
    } catch {
      // ignore in mocked/test environments
    }
  };

  const patchMemory = async (patch: Partial<MemoryConfig>) => {
    const next = { ...memConfig, ...patch };
    setMemConfig(next);
    setMemHealth(null);
    try {
      await updateMemoryConfig(next);
    } catch {
      // ignore in mocked/test environments
    }
  };

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof MessageSquare }> = [
    { id: "chat", label: "Chat", icon: MessageSquare },
    { id: "macros", label: "Macros", icon: Zap },
    { id: "skills", label: "Skills", icon: Sparkles },
    { id: "voice", label: "Voice", icon: Mic },
    { id: "agents", label: "ACP Agents", icon: Bot },
    { id: "worker_nodes", label: "Worker Nodes", icon: Server },
    { id: "secrets", label: "Secrets", icon: KeyRound },
    { id: "source_control", label: "Source Control", icon: GitBranch },
    { id: "memory", label: "Memory", icon: Brain },
    { id: "browser", label: "Browser", icon: Globe },
    { id: "appearance", label: "Appearance", icon: Palette },
    { id: "shortcuts", label: "Shortcuts", icon: Keyboard },
    { id: "about", label: "About", icon: Info },
  ];

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
    >
      <div className="w-full max-w-3xl h-[92dvh] sm:h-[620px] max-h-[92dvh] sm:max-h-[88dvh] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card/60">
          <div className="flex items-center gap-2">
            <Settings className="h-4 w-4 text-primary" />
            <h2 className="text-sm font-semibold">Settings</h2>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close settings"
            onClick={onClose}
            className="h-9 w-9 sm:h-7 sm:w-7"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex flex-1 min-h-0 flex-col sm:flex-row">
          <nav
            role="tablist"
            aria-label="Settings sections"
            className="w-full sm:w-44 shrink-0 border-b sm:border-b-0 sm:border-r border-border bg-muted/20 p-2 flex sm:flex-col gap-1 overflow-x-auto no-scrollbar sm:overflow-visible whitespace-nowrap"
          >
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const selected = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setActiveTab(tab.id)}
                  className={cn(
                    "flex items-center gap-2 px-3 py-2 rounded-md text-xs font-medium transition-colors text-left cursor-pointer border-b-2 sm:border-b-0 sm:border-l-2 shrink-0",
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
          </nav>

          <div className="flex-1 overflow-auto p-4 space-y-3">
            {activeTab === "agents" && (
              <AgentConnectionPanel
                embedded
                onAgentsChanged={onAgentsChanged}
              />
            )}
            {activeTab === "worker_nodes" && <WorkerNodesPanel />}
            {activeTab === "secrets" && <SecretsPanel />}
            {activeTab === "source_control" && <SourceControlSettingsPanel />}
            {activeTab === "macros" && <ChatMacrosSettingsPanel />}
            {activeTab === "skills" && <AgentSkillsPanel mode="global" />}
            {activeTab === "voice" && (
              <VoiceSettingsPanel
                onVoiceLiveConfigChanged={onVoiceLiveConfigChanged}
              />
            )}
            {activeTab === "chat" && (
              <div className="space-y-2.5">
                <div className="mb-1">
                  <h3 className="text-sm font-semibold">Chat Window</h3>
                  <p className="text-xs text-muted-foreground">
                    Customize what is displayed in chat sessions.
                  </p>
                </div>

                <div className="border-t border-border/60 divide-y divide-border/60">
                <ToggleRow
                  id="setting-show-thinking"
                  label="Show thinking process"
                  description="Display collapsible agent reasoning blocks while streaming."
                  checked={settings.showThinking}
                  onChange={(v) => onUpdateSettings({ showThinking: v })}
                />
                <ToggleRow
                  id="setting-show-tool-calls"
                  label="Show tool call feedback"
                  description="Display tool call cards during turns and in chat history."
                  checked={settings.showToolCalls}
                  onChange={(v) => onUpdateSettings({ showToolCalls: v })}
                />
                <ToggleRow
                  id="setting-show-file-diffs"
                  label="Show file diffs"
                  description="Display per-turn Files changed cards and diff review (works in git repos and plain folders)."
                  checked={settings.showFileDiffs}
                  onChange={(v) => onUpdateSettings({ showFileDiffs: v })}
                />
                <ToggleRow
                  id="setting-expand-file-diffs"
                  label="Expand file diffs by default"
                  description="Automatically expand file change lists instead of starting collapsed."
                  checked={settings.expandFileDiffsByDefault}
                  disabled={!settings.showFileDiffs}
                  onChange={(v) =>
                    onUpdateSettings({ expandFileDiffsByDefault: v })
                  }
                />
                <ToggleRow
                  id="setting-auto-scroll"
                  label="Auto-scroll chat"
                  description="Scroll to the latest message automatically as responses stream."
                  checked={settings.autoScrollChat}
                  onChange={(v) => onUpdateSettings({ autoScrollChat: v })}
                />
                <ToggleRow
                  id="setting-compact-messages"
                  label="Compact chat density"
                  description="Use tighter padding and spacing in chat windows (useful for tiled layouts)."
                  checked={settings.compactMessages}
                  onChange={(v) => onUpdateSettings({ compactMessages: v })}
                />
                <ToggleRow
                  id="setting-remember-open-sessions"
                  label="Remember open sessions"
                  description="Reopen your previously open chat tabs, tiled layout, and active session when launching Helix."
                  checked={settings.rememberOpenSessions}
                  onChange={(v) =>
                    onUpdateSettings({ rememberOpenSessions: v })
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
                  <ToggleRow
                    id="setting-app-control-enabled"
                    label="Allow AI agents to control app shell"
                    description="Expose helix-app tools so agents can change theme, toggle panels, open files, switch views, and adjust chat settings. Disabling blocks tool calls immediately; enabling applies to new or reconnected sessions."
                    checked={appControlEnabled}
                    onChange={(v) => void patchAppControlEnabled(v)}
                  />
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

                <div className="pt-3 border-t border-border/60 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold">Reset Chat Settings</h3>
                    <p className="text-xs text-muted-foreground">
                      Restore chat display toggles and session behavior to defaults. Other tabs are not affected.
                    </p>
                  </div>
                  {confirmingResetTab === "chat" && !chatSettingsAtDefaults ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-muted-foreground">
                        Reset chat settings?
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
                        Confirm reset
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmingResetTab(null)}
                      >
                        Cancel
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
                      Reset chat settings
                    </Button>
                  )}
                </div>
              </div>
            )}

            {activeTab === "memory" && (
              <div className="space-y-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold">Memory Provider</h3>
                    <p className="text-xs text-muted-foreground">
                      Choose how Helix stores and recalls cross-session memory.
                    </p>
                  </div>
                  {onOpenMemoryExplorer && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={onOpenMemoryExplorer}
                    >
                      Open Memory Explorer
                    </Button>
                  )}
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="memory-provider-select"
                    className="block font-medium"
                  >
                    Active Provider
                  </label>
                  <SearchableConfigSelect
                    id="memory-provider-select"
                    ariaLabel="Active Provider"
                    optionName="Active Provider"
                    choices={[
                      { value: "local", name: "Local SQLite (built-in)" },
                      { value: "hindsight", name: "Hindsight (Vectorize)" },
                      { value: "none", name: "Disabled" },
                    ]}
                    value={memConfig.provider}
                    variant="compact"
                    triggerClassName="h-8 px-2.5 rounded-md text-xs"
                    onChange={(val) => void patchMemory({ provider: val })}
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="memory-retrieval-select"
                    className="block font-medium"
                  >
                    Retrieval Mode
                  </label>
                  <SearchableConfigSelect
                    id="memory-retrieval-select"
                    ariaLabel="Retrieval Mode"
                    optionName="Retrieval Mode"
                    choices={[
                      {
                        value: "mcp",
                        name: "On-demand via MCP tools (Recommended)",
                      },
                      { value: "auto_recall", name: "Top-K Auto-Recall" },
                      { value: "both", name: "Both (MCP + Auto-Recall)" },
                      { value: "manual", name: "Manual only" },
                    ]}
                    value={memConfig.retrievalMode}
                    variant="compact"
                    triggerClassName="h-8 px-2.5 rounded-md text-xs"
                    onChange={(val) => void patchMemory({ retrievalMode: val })}
                  />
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
                          void patchMemory({ hindsightBaseUrl: e.target.value })
                        }
                        placeholder="http://localhost:8888"
                        className="h-8 text-xs font-mono"
                      />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <label className="block font-medium">
                          API Key (optional)
                        </label>
                        <div className="relative">
                          <Input
                            type={showHindsightKey ? "text" : "password"}
                            aria-label="Hindsight API Key"
                            value={memConfig.hindsightApiKey}
                            onChange={(e) =>
                              void patchMemory({
                                hindsightApiKey: e.target.value,
                              })
                            }
                            className="h-8 text-xs font-mono pr-8"
                          />
                          <button
                            type="button"
                            aria-label={
                              showHindsightKey
                                ? "Hide Hindsight API Key"
                                : "Show Hindsight API Key"
                            }
                            title={showHindsightKey ? "Hide key" : "Show key"}
                            onClick={() => setShowHindsightKey((v) => !v)}
                            className="absolute right-1 top-1/2 -translate-y-1/2 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors cursor-pointer"
                          >
                            {showHindsightKey ? (
                              <EyeOff className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                      <div className="space-y-1">
                        <label className="block font-medium">
                          Default Bank ID
                        </label>
                        <Input
                          aria-label="Default Bank ID"
                          value={memConfig.hindsightDefaultBank}
                          onChange={(e) =>
                            void patchMemory({
                              hindsightDefaultBank: e.target.value,
                            })
                          }
                          placeholder="helix-global"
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
                  </div>
                )}

                <div className="border-t border-border/60">
                <ToggleRow
                  id="setting-auto-retain"
                  label="Auto-retain completed turns"
                  description="Automatically save a concise summary of each finished turn to memory."
                  checked={memConfig.autoRetain}
                  onChange={(v) => void patchMemory({ autoRetain: v })}
                />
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
                        await updateMemoryConfig(memConfig);
                        const h = await testMemoryConnection();
                        setMemHealth(h);
                        if (memConfig.provider === "hindsight" && h.ok) {
                          listHindsightBanks(
                            memConfig.hindsightBaseUrl,
                            memConfig.hindsightApiKey,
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
                          provider: memConfig.provider,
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
                  <h3 className="text-sm font-semibold">Integrated Browser</h3>
                  <p className="text-xs text-muted-foreground">
                    Uses your installed Edge/Chrome/Chromium via CDP (no bundled browser binary).
                  </p>
                </div>
                <div className="border-t border-border/60 divide-y divide-border/60">
                <ToggleRow
                  id="setting-browser-auto-open"
                  label="Auto-open Browser panel"
                  description="Automatically open the right-hand Browser panel when an agent browses."
                  checked={settings.autoOpenBrowserPanel}
                  onChange={(v) => onUpdateSettings({ autoOpenBrowserPanel: v })}
                />
                <ToggleRow
                  id="setting-browser-enabled"
                  label="Enable Browser MCP tools"
                  description="Expose helix-browser tools to ACP agents in new sessions."
                  checked={browserConfig.enabled}
                  onChange={(v) => void patchBrowser({ enabled: v })}
                />
                <ToggleRow
                  id="setting-browser-headless"
                  label="Headless mode"
                  description="Run browser in the background and stream viewport screenshots into the Browser tab."
                  checked={browserConfig.headless}
                  onChange={(v) => void patchBrowser({ headless: v })}
                />
                </div>
                <div className="space-y-1.5 border-t border-border/60 pt-3">
                  <label
                    htmlFor="browser-exe-path"
                    className="block text-xs font-medium text-foreground"
                  >
                    Browser executable path (optional)
                  </label>
                  <div className="flex gap-1.5">
                    <Input
                      id="browser-exe-path"
                      aria-label="Browser executable path"
                      value={browserConfig.executablePath}
                      onChange={(e) =>
                        void patchBrowser({ executablePath: e.target.value })
                      }
                      placeholder={detectedBrowser || "Auto-detect Edge/Chrome"}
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
                      Browse
                    </Button>
                  </div>
                  {detectedBrowser && (
                    <p className="text-[11px] text-muted-foreground truncate">
                      Auto-detected: {detectedBrowser}
                    </p>
                  )}
                </div>
                <div className="space-y-1.5 border-t border-border/60 pt-3">
                  <label
                    htmlFor="browser-allowed-domains"
                    className="block text-xs font-medium text-foreground"
                  >
                    Allowed domains (optional, comma-separated)
                  </label>
                  <Input
                    id="browser-allowed-domains"
                    aria-label="Allowed domains"
                    value={browserConfig.allowedDomains.join(", ")}
                    onChange={(e) =>
                      void patchBrowser({
                        allowedDomains: e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean),
                      })
                    }
                    placeholder="Leave empty to allow all http/https sites"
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
                <div className="pt-3 border-t border-border/60 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold">Reset Appearance</h3>
                    <p className="text-xs text-muted-foreground">
                      Restore color mode, theme preset, accent color, font size, and corner radius to defaults.
                    </p>
                  </div>
                  {confirmingResetTab === "appearance" && !appearanceAtDefaults ? (
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-muted-foreground">
                        Reset appearance?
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
                        Confirm reset
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setConfirmingResetTab(null)}
                      >
                        Cancel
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
                      Reset appearance
                    </Button>
                  )}
                </div>
              </div>
            )}

            {activeTab === "shortcuts" && (
              <div className="space-y-2.5">
                <div className="mb-1">
                  <h3 className="text-sm font-semibold">Keyboard Shortcuts</h3>
                  <p className="text-xs text-muted-foreground">
                    Quick navigation and editing shortcuts.
                  </p>
                </div>
                <div className="border-t border-border/60 divide-y divide-border/60">
                  {SHORTCUTS.filter((item) => !item.desktopOnly || isDesktopApp).map((item) => (
                    <div
                      key={item.keys}
                      className="flex items-center justify-between gap-3 py-2.5 text-xs"
                    >
                      <span className="text-foreground">{item.description}</span>
                      <kbd className="px-2 py-0.5 rounded border border-border bg-muted font-mono text-[11px] text-muted-foreground shrink-0">
                        {item.keys}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {activeTab === "about" && (
              <div className="space-y-3">
                <div className="mb-1">
                  <h3 className="text-sm font-semibold">About</h3>
                  <p className="text-xs text-muted-foreground">
                    Application version, environment, and software updates.
                  </p>
                </div>

                <div className="border-t border-border/60 divide-y divide-border/60">
                  <div className="flex items-center justify-between gap-3 py-2.5 text-xs">
                    <span className="text-muted-foreground">Application</span>
                    <span className="font-medium text-foreground">Helix</span>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2.5 text-xs">
                    <span className="text-muted-foreground">Version</span>
                    <span className="font-mono font-medium text-foreground">
                      v{appVersion}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2.5 text-xs">
                    <span className="text-muted-foreground">Environment</span>
                    <span className="text-foreground">
                      {isTauriEnv() ? "Desktop (Tauri)" : "Web"}
                    </span>
                  </div>
                </div>

                <div className="border-t border-border/60 pt-4 space-y-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <p className="text-sm font-medium text-foreground">
                        Updates
                      </p>
                      {isTauriEnv() ? (
                        <p className="text-xs text-muted-foreground">
                          {effectiveUpdate
                            ? `Helix v${effectiveUpdate.version} is available.`
                            : upToDateMessage ??
                              "Helix checks for updates automatically on startup and asks before installing."}
                        </p>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          Automatic updates are available in the desktop app.
                        </p>
                      )}
                    </div>
                    {isTauriEnv() && (
                      effectiveUpdate ? (
                        <Button
                          type="button"
                          size="sm"
                          disabled={effectiveInstalling}
                          onClick={() => {
                            if (onInstallUpdate && availableUpdate) {
                              onInstallUpdate();
                              return;
                            }
                            setInstallingUpdate(true);
                            setLocalUpdateError(null);
                            setLocalUpdateProgress(null);
                            effectiveUpdate
                              .install((pct) => setLocalUpdateProgress(pct))
                              .catch((err) => {
                                setLocalUpdateError(String(err));
                                setInstallingUpdate(false);
                              });
                          }}
                        >
                          <Download className="h-3.5 w-3.5" />
                          {effectiveInstalling
                            ? effectiveProgress != null
                              ? `Updating… ${effectiveProgress}%`
                              : "Updating…"
                            : "Update & Restart"}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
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
                                  setUpToDateMessage("You're up to date");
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
                                    ? `Update check failed: ${detail.trim()}`
                                    : "Update check failed",
                                );
                              })
                              .finally(() => setCheckingUpdate(false));
                          }}
                        >
                          <Download className="h-3.5 w-3.5" />
                          {checkingUpdate ? "Checking…" : "Check for updates"}
                        </Button>
                      )
                    )}
                  </div>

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

                <div className="border-t border-border/60 pt-4 space-y-2.5">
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
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 px-4 py-3 border-t border-border bg-card/40">
          <div className="flex items-center gap-2 min-w-0">
            {scopedFooterNote ? (
              <span className="text-[11px] text-muted-foreground truncate">
                {scopedFooterNote}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-3">
            {activeTab !== "shortcuts" && activeTab !== "about" && (
              <span className="text-[11px] text-muted-foreground">
                All changes saved
              </span>
            )}
            <Button type="button" variant="secondary" size="sm" onClick={onClose}>
              Close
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
    </div>
  );
}
