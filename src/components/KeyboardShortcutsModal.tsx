import { useEffect } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Keyboard, Settings2, X } from "lucide-react";
import type { WorkspaceShortcuts } from "../settings";
import { isMacPlatform } from "../utils/keyboard";
import { ShortcutKbd } from "./ShortcutKbd";
import { Button } from "./ui/button";

export interface KeyboardShortcutsModalProps {
  shortcuts: WorkspaceShortcuts;
  isDesktopApp?: boolean;
  onEditInSettings: () => void;
  onClose: () => void;
}

interface ShortcutRow {
  id: string;
  label: string;
  chord?: string | null;
  altChord?: string | null;
  rawKeys?: string[];
  desktopOnly?: boolean;
}

interface ShortcutSection {
  id: string;
  title: string;
  items: ShortcutRow[];
}

export default function KeyboardShortcutsModal({
  shortcuts,
  isDesktopApp = false,
  onEditInSettings,
  onClose,
}: KeyboardShortcutsModalProps) {
  const { t } = useTranslation(["modals", "settings"]);
  const isMac = isMacPlatform();

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose]);

  const sections: ShortcutSection[] = [
    {
      id: "global-workspace",
      title: t("modals:shortcuts.sections.globalWorkspace"),
      items: [
        {
          id: "commandPalette",
          label: t("modals:shortcuts.items.commandPalette"),
          chord: "Ctrl+K",
        },
        {
          id: "settings",
          label: t("modals:shortcuts.items.openSettings"),
          chord: "Ctrl+,",
        },
        {
          id: "toggleSidebar",
          label: t("settings:shortcuts.items.toggleSidebar.label"),
          chord: shortcuts.toggleSidebar,
        },
        {
          id: "toggleTerminal",
          label: t("settings:shortcuts.items.toggleTerminal.label"),
          chord: shortcuts.toggleTerminal,
        },
        {
          id: "toggleDiffReview",
          label: t("settings:shortcuts.items.toggleDiffReview.label"),
          chord: shortcuts.toggleDiffReview,
        },
        {
          id: "missionControl",
          label: t("settings:shortcuts.items.missionControl.label"),
          chord: shortcuts.missionControl,
        },
        {
          id: "inbox",
          label: t("settings:shortcuts.items.inbox.label"),
          chord: shortcuts.inbox,
        },
        {
          id: "pullRequests",
          label: t("settings:shortcuts.items.pullRequests.label"),
          chord: shortcuts.pullRequests,
        },
        {
          id: "issues",
          label: t("settings:shortcuts.items.issues.label"),
          chord: shortcuts.issues,
        },
        {
          id: "openShortcutsModal",
          label: t("settings:shortcuts.items.openShortcutsModal.label"),
          chord: shortcuts.openShortcutsModal,
          altChord: "?",
        },
        {
          id: "newQuickChat",
          label: t("modals:shortcuts.items.newQuickChat"),
          chord: "Ctrl+N",
        },
        {
          id: "newTeamwork",
          label: t("modals:shortcuts.items.newTeamwork"),
          chord: "Ctrl+Shift+N",
        },
        {
          id: "jumpAttention",
          label: t("modals:shortcuts.items.jumpAttention"),
          chord: "Ctrl+Shift+A",
        },
        {
          id: "voiceDictation",
          label: t("modals:shortcuts.items.voiceDictation"),
          chord: "Ctrl+Shift+D",
          desktopOnly: true,
        },
      ],
    },
    {
      id: "navigation-tabs",
      title: t("modals:shortcuts.sections.navigationTabs"),
      items: [
        {
          id: "previousTab",
          label: t("settings:shortcuts.items.previousTab.label"),
          chord: shortcuts.previousTab,
        },
        {
          id: "nextTab",
          label: t("settings:shortcuts.items.nextTab.label"),
          chord: shortcuts.nextTab,
        },
        {
          id: "directTabJump",
          label: t("modals:shortcuts.items.directTabJump"),
          rawKeys: [isMac ? "⌘" : "Ctrl", "1–9"],
          desktopOnly: true,
        },
      ],
    },
    {
      id: "composer",
      title: t("modals:shortcuts.sections.composer"),
      items: [
        {
          id: "sendMessage",
          label: t("modals:shortcuts.items.sendMessage"),
          chord: "Enter",
        },
        {
          id: "insertNewline",
          label: t("modals:shortcuts.items.insertNewline"),
          chord: "Shift+Enter",
        },
        {
          id: "cycleMode",
          label: t("settings:shortcuts.items.cycleMode.label"),
          chord: shortcuts.cycleMode,
        },
        {
          id: "decreaseEffort",
          label: t("settings:shortcuts.items.decreaseEffort.label"),
          chord: shortcuts.decreaseEffort,
        },
        {
          id: "increaseEffort",
          label: t("settings:shortcuts.items.increaseEffort.label"),
          chord: shortcuts.increaseEffort,
        },
        {
          id: "openModelPicker",
          label: t("settings:shortcuts.items.openModelPicker.label"),
          chord: shortcuts.openModelPicker,
        },
        {
          id: "stopTurn",
          label: t("settings:shortcuts.items.stopTurn.label"),
          chord: shortcuts.stopTurn,
        },
        {
          id: "slashCommands",
          label: t("modals:shortcuts.items.slashCommands"),
          rawKeys: ["/"],
        },
        {
          id: "mentionFiles",
          label: t("modals:shortcuts.items.mentionFiles"),
          rawKeys: ["@"],
        },
      ],
    },
    {
      id: "inbox-issues-prs",
      title: t("modals:shortcuts.sections.triage"),
      items: [
        {
          id: "triageNavigate",
          label: t("modals:shortcuts.items.triageNavigate"),
          rawKeys: ["j", "k", "↑", "↓"],
        },
        {
          id: "triageOpen",
          label: t("modals:shortcuts.items.triageOpen"),
          chord: "Enter",
        },
        {
          id: "triageApprove",
          label: t("modals:shortcuts.items.triageApprove"),
          rawKeys: ["a"],
        },
        {
          id: "triageDismiss",
          label: t("modals:shortcuts.items.triageDismiss"),
          rawKeys: ["d"],
        },
        {
          id: "triageReplyOrSearch",
          label: t("modals:shortcuts.items.triageReplyOrSearch"),
          rawKeys: ["r", "/"],
        },
        {
          id: "triageOpenExternal",
          label: t("modals:shortcuts.items.triageOpenExternal"),
          rawKeys: ["o"],
        },
      ],
    },
  ];

  const modal = (
    <div
      data-testid="keyboard-shortcuts-modal-backdrop"
      className="fixed inset-0 z-[65] flex items-center justify-center bg-black/55 backdrop-blur-xs p-3 sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("modals:shortcuts.title")}
        data-testid="keyboard-shortcuts-modal"
        className="w-full max-w-3xl max-h-[85dvh] rounded-xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden flex flex-col"
      >
        <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-border shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="h-8 w-8 rounded-lg bg-primary/10 text-primary inline-flex items-center justify-center shrink-0">
              <Keyboard className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground truncate">
                {t("modals:shortcuts.title")}
              </h2>
              <p className="text-xs text-muted-foreground truncate">
                {t("modals:shortcuts.subtitle")}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("modals:shortcuts.closeAria")}
            onClick={onClose}
            className="h-7 w-7 text-muted-foreground hover:text-foreground shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {sections.map((section) => {
              const visibleItems = section.items.filter(
                (item) => !item.desktopOnly || isDesktopApp,
              );
              return (
                <section
                  key={section.id}
                  aria-label={section.title}
                  className="rounded-lg border border-border/70 bg-background/50 p-3.5 space-y-2"
                >
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {section.title}
                  </h3>
                  <div className="divide-y divide-border/50">
                    {visibleItems.map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-3 py-1.5 text-xs"
                      >
                        <span className="text-foreground/90 min-w-0 truncate">
                          {item.label}
                        </span>
                        <div className="inline-flex items-center gap-1 shrink-0">
                          {item.rawKeys ? (
                            <span className="inline-flex items-center gap-1">
                              {item.rawKeys.map((k) => (
                                <kbd
                                  key={k}
                                  className="inline-flex items-center justify-center min-w-[1.25rem] px-1.5 py-0.5 rounded border border-border/80 bg-muted/90 font-mono text-[10px] leading-none font-medium text-foreground shadow-[0_1px_0_rgba(0,0,0,0.08)]"
                                >
                                  {k}
                                </kbd>
                              ))}
                            </span>
                          ) : (
                            <>
                              <ShortcutKbd
                                shortcut={item.chord}
                                mac={isMac}
                                fallback={t("settings:shortcuts.notSet")}
                              />
                              {item.altChord && (
                                <>
                                  <span className="text-[10px] text-muted-foreground px-0.5">
                                    /
                                  </span>
                                  <kbd className="inline-flex items-center justify-center min-w-[1.25rem] px-1.5 py-0.5 rounded border border-border/80 bg-muted/90 font-mono text-[10px] leading-none font-medium text-foreground shadow-[0_1px_0_rgba(0,0,0,0.08)]">
                                    {item.altChord}
                                  </kbd>
                                </>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 px-5 py-3 border-t border-border bg-muted/20 shrink-0">
          <p className="text-[11px] text-muted-foreground">
            {t("modals:shortcuts.footerHint")}
          </p>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={onEditInSettings}
            >
              <Settings2 className="h-3.5 w-3.5 mr-1.5" />
              {t("modals:shortcuts.editInSettings")}
            </Button>
            <Button type="button" variant="secondary" size="xs" onClick={onClose}>
              {t("modals:shortcuts.close")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") return modal;
  return createPortal(modal, document.body);
}
