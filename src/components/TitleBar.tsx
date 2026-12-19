import { useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  AudioLines,
  Check,
  ChevronDown,
  Columns2,
  Download,
  FolderPlus,
  LayoutGrid,
  Loader2,
  LogOut,
  MessageSquarePlus,
  MicOff,
  Minus,
  Moon,
  RefreshCw,
  Search,
  Server,
  Settings,
  Square,
  Sun,
  X,
} from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriEnv } from "../backend";
import {
  FALLBACK_APP_VERSION,
  getAppVersion,
  type UpdateInfo,
} from "../updater";
import { formatShortcut } from "../utils/platform";
import { useWindowMaximized } from "../utils/useWindowMaximized";
import { Button } from "./ui/button";
import { WindowMaximizeIcon } from "./WindowMaximizeIcon";
import type { VoiceLiveState } from "../voiceLive/types";

export type LayoutMode = "single" | "split" | "grid";

interface TitleBarProps {
  showWorkspaceControls?: boolean;
  layoutMode?: LayoutMode;
  onChangeLayoutMode?: (mode: LayoutMode) => void;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  onOpenCommandPalette?: () => void;
  onNewQuickChat?: () => void;
  onNewProject?: () => void;
  onOpenSettings?: () => void;
  onOpenBackends?: () => void;
  activeBackendLabel?: string;
  darkMode?: boolean;
  onToggleDarkMode?: () => void;
  availableUpdate?: UpdateInfo | null;
  isInstallingUpdate?: boolean;
  updateProgress?: number | null;
  onInstallUpdate?: () => void;
  onCheckForUpdates?: () => Promise<UpdateInfo | null>;
  onQuitApp?: () => void;
  canInstallPwa?: boolean;
  onInstallPwa?: () => void;
  voiceLiveEnabled?: boolean;
  voiceLiveState?: VoiceLiveState;
  voiceLiveMuted?: boolean;
  onToggleVoiceLive?: () => void;
}

function SidebarToggleIcon({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="h-4 w-4"
      data-sidebar-icon-state={open ? "open" : "closed"}
    >
      <path
        d="M5 3h4v18H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"
        fill="currentColor"
        stroke="none"
        className={
          open
            ? "opacity-100 transition-opacity duration-200 motion-reduce:transition-none"
            : "opacity-0 transition-opacity duration-200 motion-reduce:transition-none"
        }
      />
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="M9 3v18" />
    </svg>
  );
}

