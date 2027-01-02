import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, Compass, Pencil, Plus } from "lucide-react";
import type { Project, Session } from "../types";
import { cn } from "../lib/utils";
import { disambiguateCaptainTabTitles } from "../utils/captainTitle";
import { useAnchoredPopoverPosition } from "../utils/useAnchoredPopoverPosition";
import { useHistoryOverlay } from "../hooks/useBrowserNavigationHistory";
import CaptainScopePicker from "./captain/CaptainScopePicker";

export type CaptainUnreadKind = "milestone" | "update";

export type CaptainSwitcherVariant = "bar" | "top";

export function formatCompactRelativeTime(
  iso?: string | null,
  nowMs: number = Date.now(),
): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  const diffMo = Math.max(1, Math.floor(diffDay / 30));
  return `${diffMo}mo`;
}

export interface CaptainSwitcherProps {
  captainSessions: Session[];
  activeCaptainSessionId: string | null;
  projects: Project[];
  runningSessionIds?: ReadonlySet<string>;
  unreadCaptainSessions?: Readonly<Record<string, CaptainUnreadKind>>;
  isCreatingSession?: boolean;
  variant?: CaptainSwitcherVariant;
  onSelectCaptainSession: (session: Session) => void;
  onNewCaptainSession: (projectId: string | null) => void;
  onRenameCaptainSession?: (
    session: Session,
    newTitle: string,
  ) => void | Promise<void>;
}

