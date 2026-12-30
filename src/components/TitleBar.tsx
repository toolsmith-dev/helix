import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  ArrowLeftRight,
  Bell,
  Check,
  ChevronDown,
  Columns2,
  Download,
  FolderPlus,
  LayoutGrid,
  LogOut,
  MessageSquarePlus,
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
import { getActiveRemoteBackend, isTauriEnv } from "../backend";
import { formatShortcutForDisplay } from "../utils/keyboard";
import { ShortcutTooltip } from "./ShortcutKbd";
import {
  FALLBACK_APP_VERSION,
  getAppVersion,
  type UpdateInfo,
  type UpdateInstallStage,
} from "../updater";
import { formatShortcut } from "../utils/platform";
import { useHistoryOverlay } from "../hooks/useBrowserNavigationHistory";
import { useAnchoredPopoverPosition } from "../utils/useAnchoredPopoverPosition";
import { useWindowMaximized } from "../utils/useWindowMaximized";
import { Button } from "./ui/button";
import { WindowMaximizeIcon } from "./WindowMaximizeIcon";
import type { UiMode } from "../settings";

export type LayoutMode = "single" | "split" | "grid";

const UPDATE_POPOVER_ID = "titlebar-update-popover";

interface TitleBarProps {
  showWorkspaceControls?: boolean;
  uiMode?: UiMode;
  onChangeUiMode?: (mode: UiMode) => void;
  layoutMode?: LayoutMode;
  onChangeLayoutMode?: (mode: LayoutMode) => void;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  toggleSidebarShortcut?: string;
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
  updateStage?: UpdateInstallStage | null;
  updateError?: string | null;
  onInstallUpdate?: () => void;
  onCheckForUpdates?: () => Promise<UpdateInfo | null>;
  onQuitApp?: () => void;
  canInstallPwa?: boolean;
  onInstallPwa?: () => void;
  mobileActiveTabLabel?: string;
  mobileOpenTabCount?: number;
  onOpenMobileTabSwitcher?: () => void;
  needsAttentionCount?: number;
  needsAttentionDrawerOpen?: boolean;
  onToggleNeedsAttentionDrawer?: () => void;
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
  uiMode = "advanced",
  onChangeUiMode,
  layoutMode = "single",
  onChangeLayoutMode,
  sidebarOpen = false,
  onToggleSidebar,
  toggleSidebarShortcut,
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
  updateStage = null,
  updateError = null,
  onInstallUpdate,
  onCheckForUpdates,
  onQuitApp,
  canInstallPwa = false,
  onInstallPwa,
  mobileActiveTabLabel,
  mobileOpenTabCount,
  onOpenMobileTabSwitcher,
  needsAttentionCount = 0,
  needsAttentionDrawerOpen = false,
  onToggleNeedsAttentionDrawer,
}: TitleBarProps) {
  const { t } = useTranslation(["navigation", "common"]);
  const isTauri = isTauriEnv();
  const paletteShortcut = formatShortcut("K");
  const newChatShortcut = formatShortcut("N");
  const settingsShortcut = formatShortcut(",");
  const [isMaximizeHovered, setIsMaximizeHovered] = useState(false);
  const { isMaximized, syncMaximized } = useWindowMaximized(isTauri);
  const [menuOpen, setMenuOpen] = useState(false);
  const [updatePopoverOpen, setUpdatePopoverOpen] = useState(false);
  const [appVersion, setAppVersion] = useState<string>(FALLBACK_APP_VERSION);
  const [updateCheckStatus, setUpdateCheckStatus] = useState<
    "idle" | "checking" | "up_to_date" | "error"
  >("idle");
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const updatePillRef = useRef<HTMLButtonElement | null>(null);
  const updatePopoverRef = useRef<HTMLDivElement | null>(null);

  const menuPosition = useAnchoredPopoverPosition({
    open: menuOpen,
    anchorRef: menuTriggerRef,
    popoverRef: menuRef,
    preferredWidth: 240,
    align: "start",
    offset: 6,
    margin: 6,
  });
  const updatePopoverPosition = useAnchoredPopoverPosition({
    open: updatePopoverOpen,
    anchorRef: updatePillRef,
    popoverRef: updatePopoverRef,
    preferredWidth: 340,
    align: "end",
    offset: 6,
    margin: 8,
  });

  useHistoryOverlay("titlebar:helix-menu", menuOpen, () => setMenuOpen(false));
  useHistoryOverlay(
    "titlebar:update-popover",
    updatePopoverOpen,
    () => setUpdatePopoverOpen(false),
  );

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
    const isOutsideMenu = (target: Node | null) =>
      Boolean(
        target &&
          !menuContainerRef.current?.contains(target) &&
          !menuRef.current?.contains(target),
      );
    const onPointerOutside = (e: MouseEvent | TouchEvent) => {
      if (isOutsideMenu(e.target as Node | null)) {
        setMenuOpen(false);
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (isOutsideMenu(e.target as Node | null)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onPointerOutside);
    window.addEventListener("touchstart", onPointerOutside, { passive: true });
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerOutside);
      window.removeEventListener("touchstart", onPointerOutside);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (!availableUpdate || isInstallingUpdate) {
      setUpdatePopoverOpen(false);
    }
  }, [availableUpdate, isInstallingUpdate]);

  useEffect(() => {
    if (!updatePopoverOpen) return;
    updatePopoverRef.current?.focus();
    const onPointerOutside = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !updatePillRef.current?.contains(target) &&
        !updatePopoverRef.current?.contains(target)
      ) {
        setUpdatePopoverOpen(false);
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !updatePillRef.current?.contains(target) &&
        !updatePopoverRef.current?.contains(target)
      ) {
        setUpdatePopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setUpdatePopoverOpen(false);
        updatePillRef.current?.focus();
      }
    };
    window.addEventListener("mousedown", onPointerOutside);
    window.addEventListener("touchstart", onPointerOutside, { passive: true });
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerOutside);
      window.removeEventListener("touchstart", onPointerOutside);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [updatePopoverOpen]);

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

  const updateTargetName =
    availableUpdate?.target === "server" ? "Helix Server" : "Helix";
  const updateReleaseNotes = availableUpdate?.notes?.trim() ?? "";
  const updatePillTitle = availableUpdate
    ? isInstallingUpdate
      ? updateStage === "restarting"
        ? `Restarting ${updateTargetName}…`
        : `Updating ${updateTargetName} v${availableUpdate.version}…`
      : updateError
        ? `${updateTargetName} v${availableUpdate.version} update failed: ${updateError} — click to view details and retry`
        : `${updateTargetName} v${availableUpdate.version} is available — click to view release notes and install`
    : "";
  const updatePillLabel = availableUpdate
    ? isInstallingUpdate
      ? updateStage === "restarting"
        ? t("navigation:titleBar.restarting")
        : updateStage === "installing"
          ? t("navigation:titleBar.installing")
          : updateStage === "verifying"
            ? t("navigation:titleBar.verifying")
            : updateProgress != null
              ? t("navigation:titleBar.updatingProgress", {
                  progress: updateProgress,
                })
              : t("navigation:titleBar.updating")
      : t("navigation:titleBar.updateVersion", {
          version: availableUpdate.version,
        })
    : "";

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
      data-testid="title-bar"
      className="sticky top-0 z-40 w-full min-w-0 h-11 md:h-10 px-1.5 sm:px-2 border-b border-border bg-card/95 helix-glass-surface backdrop-blur-sm flex items-center justify-between gap-1 sm:gap-2 md:grid md:grid-cols-[1fr_auto_1fr] md:gap-3 shrink-0 select-none"
    >
      <div className="flex items-center gap-1 md:gap-1.5 shrink-0 md:justify-self-start">
        <div ref={menuContainerRef} className="relative flex items-center">
          <button
            ref={menuTriggerRef}
            type="button"
            aria-label={t("navigation:titleBar.helixMenu")}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title={t("common:app.name")}
            onClick={() => {
              setUpdateCheckStatus("idle");
              setMenuOpen((v) => !v);
            }}
            className={`h-10 min-w-[40px] md:h-7 md:min-w-0 px-1.5 rounded-md inline-flex items-center justify-center gap-1 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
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

          {menuOpen &&
            (() => {
              const menuContent = (
                <div
                  ref={menuRef}
                  role="menu"
                  data-testid="helix-app-menu"
                  aria-label={t("navigation:titleBar.helixMenu")}
                  style={{
                    position: "fixed",
                    left: menuPosition?.left ?? 6,
                    width: menuPosition?.width ?? 240,
                    maxHeight: menuPosition?.maxHeight,
                    ...(menuPosition?.top !== undefined
                      ? { top: menuPosition.top }
                      : menuPosition?.bottom !== undefined
                        ? { bottom: menuPosition.bottom }
                        : { top: 48 }),
                  }}
                  className="fixed z-[49] max-w-[calc(100vw-0.75rem)] overflow-y-auto rounded-xl border border-border bg-popover text-popover-foreground shadow-xl py-1.5 text-xs select-none"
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
                        <span>{t("navigation:titleBar.newQuickChat")}</span>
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
                        <span>{t("navigation:titleBar.newProject")}</span>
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
                        <span>{t("navigation:titleBar.settings")}</span>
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
                        <span>{t("navigation:titleBar.servers")}</span>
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
                        <span>
                          {darkMode
                            ? t("navigation:titleBar.lightMode")
                            : t("navigation:titleBar.darkMode")}
                        </span>
                      </span>
                    </button>
                  )}
                  <div className="my-1 border-t border-border/70" />
                </>
              )}

              <div className="px-3 py-1 text-[11px] text-muted-foreground select-text">
                {t("common:app.version", { version: appVersion })}
              </div>

              {(isTauri || Boolean(getActiveRemoteBackend())) &&
                (onCheckForUpdates || availableUpdate) && (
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
                            ? t("navigation:titleBar.updatingProgress", { progress: updateProgress })
                            : t("navigation:titleBar.updating")
                          : t("navigation:titleBar.installUpdateVersion", { version: availableUpdate.version })
                        : updateCheckStatus === "checking"
                          ? t("navigation:titleBar.checkingForUpdates")
                          : updateCheckStatus === "up_to_date"
                            ? t("navigation:titleBar.upToDate")
                            : updateCheckStatus === "error"
                              ? t("navigation:titleBar.updateCheckFailed")
                              : t("navigation:titleBar.checkForUpdates")}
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
                      <span>{t("navigation:titleBar.quitHelix")}</span>
                    </span>
                  </button>
                </>
              )}
                </div>
              );
              return typeof document !== "undefined"
                ? createPortal(menuContent, document.body)
                : menuContent;
            })()}
        </div>

        {showWorkspaceControls && onToggleSidebar && uiMode !== "simple" && (
          <ShortcutTooltip
            label={
              sidebarOpen
                ? t("navigation:sidebar.hideSidebar")
                : t("navigation:sidebar.showSidebar")
            }
            shortcut={toggleSidebarShortcut}
            placement="bottom"
          >
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("navigation:sidebar.toggleSidebar")}
              aria-pressed={sidebarOpen}
              title={(() => {
                const base = sidebarOpen
                  ? t("navigation:sidebar.hideSidebar")
                  : t("navigation:sidebar.showSidebar");
                const hint = formatShortcutForDisplay(toggleSidebarShortcut);
                return hint ? `${base} (${hint})` : base;
              })()}
              onClick={onToggleSidebar}
              className={`h-10 w-10 md:h-7 md:w-7 text-muted-foreground hover:text-foreground ${
                onOpenMobileTabSwitcher && mobileActiveTabLabel
                  ? "hidden md:inline-flex"
                  : ""
              }`}
            >
              <SidebarToggleIcon open={sidebarOpen} />
            </Button>
          </ShortcutTooltip>
        )}
      </div>

      <div className="flex-1 self-stretch flex items-center justify-end md:justify-center gap-1 min-w-0 md:flex-none md:justify-self-center">
        {showWorkspaceControls &&
          uiMode !== "simple" &&
          onOpenMobileTabSwitcher &&
          mobileActiveTabLabel && (
            <button
              type="button"
              data-testid="mobile-current-tab-trigger"
              aria-label={`Switch open tabs (${mobileActiveTabLabel}${
                typeof mobileOpenTabCount === "number" && mobileOpenTabCount > 0
                  ? `, ${mobileOpenTabCount} open`
                  : ""
              })`}
              onClick={onOpenMobileTabSwitcher}
              className="md:hidden flex-1 min-w-0 max-w-[230px] h-10 px-2 rounded-md border border-border/70 bg-muted/40 hover:bg-muted/70 text-xs text-foreground flex items-center justify-between gap-1.5 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="truncate font-medium min-w-0">
                {mobileActiveTabLabel}
              </span>
              <span className="inline-flex items-center gap-0.5 shrink-0 text-muted-foreground">
                {typeof mobileOpenTabCount === "number" &&
                  mobileOpenTabCount > 0 && (
                    <span
                      data-testid="mobile-current-tab-count"
                      className="px-1 min-w-[16px] h-4 rounded-full bg-primary/15 text-primary text-[10px] leading-4 font-semibold tabular-nums text-center"
                    >
                      {mobileOpenTabCount > 99 ? "99+" : mobileOpenTabCount}
                    </span>
                  )}
                <ChevronDown className="h-3 w-3 shrink-0" />
              </span>
            </button>
          )}
        {showWorkspaceControls && onOpenCommandPalette && (
          <button
            type="button"
            aria-label={t("navigation:commandPalette.ariaLabel")}
            title={t("navigation:commandPalette.triggerTooltip", {
              shortcut: paletteShortcut,
            })}
            onClick={onOpenCommandPalette}
            className="h-10 w-10 md:w-[280px] lg:w-[380px] xl:w-[420px] md:h-7 px-0 md:px-3 rounded-md border border-border/80 bg-muted/50 hover:bg-muted text-xs text-muted-foreground hover:text-foreground flex items-center justify-center md:justify-between gap-1.5 md:gap-2 transition-colors min-w-0 shrink-0 cursor-pointer"
          >
            <span className="flex items-center gap-1.5 md:gap-2 min-w-0 truncate">
              <Search className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate hidden md:inline">
                {t("navigation:commandPalette.triggerPlaceholder")}
              </span>
            </span>
            <kbd className="hidden md:inline-block text-[10px] px-1.5 py-0.5 rounded border border-border bg-background/70 text-muted-foreground shrink-0">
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
            className="h-10 w-10 sm:w-auto md:h-7 px-0 sm:px-2.5 rounded-md border border-border/80 bg-muted/40 hover:bg-accent text-muted-foreground hover:text-foreground text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer shrink-0"
          >
            <Download className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden sm:inline">Install</span>
          </button>
        )}
        {availableUpdate && onInstallUpdate && (
          <>
            <button
              ref={updatePillRef}
              type="button"
              data-testid="titlebar-update-pill"
              aria-label={updatePillLabel}
              aria-haspopup="dialog"
              aria-expanded={updatePopoverOpen}
              aria-controls={
                updatePopoverOpen ? UPDATE_POPOVER_ID : undefined
              }
              title={updatePillTitle}
              disabled={isInstallingUpdate}
              onClick={() => setUpdatePopoverOpen((v) => !v)}
              className={`h-10 md:h-7 px-2 sm:px-2.5 rounded-md border text-primary text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                updatePopoverOpen
                  ? "border-primary/60 bg-primary/25"
                  : "border-primary/40 bg-primary/15 hover:bg-primary/25"
              }`}
            >
              {!isInstallingUpdate && (
                <span
                  className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                    updateError ? "bg-destructive" : "bg-primary animate-pulse"
                  }`}
                />
              )}
              <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">{updatePillLabel}</span>
            </button>
            {updatePopoverOpen &&
              (() => {
                const updatePopoverContent = (
                  <div
                    ref={updatePopoverRef}
                    id={UPDATE_POPOVER_ID}
                    role="dialog"
                    aria-label={t("navigation:titleBar.updatePopoverAria")}
                    data-testid="titlebar-update-popover"
                    tabIndex={-1}
                    style={{
                      position: "fixed",
                      left: updatePopoverPosition?.left ?? 8,
                      width: updatePopoverPosition?.width ?? 340,
                      maxHeight: updatePopoverPosition?.maxHeight,
                      ...(updatePopoverPosition?.top !== undefined
                        ? { top: updatePopoverPosition.top }
                        : updatePopoverPosition?.bottom !== undefined
                          ? { bottom: updatePopoverPosition.bottom }
                          : { top: 44 }),
                    }}
                    className="fixed z-[49] flex flex-col rounded-xl border border-border bg-popover text-popover-foreground shadow-xl overflow-hidden text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <div className="flex items-start justify-between gap-2 px-3 py-2 border-b border-border/70 bg-muted/30 shrink-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <Download
                          className="h-3.5 w-3.5 text-primary shrink-0"
                          aria-hidden="true"
                        />
                        <span className="font-semibold text-foreground break-words">
                          {t("navigation:titleBar.updatePopoverTitle", {
                            target: updateTargetName,
                            version: availableUpdate.version,
                          })}
                        </span>
                      </div>
                      <button
                        type="button"
                        aria-label={t(
                          "navigation:titleBar.closeUpdatePopover",
                        )}
                        onClick={() => {
                          setUpdatePopoverOpen(false);
                          updatePillRef.current?.focus();
                        }}
                        className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                    <div className="px-3 py-2.5 min-h-0 flex-1 overflow-y-auto space-y-1.5">
                      <div className="text-[11px] font-medium text-muted-foreground">
                        {t("navigation:titleBar.releaseNotes")}
                      </div>
                      {updateReleaseNotes ? (
                        <p
                          data-testid="titlebar-update-release-notes"
                          className="text-xs leading-relaxed text-foreground/90 whitespace-pre-wrap break-words"
                        >
                          {updateReleaseNotes}
                        </p>
                      ) : (
                        <p
                          data-testid="titlebar-update-release-notes"
                          className="text-xs leading-relaxed text-muted-foreground"
                        >
                          {t("navigation:titleBar.releaseNotesUnavailable")}
                        </p>
                      )}
                      {updateError && (
                        <p
                          role="alert"
                          className="text-xs text-destructive whitespace-pre-wrap break-words"
                        >
                          {updateError}
                        </p>
                      )}
                    </div>
                    <div className="px-3 py-2 border-t border-border/70 flex items-center justify-end shrink-0">
                      <Button
                        type="button"
                        size="xs"
                        disabled={isInstallingUpdate}
                        onClick={() => {
                          setUpdatePopoverOpen(false);
                          onInstallUpdate();
                        }}
                      >
                        <Download
                          className="h-3.5 w-3.5"
                          aria-hidden="true"
                        />
                        {t("navigation:titleBar.updateAndRestart")}
                      </Button>
                    </div>
                  </div>
                );
                return typeof document !== "undefined"
                  ? createPortal(updatePopoverContent, document.body)
                  : updatePopoverContent;
              })()}
          </>
        )}
        {showWorkspaceControls &&
          uiMode !== "simple" &&
          onToggleNeedsAttentionDrawer && (
            <button
              type="button"
              data-testid="titlebar-needs-attention-btn"
              aria-label={
                needsAttentionCount > 0
                  ? t("navigation:simpleMode.itemsNeedingAttention", {
                      count: needsAttentionCount,
                    })
                  : t("navigation:simpleMode.needsAttention")
              }
              aria-pressed={needsAttentionDrawerOpen}
              title={
                needsAttentionCount > 0
                  ? `${t("navigation:simpleMode.itemsNeedingAttention", { count: needsAttentionCount })} (Alt+A)`
                  : t("navigation:simpleMode.needsAttentionShortcut")
              }
              onClick={onToggleNeedsAttentionDrawer}
              className={`h-10 sm:h-7 px-2 rounded-full border text-xs font-medium inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer shrink-0 whitespace-nowrap ${
                needsAttentionDrawerOpen
                  ? "border-primary/40 bg-primary/15 text-primary"
                  : needsAttentionCount > 0
                    ? "border-amber-500/40 bg-amber-500/12 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20"
                    : "border-border/70 bg-muted/30 text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              <Bell className="h-3.5 w-3.5 shrink-0" />
              <span className="hidden xl:inline">
                {t("navigation:simpleMode.needsAttention")}
              </span>
              {needsAttentionCount > 0 && (
                <span
                  data-testid="titlebar-needs-attention-count"
                  className="tabular-nums text-[10.5px] px-1.5 py-0.25 rounded-full bg-amber-500/20 text-amber-700 dark:text-amber-300 font-semibold"
                >
                  {needsAttentionCount > 99 ? "99+" : needsAttentionCount}
                </span>
              )}
            </button>
          )}
        {showWorkspaceControls && onChangeUiMode && (
          <>
            <button
              type="button"
              data-testid="ui-mode-toggle-mobile"
              aria-label={
                uiMode === "simple"
                  ? t("navigation:mode.switchToAdvancedAria")
                  : t("navigation:mode.switchToSimpleAria")
              }
              aria-pressed={uiMode === "simple"}
              title={
                uiMode === "simple"
                  ? t("navigation:mode.switchToAdvancedTitle")
                  : t("navigation:mode.switchToSimpleTitle")
              }
              onClick={() =>
                onChangeUiMode(uiMode === "simple" ? "advanced" : "simple")
              }
              className="sm:hidden h-10 px-2 rounded-full border border-border/80 bg-muted/50 hover:bg-accent text-foreground text-xs font-medium inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ArrowLeftRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span>
                {uiMode === "simple"
                  ? t("navigation:mode.simple")
                  : t("navigation:mode.advanced")}
              </span>
            </button>
            <div
              role="group"
              aria-label={t("navigation:mode.workspaceMode")}
              data-testid="ui-mode-toggle"
              className="hidden sm:inline-flex items-center rounded-full border border-border/80 bg-muted/50 p-0.5 text-[11px] font-medium shrink-0"
            >
              <button
                type="button"
                data-testid="ui-mode-simple"
                aria-pressed={uiMode === "simple"}
                title={t("navigation:mode.simpleTooltip")}
                onClick={() => onChangeUiMode("simple")}
                className={`px-2 py-0.5 rounded-full transition-colors cursor-pointer ${
                  uiMode === "simple"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t("navigation:mode.simple")}
              </button>
              <button
                type="button"
                data-testid="ui-mode-advanced"
                aria-pressed={uiMode === "advanced"}
                title={t("navigation:mode.advancedTooltip")}
                onClick={() => onChangeUiMode("advanced")}
                className={`px-2 py-0.5 rounded-full transition-colors cursor-pointer ${
                  uiMode === "advanced"
                    ? "bg-background text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {t("navigation:mode.advanced")}
              </button>
            </div>
          </>
        )}
        {showWorkspaceControls && onChangeLayoutMode && uiMode !== "simple" && (
          <div className="hidden md:flex items-center gap-0.5">
            <Button
              variant={layoutMode === "single" ? "secondary" : "ghost"}
              size="xs"
              aria-label={t("navigation:titleBar.singleView")}
              title={t("navigation:titleBar.singleView")}
              onClick={() => onChangeLayoutMode("single")}
              className="h-7 w-7 p-0"
            >
              <Square className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant={layoutMode === "split" ? "secondary" : "ghost"}
              size="xs"
              aria-label={t("navigation:titleBar.splitView")}
              title={t("navigation:titleBar.splitViewTooltip")}
              onClick={() => onChangeLayoutMode("split")}
              className="h-7 w-7 p-0"
            >
              <Columns2 className="h-3.5 w-3.5" />
            </Button>
            <Button
              variant={layoutMode === "grid" ? "secondary" : "ghost"}
              size="xs"
              aria-label={t("navigation:titleBar.gridView")}
              title={t("navigation:titleBar.gridViewTooltip")}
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
              aria-label={t("navigation:titleBar.minimizeWindow")}
              title={t("navigation:titleBar.minimize")}
              onClick={() => runWindowAction("minimize")}
              className="h-7 w-8 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              id="titlebar-maximize-btn"
              type="button"
              aria-label={
                isMaximized
                  ? t("navigation:titleBar.restoreWindow")
                  : t("navigation:titleBar.maximizeWindow")
              }
              title={
                isMaximized
                  ? t("navigation:titleBar.restore")
                  : t("navigation:titleBar.maximize")
              }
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
              aria-label={t("navigation:titleBar.closeWindow")}
              title={t("common:actions.close")}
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