export default function TitleBar({
  showWorkspaceControls = true,
  layoutMode = "single",
  onChangeLayoutMode,
  sidebarOpen = false,
  onToggleSidebar,
  onOpenCommandPalette,
  onNewQuickChat,
  onNewProject,
  onOpenSettings,
  onOpenBackends,
  activeBackendLabel,
  darkMode = true,
  onToggleDarkMode,
  availableUpdate = null,
  isInstallingUpdate = false,
  updateProgress = null,
  onInstallUpdate,
  onCheckForUpdates,
  onQuitApp,
  canInstallPwa = false,
  onInstallPwa,
  voiceLiveEnabled = true,
  voiceLiveState = "idle",
  voiceLiveMuted = false,
  onToggleVoiceLive,
}: TitleBarProps) {
  const isTauri = isTauriEnv();
  const paletteShortcut = formatShortcut("K");
  const newChatShortcut = formatShortcut("N");
  const settingsShortcut = formatShortcut(",");
  const [isMaximizeHovered, setIsMaximizeHovered] = useState(false);
  const { isMaximized, syncMaximized } = useWindowMaximized(isTauri);
  const [menuOpen, setMenuOpen] = useState(false);
  const [appVersion, setAppVersion] = useState<string>(FALLBACK_APP_VERSION);
  const [updateCheckStatus, setUpdateCheckStatus] = useState<
    "idle" | "checking" | "up_to_date" | "error"
  >("idle");
  const menuContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let active = true;
    void getAppVersion().then((v) => {
      if (active && v) setAppVersion(v);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        menuContainerRef.current &&
        !menuContainerRef.current.contains(e.target as Node)
      ) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const runMenuAction = (fn?: () => void) => {
    setMenuOpen(false);
    fn?.();
  };

  const handleCheckUpdatesClick = async () => {
    if (availableUpdate && onInstallUpdate) {
      setMenuOpen(false);
      onInstallUpdate();
      return;
    }
    if (!onCheckForUpdates || updateCheckStatus === "checking") return;
    setUpdateCheckStatus("checking");
    try {
      const found = await onCheckForUpdates();
      setUpdateCheckStatus(found ? "idle" : "up_to_date");
    } catch {
      setUpdateCheckStatus("error");
    }
  };

  const hasQuickActions =
    showWorkspaceControls && Boolean(onNewQuickChat || onNewProject);
  const hasSettingsActions = Boolean(
    onOpenSettings || onOpenBackends || onToggleDarkMode,
  );

  useEffect(() => {
    if (!isTauri) return;
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    const register = async () => {
      try {
        const uEnter = await listen("tauri-snap://snap/mouseenter", () => {
          if (!disposed) setIsMaximizeHovered(true);
        });
        const uLeave = await listen("tauri-snap://snap/mouseleave", () => {
          if (!disposed) setIsMaximizeHovered(false);
        });
        if (disposed) {
          uEnter();
          uLeave();
        } else {
          unlisteners.push(uEnter, uLeave);
        }
      } catch {
        // ignore in non-Tauri / test environments
      }
    };
    void register();
    return () => {
      disposed = true;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [isTauri]);

  const runWindowAction = (action: "minimize" | "maximize" | "close") => {
    try {
      const win = getCurrentWindow();
      if (action === "minimize") {
        void win.minimize();
      } else if (action === "maximize") {
        void Promise.resolve(win.toggleMaximize()).finally(() => {
          void syncMaximized();
        });
      } else {
        void win.close();
      }
    } catch {
      // ignore in non-Tauri / test environments
    }
  };

  return (
    <div
      data-tauri-drag-region="deep"
      className="sticky top-0 z-30 h-11 md:h-10 px-2 border-b border-border bg-card/95 backdrop-blur-sm flex items-center justify-between md:grid md:grid-cols-[minmax(max-content,1fr)_minmax(0,28rem)_minmax(max-content,1fr)] gap-2 md:gap-3 shrink-0 select-none"
    >
      <div className="flex items-center gap-1 md:gap-1.5 shrink-0 md:justify-self-start">
        <div ref={menuContainerRef} className="relative flex items-center">
          <button
            type="button"
            aria-label="Helix menu"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title="Helix"
            onClick={() => {
              setUpdateCheckStatus("idle");
              setMenuOpen((v) => !v);
            }}
            className={`h-9 md:h-7 px-1.5 rounded-md inline-flex items-center gap-1 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              menuOpen
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <img
              src="/icon-192.png"
              alt="Helix"
              draggable={false}
              className="h-5 w-5 object-contain"
            />
            <ChevronDown
              className={`h-3 w-3 transition-transform duration-150 ${
                menuOpen ? "rotate-180" : ""
              }`}
            />
          </button>

          {menuOpen && (
            <div
              role="menu"
              aria-label="Helix menu"
              className="absolute left-0 top-full mt-1.5 w-60 rounded-xl border border-border bg-popover text-popover-foreground shadow-xl py-1.5 text-xs z-50"
            >
              {hasQuickActions && (
                <>
                  {onNewQuickChat && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => runMenuAction(onNewQuickChat)}
                      className="w-full flex items-center justify-between gap-3 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        <MessageSquarePlus className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>New Quick Chat</span>
                      </span>
                      <span className="text-[10px] font-mono text-muted-foreground">
                        {newChatShortcut}
                      </span>
                    </button>
                  )}
                  {onNewProject && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => runMenuAction(onNewProject)}
                      className="w-full flex items-center justify-between gap-3 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        <FolderPlus className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>New Project</span>
                      </span>
                    </button>
                  )}
                  <div className="my-1 border-t border-border/70" />
                </>
              )}

              {hasSettingsActions && (
                <>
                  {onOpenSettings && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => runMenuAction(onOpenSettings)}
                      className="w-full flex items-center justify-between gap-3 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        <Settings className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>Settings…</span>
                      </span>
                      <span className="text-[10px] font-mono text-muted-foreground">
                        {settingsShortcut}
                      </span>
                    </button>
                  )}
                  {onOpenBackends && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => runMenuAction(onOpenBackends)}
                      className="w-full flex items-center justify-between gap-3 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        <Server className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>Servers</span>
                      </span>
                      {activeBackendLabel && (
                        <span className="text-[10px] text-muted-foreground truncate max-w-[90px]">
                          {activeBackendLabel}
                        </span>
                      )}
                    </button>
                  )}
                  {onToggleDarkMode && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => runMenuAction(onToggleDarkMode)}
                      className="w-full flex items-center justify-between gap-3 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        {darkMode ? (
                          <Sun className="h-3.5 w-3.5 text-muted-foreground" />
                        ) : (
                          <Moon className="h-3.5 w-3.5 text-muted-foreground" />
                        )}
                        <span>{darkMode ? "Light Mode" : "Dark Mode"}</span>
                      </span>
                    </button>
                  )}
                  <div className="my-1 border-t border-border/70" />
                </>
              )}

              <div className="px-3 py-1 text-[11px] text-muted-foreground select-text">
                Version {appVersion}
              </div>

              {isTauri && (onCheckForUpdates || availableUpdate) && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={
                    updateCheckStatus === "checking" || isInstallingUpdate
                  }
                  onClick={() => void handleCheckUpdatesClick()}
                  className="w-full flex items-center justify-between gap-3 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground disabled:opacity-60 transition-colors text-left cursor-pointer"
                >
                  <span className="inline-flex items-center gap-2">
                    {availableUpdate ? (
                      <Download className="h-3.5 w-3.5 text-primary" />
                    ) : updateCheckStatus === "up_to_date" ? (
                      <Check className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <RefreshCw
                        className={`h-3.5 w-3.5 text-muted-foreground ${
                          updateCheckStatus === "checking" ? "animate-spin" : ""
                        }`}
                      />
                    )}
                    <span>
                      {availableUpdate
                        ? isInstallingUpdate
                          ? updateProgress != null
                            ? `Updating… ${updateProgress}%`
                            : "Updating…"
                          : `Install Update v${availableUpdate.version}`
                        : updateCheckStatus === "checking"
                          ? "Checking for Updates…"
                          : updateCheckStatus === "up_to_date"
                            ? "Up to date"
                            : updateCheckStatus === "error"
                              ? "Update check failed"
                              : "Check for Updates"}
                    </span>
                  </span>
                </button>
              )}

              {isTauri && onQuitApp && (
                <>
                  <div className="my-1 border-t border-border/70" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => runMenuAction(onQuitApp)}
                    className="w-full flex items-center justify-between gap-3 px-3 py-1.5 hover:bg-accent hover:text-accent-foreground transition-colors text-left cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-2">
                      <LogOut className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>Quit Helix</span>
                    </span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {showWorkspaceControls && onToggleSidebar && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="Toggle sidebar"
            aria-pressed={sidebarOpen}
            title={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
            onClick={onToggleSidebar}
            className="h-9 w-9 md:h-7 md:w-7 text-muted-foreground hover:text-foreground"
          >
            <SidebarToggleIcon open={sidebarOpen} />
          </Button>
        )}
      </div>

      <div className="flex-1 md:flex-none md:w-full self-stretch flex items-center justify-center min-w-0">
        {showWorkspaceControls && onOpenCommandPalette && (
          <button
            type="button"
            aria-label="Command palette"
            title={`Search projects, chats, or commands (${paletteShortcut})`}
            onClick={onOpenCommandPalette}
            className="w-full max-w-md h-9 md:h-7 px-2.5 md:px-3 rounded-md border border-border/80 bg-muted/50 hover:bg-muted text-xs text-muted-foreground hover:text-foreground flex items-center justify-between gap-2 transition-colors min-w-0"
          >
            <span className="flex items-center gap-2 min-w-0 truncate">
              <Search className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate sm:hidden">Search…</span>
              <span className="truncate hidden sm:inline">
                Search projects, chats, or commands…
              </span>
            </span>
            <kbd className="hidden sm:inline-block text-[10px] px-1.5 py-0.5 rounded border border-border bg-background/70 text-muted-foreground shrink-0">
              {paletteShortcut}
            </kbd>
          </button>
        )}
      </div>

      <div className="flex items-center gap-1 shrink-0 md:justify-self-end">
        {!isTauri && canInstallPwa && onInstallPwa && (
          <button
            type="button"
            aria-label="Install Helix app"
            title="Install Helix as an app"
            onClick={onInstallPwa}
            className="h-9 md:h-7 px-2.5 rounded-md border border-border/80 bg-muted/40 hover:bg-accent text-muted-foreground hover:text-foreground text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <Download className="h-3.5 w-3.5 shrink-0" />
            <span>Install</span>
          </button>
        )}
        {availableUpdate && onInstallUpdate && (
          <button
            type="button"
            aria-label={`Install update v${availableUpdate.version}`}
            title={`Helix v${availableUpdate.version} is available — click to install and restart`}
            disabled={isInstallingUpdate}
            onClick={onInstallUpdate}
            className="h-7 px-2.5 rounded-md border border-primary/40 bg-primary/15 hover:bg-primary/25 text-primary text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {!isInstallingUpdate && (
              <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse shrink-0" />
            )}
            <Download className="h-3.5 w-3.5 shrink-0" />
            <span>
              {isInstallingUpdate
                ? updateProgress != null
                  ? `Updating… ${updateProgress}%`
                  : "Updating…"
                : `Update v${availableUpdate.version}`}
            </span>
          </button>
        )}
        {showWorkspaceControls && voiceLiveEnabled && onToggleVoiceLive && (() => {
          const isVoiceActive =
            voiceLiveState === "connecting" ||
            voiceLiveState === "listening" ||
            voiceLiveState === "speaking";
          const isVoiceSleeping = voiceLiveState === "sleeping";
          const isVoiceError = voiceLiveState === "error";
          const voiceTitle =
            voiceLiveState === "connecting"
              ? "Live Voice: Connecting… (click to stop)"
              : voiceLiveState === "listening"
                ? voiceLiveMuted
                  ? "Live Voice: Muted (click to stop)"
                  : "Live Voice: Listening (click to stop)"
                : voiceLiveState === "speaking"
                  ? "Live Voice: Speaking (click to stop)"
                  : isVoiceSleeping
                    ? "Live Voice: Sleeping (click to wake)"
                    : isVoiceError
                      ? "Live Voice: Error (click to retry)"
                      : "Start Live Voice Controller";
          const voiceLabel =
            voiceLiveState === "connecting"
              ? "Connecting"
              : voiceLiveState === "speaking"
                ? "Speaking"
                : voiceLiveState === "listening"
                  ? voiceLiveMuted
                    ? "Muted"
                    : "Live"
                  : isVoiceSleeping
                    ? "Sleeping"
                    : isVoiceError
                      ? "Error"
                      : "Live";

          return (
            <button
              type="button"
              aria-label="Toggle Live Voice"
              aria-pressed={isVoiceActive}
              data-voice-live-state={voiceLiveState}
              title={voiceTitle}
              onClick={onToggleVoiceLive}
              className={`h-9 md:h-7 px-2 rounded-md border text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                isVoiceError
                  ? "border-destructive/40 bg-destructive/15 text-destructive hover:bg-destructive/25"
                  : voiceLiveState === "speaking"
                    ? "border-primary/40 bg-primary/15 text-primary hover:bg-primary/25"
                    : voiceLiveState === "listening"
                      ? voiceLiveMuted
                        ? "border-border bg-muted/60 text-muted-foreground hover:bg-accent hover:text-foreground"
                        : "border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/25"
                      : voiceLiveState === "connecting"
                        ? "border-primary/30 bg-primary/10 text-primary"
                        : isVoiceSleeping
                          ? "border-border/80 bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground"
                          : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              {voiceLiveState === "connecting" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
              ) : isVoiceError ? (
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              ) : isVoiceSleeping ? (
                <Moon className="h-3.5 w-3.5 shrink-0" />
              ) : voiceLiveState === "listening" && voiceLiveMuted ? (
                <MicOff className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <>
                  {voiceLiveState === "listening" && (
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                  )}
                  <AudioLines
                    className={`h-3.5 w-3.5 shrink-0 ${
                      voiceLiveState === "speaking" ? "animate-pulse" : ""
                    }`}
                  />
                </>
              )}
              <span className="hidden sm:inline">{voiceLabel}</span>
            </button>
          );
        })()}
        {showWorkspaceControls && onChangeLayoutMode && (
          <div className="hidden md:flex items-center gap-0.5">
            <Button
              variant={layoutMode === "single" ? "secondary" : "ghost"}
              size="xs"
              aria-label="Single view"
              title="Single view"
              onClick={() => onChangeLayoutMode("single")}
              className="h-7 w-7 p-0"
            >
              <Square className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant={layoutMode === "split" ? "secondary" : "ghost"}
              size="xs"
              aria-label="Split view"
              title="Split view (2 tiles)"
              onClick={() => onChangeLayoutMode("split")}
              className="h-7 w-7 p-0"
            >
              <Columns2 className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant={layoutMode === "grid" ? "secondary" : "ghost"}
              size="xs"
              aria-label="Grid view"
              title="Grid view (up to 4 tiles)"
              onClick={() => onChangeLayoutMode("grid")}
              className="h-7 w-7 p-0"
            >
              <LayoutGrid className="h-3.5 w-3.5" />
            </Button>
          </div>
        )}

        {isTauri && (
          <div className="flex items-center gap-0.5 pl-1.5 ml-1 border-l border-border/70">
            <button
              type="button"
              aria-label="Minimize window"
              title="Minimize"
              onClick={() => runWindowAction("minimize")}
              className="h-7 w-8 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              id="titlebar-maximize-btn"
              type="button"
              aria-label={isMaximized ? "Restore window" : "Maximize window"}
              title={isMaximized ? "Restore" : "Maximize"}
              onClick={() => runWindowAction("maximize")}
              className={`h-7 w-8 inline-flex items-center justify-center rounded transition-colors cursor-pointer ${
                isMaximizeHovered
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              <WindowMaximizeIcon maximized={isMaximized} />
            </button>
            <button
              type="button"
              aria-label="Close window"
              title="Close"
              onClick={() => runWindowAction("close")}
              className="h-7 w-8 inline-flex items-center justify-center rounded hover:bg-destructive hover:text-destructive-foreground text-muted-foreground transition-colors cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