export default function CaptainSwitcher({
  captainSessions,
  activeCaptainSessionId,
  projects,
  runningSessionIds,
  unreadCaptainSessions,
  isCreatingSession = false,
  variant = "bar",
  onSelectCaptainSession,
  onNewCaptainSession,
  onRenameCaptainSession,
}: CaptainSwitcherProps) {
  const { t } = useTranslation(["navigation", "common"]);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [pickerMode, setPickerMode] = useState<"threads" | "new" | "rename">(
    "threads",
  );
  const [renameDraft, setRenameDraft] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const switcherRef = useRef<HTMLDivElement | null>(null);
  const switcherTriggerRef = useRef<HTMLButtonElement | null>(null);
  const switcherMenuRef = useRef<HTMLDivElement | null>(null);

  const switcherPosition = useAnchoredPopoverPosition({
    open: switcherOpen,
    anchorRef: switcherTriggerRef,
    popoverRef: switcherMenuRef,
    preferredWidth: 288,
    align: "start",
    offset: 6,
    margin: 10,
  });

  const activeSession =
    captainSessions.find((s) => s.id === activeCaptainSessionId) ??
    captainSessions[0] ??
    null;

  const captainSessionIdSet = new Set(captainSessions.map((s) => s.id));
  const unreadEntries = Object.entries(unreadCaptainSessions ?? {}).filter(
    ([id]) => captainSessionIdSet.has(id),
  );
  const effectiveActiveCaptainId =
    activeSession?.id ?? activeCaptainSessionId ?? null;
  const otherUnreadEntries = unreadEntries.filter(
    ([id]) => id !== effectiveActiveCaptainId,
  );
  const otherUnreadKind: CaptainUnreadKind | null = otherUnreadEntries.some(
    ([, kind]) => kind === "milestone",
  )
    ? "milestone"
    : otherUnreadEntries.length > 0
      ? "update"
      : null;

  const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
  const disambiguatedTitles = disambiguateCaptainTabTitles(captainSessions);
  const triggerLabel = activeSession
    ? (disambiguatedTitles.get(activeSession.id) ??
        activeSession.title?.trim()) ||
      t("navigation:simpleMode.workspaceCaptain")
    : t("navigation:simpleMode.workspaceCaptain");

  const closeSwitcher = () => {
    setSwitcherOpen(false);
    setPickerMode("threads");
    setRenameError(null);
  };

  const startRename = () => {
    if (!activeSession || !onRenameCaptainSession) return;
    setRenameDraft(activeSession.title?.trim() ?? "");
    setRenameError(null);
    setPickerMode("rename");
  };

  const submitRename = async () => {
    if (!activeSession || !onRenameCaptainSession || renaming) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    if (trimmed === (activeSession.title?.trim() ?? "")) {
      closeSwitcher();
      return;
    }
    setRenaming(true);
    setRenameError(null);
    try {
      await onRenameCaptainSession(activeSession, trimmed);
      closeSwitcher();
    } catch {
      setRenameError(t("navigation:simpleMode.renameFailed"));
    } finally {
      setRenaming(false);
    }
  };

  useHistoryOverlay("simple-bar:captain-switcher", switcherOpen, closeSwitcher);

  useEffect(() => {
    if (!switcherOpen) return;
    const isOutsideSwitcher = (target: Node | null) =>
      Boolean(
        target &&
          !switcherRef.current?.contains(target) &&
          !switcherMenuRef.current?.contains(target),
      );
    const onPointerOutside = (e: MouseEvent | TouchEvent) => {
      if (isOutsideSwitcher(e.target as Node | null)) {
        closeSwitcher();
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (isOutsideSwitcher(e.target as Node | null)) {
        closeSwitcher();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeSwitcher();
        switcherTriggerRef.current?.focus();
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
  }, [switcherOpen]);

  return (
    <>
      <div
        ref={switcherRef}
        className={cn(
          "relative min-w-0",
          variant === "top" ? "w-full" : "max-w-full",
        )}
      >
        <button
          ref={switcherTriggerRef}
          type="button"
          data-testid="simple-captain-switcher"
          data-captain-variant={variant}
          aria-haspopup="menu"
          aria-expanded={switcherOpen}
          onClick={() => {
            setSwitcherOpen((v) => {
              if (v) {
                setPickerMode("threads");
                setRenameError(null);
              }
              return !v;
            });
          }}
          className={cn(
            "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-lg border border-border/70 bg-muted/40 hover:bg-accent text-xs font-medium text-foreground transition-colors cursor-pointer min-w-0",
            variant === "top"
              ? "w-full"
              : "max-w-full lg:max-w-[260px]",
          )}
        >
          <Compass className="h-3.5 w-3.5 text-primary shrink-0" />
          <span className="truncate">{triggerLabel}</span>
          {otherUnreadKind && (
            <span
              data-testid="simple-captain-switcher-unread-dot"
              data-unread-kind={otherUnreadKind}
              aria-label={
                otherUnreadKind === "milestone"
                  ? t("navigation:simpleMode.otherThreadUnreadMilestone")
                  : t("navigation:simpleMode.otherThreadUnreadUpdates")
              }
              className={cn(
                "h-2 w-2 rounded-full shrink-0",
                otherUnreadKind === "milestone"
                  ? "bg-emerald-500"
                  : "bg-primary",
              )}
            />
          )}
          <ChevronDown
            className={cn(
              "h-3 w-3 text-muted-foreground shrink-0 transition-transform duration-150",
              switcherOpen && "rotate-180",
            )}
          />
        </button>
      </div>

      {switcherOpen &&
        (() => {
          const menuContent = (
            <div
              ref={switcherMenuRef}
              role="menu"
              aria-label={
                pickerMode === "new"
                  ? t("navigation:simpleMode.newCaptainScope")
                  : pickerMode === "rename"
                    ? t("navigation:simpleMode.renameCaptain")
                    : t("navigation:simpleMode.captainThreadsAria")
              }
              data-testid="simple-captain-switcher-menu"
              style={{
                position: "fixed",
                left: switcherPosition?.left ?? 10,
                width: switcherPosition?.width ?? 288,
                maxHeight: switcherPosition?.maxHeight,
                ...(switcherPosition?.top !== undefined
                  ? { top: switcherPosition.top }
                  : switcherPosition?.bottom !== undefined
                    ? { bottom: switcherPosition.bottom }
                    : { top: 88 }),
              }}
              className="fixed z-[49] max-w-[calc(100vw-1.25rem)] sm:max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-border bg-popover text-popover-foreground shadow-xl py-1.5 text-xs select-none"
            >
              {pickerMode === "new" ? (
                <CaptainScopePicker
                  projects={projects}
                  isCreatingSession={isCreatingSession}
                  testIdPrefix="simple-new-captain"
                  onBack={() => setPickerMode("threads")}
                  onSelectScope={(projectId) => {
                    closeSwitcher();
                    onNewCaptainSession(projectId);
                  }}
                />
              ) : pickerMode === "rename" ? (
                <form
                  data-testid="simple-captain-rename-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitRename();
                  }}
                  className="px-3 py-1.5 space-y-2"
                >
                  <label className="block text-[11px] font-medium text-muted-foreground">
                    {t("navigation:simpleMode.renameCaptain")}
                  </label>
                  <input
                    type="text"
                    data-testid="simple-captain-rename-input"
                    aria-label={t("navigation:simpleMode.renameCaptain")}
                    value={renameDraft}
                    autoFocus
                    disabled={renaming}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  {renameError && (
                    <p className="text-[11px] text-danger">{renameError}</p>
                  )}
                  <div className="flex items-center justify-end gap-1">
                    <button
                      type="button"
                      data-testid="simple-captain-rename-cancel"
                      disabled={renaming}
                      onClick={() => {
                        setPickerMode("threads");
                        setRenameError(null);
                      }}
                      className="px-2.5 py-1 rounded text-[11px] font-medium text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {t("common:actions.cancel")}
                    </button>
                    <button
                      type="submit"
                      data-testid="simple-captain-rename-save"
                      disabled={renaming || renameDraft.trim().length === 0}
                      className="px-2.5 py-1 rounded bg-primary text-primary-foreground text-[11px] font-medium hover:bg-primary/90 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {t("common:actions.save")}
                    </button>
                  </div>
                </form>
              ) : (
                <>
                  <div className="px-3 py-1 flex items-center justify-between border-b border-border/60 mb-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      {t("navigation:simpleMode.captainThreads")}
                    </span>
                    <div className="flex items-center gap-0.5">
                      {activeSession && onRenameCaptainSession && (
                        <button
                          type="button"
                          data-testid="simple-captain-rename-btn"
                          aria-label={t("navigation:simpleMode.renameCaptain")}
                          title={t("navigation:simpleMode.renameCaptain")}
                          onClick={startRename}
                          className="inline-flex items-center justify-center p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid="simple-new-captain-btn"
                        disabled={isCreatingSession}
                        onClick={() => {
                          if (projects.length === 0) {
                            closeSwitcher();
                            onNewCaptainSession(null);
                          } else {
                            setPickerMode("new");
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 lg:px-1.5 lg:py-0.5 rounded text-[11px] font-medium text-primary hover:bg-primary/10 transition-colors cursor-pointer disabled:opacity-50"
                      >
                        <Plus className="h-3 w-3" />
                        <span>{t("common:actions.new")}</span>
                      </button>
                    </div>
                  </div>
                  {captainSessions.length === 0 ? (
                    <div className="px-3 py-2 text-[11px] text-muted-foreground">
                      {t("navigation:simpleMode.noCaptainThreads")}
                    </div>
                  ) : (
                    <div className="max-h-[min(16rem,calc(100dvh-10rem))] overflow-y-auto py-0.5">
                      {captainSessions.map((sess) => {
                        const isSelected = sess.id === activeCaptainSessionId;
                        const isRunning =
                          runningSessionIds?.has(sess.id) ?? false;
                        const unreadKind =
                          unreadCaptainSessions?.[sess.id] ?? null;
                        const projName = sess.project_id
                          ? projectNameById.get(sess.project_id)
                          : undefined;
                        const scopeLabel = sess.project_id
                          ? (projName ?? t("navigation:simpleMode.project"))
                          : t("navigation:simpleMode.workspace");
                        const rowTitle =
                          disambiguatedTitles.get(sess.id) ??
                          (sess.title.trim() ||
                            (projName
                              ? t("navigation:simpleMode.projectCaptain", {
                                  project: projName,
                                })
                              : t("navigation:simpleMode.workspaceCaptain")));
                        const relTime = formatCompactRelativeTime(
                          sess.updated_at || sess.created_at,
                        );
                        return (
                          <button
                            key={sess.id}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              closeSwitcher();
                              onSelectCaptainSession(sess);
                            }}
                            className={cn(
                              "w-full flex items-center justify-between gap-2 px-3 py-2 lg:py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer",
                              isSelected && "bg-accent/60 font-medium",
                            )}
                          >
                            <span className="flex items-center gap-2 min-w-0">
                              <Compass className="h-3.5 w-3.5 text-primary/80 shrink-0" />
                              <span className="min-w-0">
                                <span className="block truncate">
                                  {rowTitle}
                                </span>
                                <span className="block text-[10px] text-muted-foreground truncate">
                                  {scopeLabel}
                                </span>
                              </span>
                            </span>
                            <span className="inline-flex items-center gap-1.5 shrink-0">
                              {relTime && (
                                <span className="text-[10px] text-muted-foreground/75 tabular-nums">
                                  {relTime}
                                </span>
                              )}
                              {unreadKind && (
                                <span
                                  data-testid={`simple-captain-row-unread-dot-${sess.id}`}
                                  data-unread-kind={unreadKind}
                                  aria-label={
                                    unreadKind === "milestone"
                                      ? t("navigation:simpleMode.unreadMilestone")
                                      : t("navigation:simpleMode.unreadUpdate")
                                  }
                                  className={cn(
                                    "h-2 w-2 rounded-full shrink-0",
                                    unreadKind === "milestone"
                                      ? "bg-emerald-500"
                                      : "bg-primary",
                                  )}
                                />
                              )}
                              {isRunning && (
                                <span
                                  className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse"
                                  aria-label={t("common:states.running")}
                                />
                              )}
                              {isSelected && (
                                <Check className="h-3.5 w-3.5 text-primary" />
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          );
          return typeof document !== "undefined"
            ? createPortal(menuContent, document.body)
            : menuContent;
        })()}
    </>
  );
}
