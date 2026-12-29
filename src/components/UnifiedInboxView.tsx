import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n from "../i18n";
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  BellOff,
  Check,
  CheckCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Inbox,
  Loader2,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import {
  dismissAllNotifications,
  dismissNotification,
  getInboxSummary,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  onInboxUpdated,
  onNotificationCreated,
  onNotificationUpdated,
  onSessionSnoozeUpdated,
  onWorkflowGateAwaiting,
  onWorkflowGateResolved,
  replyToNotification,
  resolveWorkflowGate,
  unsnoozeSession,
} from "../api";
import { backendListen } from "../backend";
import type {
  ActionNeededItem,
  AgentNotificationActionPayload,
  InboxSummary,
  Notification,
  PendingPermissionActionPayload,
  PendingQuestionActionPayload,
  Project,
  Session,
  TaskNeedsReviewActionPayload,
  TeamworkBlockedActionPayload,
  WorkflowApprovalGateActionPayload,
  WorkflowGateDecision,
} from "../types";
import { cn } from "../lib/utils";
import { stripMarkdownToPlainText } from "../utils/stripMarkdown";
import {
  hasOpenModalDialog,
  isComposingEvent,
  isEditableElement,
} from "../utils/keyboard";
import MarkdownMessage from "./MarkdownMessage";
import ActionNeededCard, {
  canQuickApproveActionNeededItem,
  countPendingQuestions,
  dismissActionItemAndSync,
  loadDismissedActionItemIds,
  parseCaptainMilestoneActionPayload,
  quickApproveActionNeededItem,
  runPermissionResolution,
  subscribeDismissedActionItemIds,
  syncDismissedActionItemIdsFromSummary,
  type OpenSessionTargetOptions,
} from "./ActionNeededCard";
import { formatRelativeTime } from "./ProjectSidebar";
import OriginPlatformBadge, { getOriginPlatform } from "./OriginPlatformBadge";
import SearchableConfigSelect from "./SearchableConfigSelect";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { OverlayScrollArea } from "./OverlayScrollArea";

export type InboxTab = "action_needed" | "notifications";

export interface UnifiedInboxViewProps {
  projects: Project[];
  sessions?: Session[];
  initialTab?: InboxTab;
  initialSummary?: InboxSummary | null;
  onOpenSession: (
    sessionId: string,
    projectId?: string | null,
    options?: OpenSessionTargetOptions,
  ) => void;
  onOpenMissionControlTaskQueue?: (projectId?: string | null) => void;
  onInboxSummaryChange?: (summary: InboxSummary) => void;
}

function isInteractiveControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      'button, a, [role="button"], [role="tab"], [role="menuitem"], [role="option"]',
    ),
  );
}

export function formatSnoozeUntilLabel(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const timeStr = date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  if (sameDay) return i18n.t("inbox:snoozed.until", { time: timeStr });
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow =
    date.getFullYear() === tomorrow.getFullYear() &&
    date.getMonth() === tomorrow.getMonth() &&
    date.getDate() === tomorrow.getDate();
  if (isTomorrow) return i18n.t("inbox:snoozed.tomorrow", { time: timeStr });
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${timeStr}`;
}

export default function UnifiedInboxView({
  projects,
  sessions = [],
  initialTab = "action_needed",
  initialSummary = null,
  onOpenSession,
  onOpenMissionControlTaskQueue,
  onInboxSummaryChange,
}: UnifiedInboxViewProps) {
  const { t } = useTranslation("inbox");
  const [activeTab, setActiveTab] = useState<InboxTab>(initialTab);
  const [summary, setSummary] = useState<InboxSummary | null>(initialSummary);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [notificationsLoaded, setNotificationsLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState<string>("__all__");
  const [searchQuery, setSearchQuery] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [snoozedExpanded, setSnoozedExpanded] = useState(false);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [busyNotifIds, setBusyNotifIds] = useState<Record<string, boolean>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const [dismissedActionIds, setDismissedActionIds] = useState<Set<string>>(
    () => loadDismissedActionItemIds(),
  );
  const [optimisticallyResolvedIds, setOptimisticallyResolvedIds] = useState<
    Set<string>
  >(() => new Set());
  const loadSeqRef = useRef(0);
  const isMountedRef = useRef(true);
  const keyboardActionBusyRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => subscribeDismissedActionItemIds(setDismissedActionIds), []);

  const sessionOriginById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sessions) {
      const platform = getOriginPlatform(s);
      if (platform) map.set(s.id, platform);
    }
    return map;
  }, [sessions]);

  useEffect(() => {
    if (
      projectFilter !== "__all__" &&
      !projects.some((p) => p.id === projectFilter)
    ) {
      setProjectFilter("__all__");
    }
  }, [projects, projectFilter]);

  useEffect(() => {
    if (initialSummary && Array.isArray(initialSummary.dismissedActionItemIds)) {
      setDismissedActionIds(syncDismissedActionItemIdsFromSummary(initialSummary));
    }
  }, [initialSummary]);

  const handleDismissActionItem = useCallback((item: ActionNeededItem) => {
    const next = dismissActionItemAndSync(item.id);
    setDismissedActionIds(next);
  }, []);

  const onInboxSummaryChangeRef = useRef(onInboxSummaryChange);
  onInboxSummaryChangeRef.current = onInboxSummaryChange;

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  const projectChoices = useMemo(() => {
    const choices = [{ value: "__all__", name: t("filters.allProjects") }];
    for (const p of projects) {
      choices.push({ value: p.id, name: p.name });
    }
    return choices;
  }, [projects, t]);

  const loadInbox = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [nextSummary, nextNotifications] = await Promise.all([
        typeof getInboxSummary === "function"
          ? getInboxSummary()
          : Promise.resolve({
              actionNeededCount: 0,
              unreadNotificationsCount: 0,
              totalBadgeCount: 0,
              snoozedSessionsCount: 0,
              actionNeeded: [],
              snoozedSessions: [],
            } as InboxSummary),
        typeof listNotifications === "function"
          ? listNotifications({
              unreadOnly: unreadOnly || undefined,
              projectId:
                projectFilter !== "__all__" ? projectFilter : undefined,
              limit: 100,
            })
          : Promise.resolve([] as Notification[]),
      ]);
      if (!isMountedRef.current || seq !== loadSeqRef.current) return;
      setSummary(nextSummary);
      syncDismissedActionItemIdsFromSummary(nextSummary);
      const nextActiveIds = new Set(
        (nextSummary.actionNeeded ?? []).map((it) => it.id),
      );
      setOptimisticallyResolvedIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set<string>();
        for (const id of prev) {
          if (nextActiveIds.has(id)) next.add(id);
        }
        return next.size === prev.size ? prev : next;
      });
      onInboxSummaryChangeRef.current?.(nextSummary);
      setNotifications(Array.isArray(nextNotifications) ? nextNotifications : []);
      setNotificationsLoaded(true);
    } catch (err) {
      if (!isMountedRef.current || seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isMountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [projectFilter, unreadOnly]);

  const projectsLifecycleSignature = useMemo(
    () =>
      projects
        .map((p) => `${p.id}:${p.lifecycle_status ?? "active"}`)
        .join("|"),
    [projects],
  );
  const prevProjectsLifecycleRef = useRef(projectsLifecycleSignature);

  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  useEffect(() => {
    if (prevProjectsLifecycleRef.current === projectsLifecycleSignature) return;
    prevProjectsLifecycleRef.current = projectsLifecycleSignature;
    void loadInbox();
  }, [projectsLifecycleSignature, loadInbox]);

  useEffect(() => {
    let active = true;
    const unlisteners: Array<() => void> = [];
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleRefresh = () => {
      if (!active) return;
      if (refreshTimer !== null) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (active) void loadInbox();
      }, 25);
    };

    const register = (promise?: Promise<() => void>) => {
      if (!promise) return;
      void promise
        .then((fn) => {
          if (active) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});
    };

    if (typeof onInboxUpdated === "function") {
      register(
        onInboxUpdated(() => {
          scheduleRefresh();
        }),
      );
    }
    if (typeof onNotificationCreated === "function") {
      register(
        onNotificationCreated(() => {
          scheduleRefresh();
        }),
      );
    }
    if (typeof onNotificationUpdated === "function") {
      register(
        onNotificationUpdated(() => {
          scheduleRefresh();
        }),
      );
    }
    if (typeof onSessionSnoozeUpdated === "function") {
      register(
        onSessionSnoozeUpdated(() => {
          scheduleRefresh();
        }),
      );
    }
    if (typeof onWorkflowGateAwaiting === "function") {
      register(
        onWorkflowGateAwaiting(() => {
          scheduleRefresh();
        }),
      );
    }
    if (typeof onWorkflowGateResolved === "function") {
      register(
        onWorkflowGateResolved(() => {
          scheduleRefresh();
        }),
      );
    }
    if (typeof backendListen === "function") {
      register(
        backendListen("task-queue-updated", () => {
          scheduleRefresh();
        }),
      );
      register(
        backendListen("teamwork:task_updated", () => {
          scheduleRefresh();
        }),
      );
      register(
        backendListen("teamwork:run_updated", () => {
          scheduleRefresh();
        }),
      );
      register(
        backendListen("ws-reconnected", () => {
          scheduleRefresh();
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
  }, [loadInbox]);

  const filteredActionItems = useMemo(() => {
    const raw = summary?.actionNeeded ?? [];
    const q = searchQuery.trim().toLowerCase();
    return raw.filter((item) => {
      if (dismissedActionIds.has(item.id)) return false;
      if (optimisticallyResolvedIds.has(item.id)) return false;
      if (projectFilter !== "__all__" && item.projectId !== projectFilter) {
        return false;
      }
      if (q) {
        const notifKind =
          item.kind === "agent_notification"
            ? (item.payload as AgentNotificationActionPayload).kind
            : "";
        const gatePayload =
          item.kind === "workflow_approval_gate"
            ? (item.payload as WorkflowApprovalGateActionPayload)
            : null;
        const hay = [
          item.title,
          item.subtitle ?? "",
          item.projectName ?? "",
          item.sessionTitle ?? "",
          item.kind,
          notifKind,
          notifKind === "captain_milestone" ? "milestone" : "",
          gatePayload ? "gate approval workflow" : "",
          gatePayload?.workflowName ?? "",
          gatePayload?.stageName ?? "",
          gatePayload?.prompt ?? "",
          gatePayload?.summary ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    summary,
    projectFilter,
    searchQuery,
    dismissedActionIds,
    optimisticallyResolvedIds,
  ]);

  const filteredNotifications = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return notifications.filter((n) => {
      if (projectFilter !== "__all__" && n.projectId !== projectFilter) {
        return false;
      }
      if (unreadOnly && n.readAt) return false;
      if (q) {
        const projName = n.projectId
          ? (projectById.get(n.projectId)?.name ?? "")
          : "";
        const hay = [n.title, n.body, n.kind, projName].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [notifications, projectFilter, unreadOnly, searchQuery, projectById]);

  useEffect(() => {
    if (filteredActionItems.length === 0) {
      setSelectedIndex(0);
    } else if (selectedIndex >= filteredActionItems.length) {
      setSelectedIndex(filteredActionItems.length - 1);
    }
  }, [filteredActionItems.length, selectedIndex]);

  const selectedActionItem = filteredActionItems[selectedIndex] ?? null;

  const canQuickApproveSelected =
    canQuickApproveActionNeededItem(selectedActionItem);

  const canInlineReplySelected = Boolean(
    selectedActionItem &&
      (selectedActionItem.kind === "workflow_approval_gate" ||
        (selectedActionItem.kind === "pending_question" &&
          countPendingQuestions(
            selectedActionItem.payload as PendingQuestionActionPayload,
          ) <= 1) ||
        (selectedActionItem.kind === "agent_notification" &&
          Boolean(
            selectedActionItem.sessionId ||
              parseCaptainMilestoneActionPayload(
                (selectedActionItem.payload as AgentNotificationActionPayload)
                  .actionPayloadJson,
              ).captainSessionId,
          ))),
  );

  const handleResolveWorkflowGate = useCallback(
    async (
      item: ActionNeededItem,
      decision: WorkflowGateDecision,
      note?: string,
      routeTo?: string | null,
    ) => {
      const payload = item.payload as WorkflowApprovalGateActionPayload;
      setOptimisticallyResolvedIds((prev) => {
        const next = new Set(prev);
        next.add(item.id);
        return next;
      });
      setError(null);
      try {
        await resolveWorkflowGate({
          runId: payload.runId,
          taskId: payload.taskId,
          decision,
          note: note?.trim() ? note.trim() : undefined,
          routeTo: routeTo ?? undefined,
        });
        await loadInbox();
      } catch (err) {
        setOptimisticallyResolvedIds((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        throw err;
      }
    },
    [loadInbox],
  );

  const jumpToActionItem = useCallback(
    (item: ActionNeededItem) => {
      if (item.kind === "workflow_approval_gate") {
        const p = item.payload as WorkflowApprovalGateActionPayload;
        const target = item.sessionId || p.sessionId;
        if (target) {
          onOpenSession(target, item.projectId);
        }
        return;
      }
      if (item.kind === "teamwork_blocked") {
        const p = item.payload as TeamworkBlockedActionPayload;
        const target = p.workerSessionId || p.sessionId || item.sessionId;
        if (target) {
          onOpenSession(target, item.projectId);
        }
        return;
      }
      if (item.kind === "task_needs_review") {
        const p = item.payload as TaskNeedsReviewActionPayload;
        if (p.sessionId || item.sessionId) {
          onOpenSession((p.sessionId || item.sessionId)!, item.projectId);
        } else {
          onOpenMissionControlTaskQueue?.(item.projectId);
        }
        return;
      }
      const notifPayload =
        item.kind === "agent_notification"
          ? (item.payload as AgentNotificationActionPayload)
          : null;
      const notifMeta = notifPayload
        ? parseCaptainMilestoneActionPayload(notifPayload.actionPayloadJson)
        : null;
      const questionMessageId =
        item.kind === "pending_question"
          ? (() => {
              const mid = (item.payload as PendingQuestionActionPayload)?.messageId;
              return typeof mid === "string" && mid.trim() ? mid.trim() : null;
            })()
          : null;
      const targetMessageId = notifMeta?.messageId ?? questionMessageId ?? null;
      const targetNotificationId = notifPayload?.notificationId ?? null;
      const targetSession = item.sessionId || notifMeta?.captainSessionId;
      if (targetSession) {
        if (targetMessageId || targetNotificationId) {
          const opts: OpenSessionTargetOptions = {};
          if (targetMessageId) opts.messageId = targetMessageId;
          if (targetNotificationId) opts.notificationId = targetNotificationId;
          onOpenSession(targetSession, item.projectId, opts);
        } else {
          onOpenSession(targetSession, item.projectId);
        }
      }
    },
    [onOpenSession, onOpenMissionControlTaskQueue],
  );

  const keyboardStateRef = useRef({
    activeTab,
    filteredActionItems,
    selectedIndex,
    jumpToActionItem,
    loadInbox,
    handleDismissActionItem,
    handleResolveWorkflowGate,
  });
  keyboardStateRef.current = {
    activeTab,
    filteredActionItems,
    selectedIndex,
    jumpToActionItem,
    loadInbox,
    handleDismissActionItem,
    handleResolveWorkflowGate,
  };

  // Keyboard navigation in Action Needed tab
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const {
        activeTab: currentTab,
        filteredActionItems: currentItems,
        selectedIndex: currentIndex,
        jumpToActionItem: currentJump,
        loadInbox: currentLoadInbox,
        handleDismissActionItem: currentDismiss,
        handleResolveWorkflowGate: currentResolveGate,
      } = keyboardStateRef.current;
      if (currentTab !== "action_needed") return;
      if (isComposingEvent(e)) return;
      if (isEditableElement(e.target)) return;
      if (hasOpenModalDialog()) return;
      if (currentItems.length === 0) return;

      const noMods = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;

      if (e.key === "ArrowDown" || (noMods && e.key.toLowerCase() === "j")) {
        e.preventDefault();
        setSelectedIndex((prev) =>
          Math.min(currentItems.length - 1, prev + 1),
        );
      } else if (e.key === "ArrowUp" || (noMods && e.key.toLowerCase() === "k")) {
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(0, prev - 1));
      } else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (isInteractiveControl(e.target)) return;
        const current = currentItems[currentIndex];
        if (current) {
          e.preventDefault();
          currentJump(current);
        }
      } else if (
        e.key.toLowerCase() === "a" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        if (keyboardActionBusyRef.current) return;
        const current = currentItems[currentIndex];
        if (current && canQuickApproveActionNeededItem(current)) {
          e.preventDefault();
          keyboardActionBusyRef.current = true;
          const runPromise =
            current.kind === "workflow_approval_gate"
              ? currentResolveGate(current, "approve").then(() => false)
              : quickApproveActionNeededItem(current);
          void runPromise
            .then((handled) => {
              if (handled) void currentLoadInbox();
            })
            .catch((err) => {
              setError(err instanceof Error ? err.message : String(err));
            })
            .finally(() => {
              keyboardActionBusyRef.current = false;
            });
        }
      } else if (
        (e.key.toLowerCase() === "r" || e.key === "/") &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        const input = document.querySelector<HTMLInputElement>(
          '[data-selected="true"] [data-action-inline-input="true"]',
        );
        if (input) {
          e.preventDefault();
          input.focus();
        }
      } else if (
        e.key.toLowerCase() === "d" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        if (keyboardActionBusyRef.current) return;
        const current = currentItems[currentIndex];
        if (!current) return;
        if (current.kind === "workflow_approval_gate") {
          e.preventDefault();
          const abortBtn = document.querySelector<HTMLButtonElement>(
            '[data-selected="true"] [data-workflow-gate-abort-trigger="true"]',
          );
          if (abortBtn) {
            abortBtn.click();
          }
        } else if (current.kind === "pending_permission") {
          e.preventDefault();
          keyboardActionBusyRef.current = true;
          void runPermissionResolution(
            current.payload as PendingPermissionActionPayload,
            "deny",
          )
            .then(() => void currentLoadInbox())
            .catch((err) =>
              setError(err instanceof Error ? err.message : String(err)),
            )
            .finally(() => {
              keyboardActionBusyRef.current = false;
            });
        } else if (current.kind === "agent_notification") {
          e.preventDefault();
          const p = current.payload as AgentNotificationActionPayload;
          keyboardActionBusyRef.current = true;
          void dismissNotification(p.notificationId)
            .then(() => void currentLoadInbox())
            .catch((err) =>
              setError(err instanceof Error ? err.message : String(err)),
            )
            .finally(() => {
              keyboardActionBusyRef.current = false;
            });
        } else {
          e.preventDefault();
          currentDismiss(current);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleMarkRead = async (id: string) => {
    setBusyNotifIds((prev) => ({ ...prev, [id]: true }));
    try {
      await markNotificationRead(id);
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyNotifIds((prev) => ({ ...prev, [id]: false }));
    }
  };

  const handleDismissNotif = async (id: string) => {
    setBusyNotifIds((prev) => ({ ...prev, [id]: true }));
    try {
      await dismissNotification(id);
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyNotifIds((prev) => ({ ...prev, [id]: false }));
    }
  };

  const handleReplyNotif = async (notif: Notification) => {
    const msg = (replyDrafts[notif.id] ?? "").trim();
    if (!msg) return;
    setBusyNotifIds((prev) => ({ ...prev, [notif.id]: true }));
    try {
      await replyToNotification(notif.id, msg);
      setReplyDrafts((prev) => ({ ...prev, [notif.id]: "" }));
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyNotifIds((prev) => ({ ...prev, [notif.id]: false }));
    }
  };

  const handleMarkAllRead = async () => {
    setBulkBusy(true);
    try {
      await markAllNotificationsRead(
        projectFilter !== "__all__" ? projectFilter : null,
      );
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  };

  const handleDismissAll = async () => {
    setBulkBusy(true);
    try {
      await dismissAllNotifications(
        projectFilter !== "__all__" ? projectFilter : null,
      );
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  };

  const handleUnsnooze = async (sessionId: string) => {
    setBusyNotifIds((prev) => ({ ...prev, [`snooze:${sessionId}`]: true }));
    try {
      await unsnoozeSession(sessionId);
      await loadInbox();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyNotifIds((prev) => ({ ...prev, [`snooze:${sessionId}`]: false }));
    }
  };

  const actionCount = useMemo(
    () =>
      (summary?.actionNeeded ?? []).filter(
        (item) =>
          !dismissedActionIds.has(item.id) &&
          !optimisticallyResolvedIds.has(item.id),
      ).length,
    [summary, dismissedActionIds, optimisticallyResolvedIds],
  );
  const unreadNotifCount = summary?.unreadNotificationsCount ?? 0;
  const snoozedSessions = summary?.snoozedSessions ?? [];
  const hasActiveActionFilters =
    searchQuery.trim().length > 0 || projectFilter !== "__all__";
  const hasActiveNotifFilters =
    searchQuery.trim().length > 0 || projectFilter !== "__all__" || unreadOnly;
  const hasUnreadFilteredNotifications = useMemo(
    () => filteredNotifications.some((n) => !n.readAt),
    [filteredNotifications],
  );

  return (
    <div
      data-testid="unified-inbox-view"
      className="h-full flex flex-col bg-background overflow-hidden"
    >
      {/* Top Header */}
      <header className="px-3 md:px-5 py-1.5 md:py-3 border-b border-border/80 bg-card/40 flex flex-nowrap md:flex-wrap items-center justify-between gap-1.5 md:gap-3 shrink-0">
        <div className="flex items-center gap-x-2 md:gap-x-3 gap-y-1.5 md:flex-wrap min-w-0">
          <div className="hidden md:flex items-center gap-2">
            <Inbox className="h-4 w-4 text-primary shrink-0" />
            <h1 className="text-base font-semibold text-foreground tracking-tight whitespace-nowrap">
              {t("header.title")}
            </h1>
          </div>

          <div
            role="tablist"
            aria-label={t("header.sectionsAriaLabel")}
            className="inline-flex items-center rounded-lg border border-border/80 bg-muted/40 p-0.5 max-w-full min-w-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "action_needed"}
              onClick={() => setActiveTab("action_needed")}
              className={cn(
                "px-2 md:px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1 md:gap-1.5 transition-colors cursor-pointer whitespace-nowrap",
                activeTab === "action_needed"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>{t("header.tabs.actionNeeded")}</span>
              {actionCount > 0 && (
                <span
                  data-testid="inbox-tab-action-count"
                  className="px-1.5 py-0 rounded-full bg-amber-500/20 text-amber-500 text-[10px] font-semibold tabular-nums"
                >
                  {actionCount}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "notifications"}
              onClick={() => setActiveTab("notifications")}
              className={cn(
                "px-2 md:px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1 md:gap-1.5 transition-colors cursor-pointer whitespace-nowrap",
                activeTab === "notifications"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span>{t("header.tabs.notifications")}</span>
              {unreadNotifCount > 0 && (
                <span
                  data-testid="inbox-tab-notif-count"
                  className="px-1.5 py-0 rounded-full bg-primary/15 text-primary text-[10px] font-semibold tabular-nums"
                >
                  {unreadNotifCount}
                </span>
              )}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1 md:gap-2 shrink-0">
          {activeTab === "action_needed" && filteredActionItems.length > 0 && (
            <span
              data-testid="inbox-keyboard-hints"
              className="hidden lg:inline-flex items-center gap-1.5 text-[11px] text-muted-foreground"
            >
              <kbd className="px-1 py-0.5 rounded bg-muted/70 font-mono text-[10px]">
                ↑↓
              </kbd>
              <span>{t("header.keyboardHints.navigate")}</span>
              <kbd className="px-1 py-0.5 rounded bg-muted/70 font-mono text-[10px]">
                Enter
              </kbd>
              <span>{t("header.keyboardHints.jump")}</span>
              {canQuickApproveSelected && (
                <>
                  <kbd className="px-1 py-0.5 rounded bg-muted/70 font-mono text-[10px] text-foreground">
                    A
                  </kbd>
                  <span className="text-foreground/90">
                    {t("header.keyboardHints.quickApprove")}
                  </span>
                </>
              )}
              {canInlineReplySelected && (
                <>
                  <kbd className="px-1 py-0.5 rounded bg-muted/70 font-mono text-[10px] text-foreground">
                    R
                  </kbd>
                  <span className="text-foreground/90">
                    {t("header.keyboardHints.reply")}
                  </span>
                </>
              )}
            </span>
          )}
          <Button
            type="button"
            size="xs"
            variant={
              mobileFiltersOpen ||
              (activeTab === "action_needed"
                ? hasActiveActionFilters
                : hasActiveNotifFilters)
                ? "secondary"
                : "outline"
            }
            data-testid="inbox-mobile-filter-toggle"
            aria-label={t("header.toggleFiltersAriaLabel")}
            aria-expanded={mobileFiltersOpen}
            onClick={() => setMobileFiltersOpen((v) => !v)}
            className="md:hidden h-7 px-2 relative"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            {(activeTab === "action_needed"
              ? hasActiveActionFilters
              : hasActiveNotifFilters) && (
              <span
                aria-hidden="true"
                className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-primary"
              />
            )}
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={loading}
            onClick={() => void loadInbox()}
            aria-label={t("header.refreshAriaLabel")}
            className="h-7 px-2 md:px-2.5"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5 md:mr-1", loading && "animate-spin")}
            />
            <span className="hidden md:inline">{t("header.refresh")}</span>
          </Button>
        </div>
      </header>

      {/* Filter Toolbar (aligned with main content container) */}
      <div
        data-testid="inbox-filter-toolbar"
        className={cn(
          mobileFiltersOpen ? "block" : "hidden md:block",
          "border-b border-border/60 bg-card/20 shrink-0",
        )}
      >
        <div className="px-3 sm:px-5 py-2.5 max-w-3xl mx-auto w-full flex flex-wrap items-center justify-between gap-2">
          <div
            className={cn(
              "flex flex-wrap items-center gap-2 flex-1 min-w-0",
              activeTab === "action_needed" && "w-full justify-between",
            )}
          >
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("filters.searchPlaceholder")}
              aria-label={t("filters.searchAriaLabel")}
              className="h-7 flex-1 min-w-[140px] sm:flex-none sm:w-64 text-xs"
            />
            <div className="flex-1 min-w-[130px] sm:flex-none sm:w-44">
              <SearchableConfigSelect
                ariaLabel={t("filters.projectAriaLabel")}
                optionName={t("filters.projectOptionName")}
                choices={projectChoices}
                value={projectFilter}
                onChange={setProjectFilter}
                variant="compact"
              />
            </div>
          </div>

          {activeTab === "notifications" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                aria-pressed={unreadOnly}
                onClick={() => setUnreadOnly((v) => !v)}
                className={cn(
                  "px-2.5 py-1 rounded-md border text-xs font-medium transition-colors cursor-pointer",
                  unreadOnly
                    ? "border-primary/40 bg-primary/15 text-primary"
                    : "border-border bg-muted/40 text-muted-foreground hover:text-foreground",
                )}
              >
                {t("filters.unreadOnly")}
              </button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={bulkBusy || !hasUnreadFilteredNotifications}
                onClick={() => void handleMarkAllRead()}
              >
                <CheckCheck className="h-3.5 w-3.5 mr-1" />
                {t("filters.markAllRead")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={bulkBusy || filteredNotifications.length === 0}
                onClick={() => void handleDismissAll()}
              >
                <Trash2 className="h-3.5 w-3.5 mr-1" />
                {t("filters.dismissAll")}
              </Button>
            </div>
          )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="mx-3 sm:mx-5 mt-3 px-3 py-2 rounded-lg border border-destructive/40 bg-destructive/10 text-destructive text-xs flex items-center justify-between gap-2 shrink-0"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </span>
          <button
            type="button"
            aria-label={t("errors.dismissAriaLabel")}
            title={t("errors.dismissAriaLabel")}
            onClick={() => setError(null)}
            className="p-0.5 rounded hover:bg-destructive/20 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <OverlayScrollArea
        className="flex-1 min-h-0"
        contentClassName="p-2.5 sm:p-5 space-y-3 sm:space-y-4 max-w-3xl mx-auto w-full"
      >
        {activeTab === "action_needed" ? (
          <>
            {loading && summary === null ? (
              <div
                data-testid="inbox-action-loading"
                className="rounded-xl border border-border/70 bg-card/40 p-10 text-center space-y-2"
              >
                <Loader2 className="h-7 w-7 text-muted-foreground mx-auto animate-spin" />
                <p className="text-xs text-muted-foreground">
                  {t("actionNeeded.loading")}
                </p>
              </div>
            ) : filteredActionItems.length === 0 &&
              actionCount > 0 &&
              hasActiveActionFilters ? (
              <div
                data-testid="inbox-action-filtered-empty"
                className="rounded-xl border border-border/70 bg-card/40 p-10 text-center space-y-2"
              >
                <Inbox className="h-8 w-8 text-muted-foreground mx-auto opacity-70" />
                <h2 className="text-sm font-semibold text-foreground">
                  {t("actionNeeded.filteredEmptyTitle")}
                </h2>
                <p className="text-xs text-muted-foreground max-w-md mx-auto">
                  {t("actionNeeded.filteredEmptyDescription", {
                    count: actionCount,
                  })}
                </p>
                <div className="pt-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      setSearchQuery("");
                      setProjectFilter("__all__");
                    }}
                  >
                    {t("filters.clearFilters")}
                  </Button>
                </div>
              </div>
            ) : filteredActionItems.length === 0 ? (
              <div
                data-testid="inbox-action-empty"
                className="rounded-xl border border-border/70 bg-card/40 p-10 text-center space-y-2"
              >
                <CheckCircle2 className="h-8 w-8 text-emerald-500 mx-auto opacity-85" />
                <h2 className="text-sm font-semibold text-foreground">
                  {t("actionNeeded.emptyTitle")}
                </h2>
                <p className="text-xs text-muted-foreground max-w-md mx-auto">
                  {t("actionNeeded.emptyDescription")}
                </p>
                {unreadNotifCount > 0 && (
                  <div className="pt-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => setActiveTab("notifications")}
                    >
                      <Bell className="h-3.5 w-3.5 mr-1.5" />
                      {t("actionNeeded.viewUnreadNotifications", {
                        count: unreadNotifCount,
                      })}
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <div
                data-testid="inbox-action-list"
                className="space-y-2.5 min-w-0"
              >
                {filteredActionItems.map((item, idx) => {
                  const resolvedOrigin =
                    getOriginPlatform(item) ??
                    (item.sessionId
                      ? sessionOriginById.get(item.sessionId) ?? null
                      : null);
                  return (
                    <ActionNeededCard
                      key={item.id}
                      item={item}
                      originPlatform={resolvedOrigin}
                      selected={idx === selectedIndex}
                      hoverJumpButton
                      onSelect={() => setSelectedIndex(idx)}
                      onOpenSession={onOpenSession}
                      onOpenTaskReview={(_taskId, pid) =>
                        onOpenMissionControlTaskQueue?.(pid)
                      }
                      onDismissItem={handleDismissActionItem}
                      onResolveWorkflowGate={handleResolveWorkflowGate}
                      onResolved={loadInbox}
                      onError={setError}
                    />
                  );
                })}
              </div>
            )}

            {/* Snoozed Sessions Drawer */}
            {snoozedSessions.length > 0 && (
              <section
                data-testid="inbox-snoozed-section"
                className="rounded-xl border border-border/70 bg-card/30 overflow-hidden"
              >
                <button
                  type="button"
                  aria-expanded={snoozedExpanded}
                  onClick={() => setSnoozedExpanded((v) => !v)}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent/40 transition-colors cursor-pointer"
                >
                  <span className="inline-flex items-center gap-2">
                    {snoozedExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    <Clock className="h-3.5 w-3.5" />
                    <span>
                      {t("snoozed.sectionTitle", {
                        count: snoozedSessions.length,
                      })}
                    </span>
                  </span>
                  <span className="hidden sm:inline text-[11px] opacity-75">
                    {t("snoozed.sectionHint")}
                  </span>
                </button>
                {snoozedExpanded && (
                  <div className="px-3.5 pb-3 space-y-1.5 border-t border-border/50 pt-2">
                    {snoozedSessions.map((s) => (
                      <div
                        key={s.sessionId}
                        data-testid={`inbox-snoozed-item-${s.sessionId}`}
                        className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-card/60 px-3 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-medium text-foreground truncate">
                              {s.title}
                            </span>
                            {(getOriginPlatform(s) ??
                              sessionOriginById.get(s.sessionId)) && (
                              <OriginPlatformBadge
                                platform={
                                  getOriginPlatform(s) ??
                                  sessionOriginById.get(s.sessionId)
                                }
                                compact
                                testId={`inbox-snoozed-origin-badge-${s.sessionId}`}
                              />
                            )}
                          </div>
                          <div className="text-[11px] text-muted-foreground">
                            {s.projectName ? `${s.projectName} · ` : ""}
                            {formatSnoozeUntilLabel(s.snoozedUntil)}
                          </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() =>
                              onOpenSession(s.sessionId, s.projectId)
                            }
                          >
                            {t("snoozed.open")}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={Boolean(
                              busyNotifIds[`snooze:${s.sessionId}`],
                            )}
                            onClick={() => void handleUnsnooze(s.sessionId)}
                          >
                            {t("snoozed.unsnooze")}
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}
          </>
        ) : loading && !notificationsLoaded ? (
          <div
            data-testid="inbox-notifications-loading"
            className="rounded-xl border border-border/70 bg-card/40 p-10 text-center space-y-2"
          >
            <Loader2 className="h-7 w-7 text-muted-foreground mx-auto animate-spin" />
            <p className="text-xs text-muted-foreground">
              {t("notifications.loading")}
            </p>
          </div>
        ) : filteredNotifications.length === 0 ? (
          <div
            data-testid="inbox-notifications-empty"
            className="rounded-xl border border-border/70 bg-card/40 p-10 text-center space-y-2"
          >
            <BellOff className="h-8 w-8 text-muted-foreground mx-auto opacity-60" />
            <h2 className="text-sm font-semibold text-foreground">
              {hasActiveNotifFilters
                ? t("notifications.filteredEmptyTitle")
                : t("notifications.emptyTitle")}
            </h2>
            <p className="text-xs text-muted-foreground">
              {unreadOnly
                ? t("notifications.emptyUnreadDescription")
                : hasActiveNotifFilters
                  ? t("notifications.emptyFilteredDescription")
                  : t("notifications.emptyDefaultDescription")}
            </p>
            {hasActiveNotifFilters && (
              <div className="pt-1">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setSearchQuery("");
                    setProjectFilter("__all__");
                    setUnreadOnly(false);
                  }}
                >
                  {t("filters.clearFilters")}
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div data-testid="inbox-notifications-list" className="space-y-2">
            {filteredNotifications.map((notif) => {
              const isUnread = !notif.readAt;
              const isAction = notif.urgency === "action_needed";
              const isMilestone = notif.kind === "captain_milestone";
              const notifMeta = parseCaptainMilestoneActionPayload(
                notif.actionPayloadJson,
              );
              const milestoneMeta = isMilestone ? notifMeta : null;
              const targetSessionId =
                notif.sessionId || notifMeta.captainSessionId || null;
              const targetMessageId = notifMeta.messageId;
              const isBusy = Boolean(busyNotifIds[notif.id]);
              const projName = notif.projectId
                ? projectById.get(notif.projectId)?.name
                : null;
              const draft = replyDrafts[notif.id] ?? "";
              const showNotifBody = Boolean(
                notif.body &&
                  stripMarkdownToPlainText(notif.body).toLowerCase() !==
                    stripMarkdownToPlainText(notif.title).toLowerCase(),
              );

              return (
                <div
                  key={notif.id}
                  data-testid={`inbox-notification-${notif.id}`}
                  className={cn(
                    "rounded-lg border p-3.5 space-y-2 transition-colors",
                    isMilestone
                      ? isUnread
                        ? "border-emerald-500/40 bg-card"
                        : "border-emerald-500/25 bg-card/50 opacity-85"
                      : isUnread
                        ? "border-primary/35 bg-card"
                        : "border-border/70 bg-card/50 opacity-85",
                  )}
                >
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-start gap-1.5 min-w-0">
                        {isUnread && (
                          <span
                            aria-label={t("notifications.unreadAriaLabel")}
                            className={cn(
                              "h-2 w-2 rounded-full shrink-0 mt-1.5",
                              isMilestone
                                ? "bg-emerald-500"
                                : isAction
                                  ? "bg-amber-500"
                                  : "bg-primary",
                            )}
                          />
                        )}
                        {isMilestone ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                        ) : (
                          <Bell className="h-3.5 w-3.5 text-muted-foreground shrink-0 mt-0.5" />
                        )}
                        <MarkdownMessage
                          content={notif.title}
                          variant="inline"
                          stopLinkPropagation
                          sessionId={targetSessionId ?? undefined}
                          title={stripMarkdownToPlainText(notif.title)}
                          className="text-[13px] font-semibold text-foreground leading-snug line-clamp-2 break-words"
                        />
                      </div>
                      <div className="flex items-center gap-1.5 flex-wrap text-[11px] text-muted-foreground">
                        <span
                          className={cn(
                            "px-1.5 py-0 rounded-full border text-[10px] font-medium shrink-0",
                            isMilestone
                              ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                              : isAction
                                ? "border-amber-500/40 bg-amber-500/15 text-amber-500"
                                : "border-border bg-muted/60 text-muted-foreground",
                          )}
                        >
                          {isMilestone
                            ? t("notifications.badges.milestone")
                            : isAction
                              ? t("notifications.badges.actionNeeded")
                              : t("notifications.badges.info")}
                        </span>
                        {targetSessionId &&
                          sessionOriginById.get(targetSessionId) && (
                            <OriginPlatformBadge
                              platform={sessionOriginById.get(targetSessionId)}
                              compact
                              testId={`inbox-notif-origin-badge-${notif.id}`}
                            />
                          )}
                        {projName && (
                          <span className="font-medium text-foreground/80">
                            {projName}
                          </span>
                        )}
                        {projName && <span>·</span>}
                        <span>{formatRelativeTime(notif.createdAt)}</span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1 sm:shrink-0 sm:justify-end">
                      {targetSessionId && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            const opts: OpenSessionTargetOptions = {
                              notificationId: notif.id,
                            };
                            if (targetMessageId) {
                              opts.messageId = targetMessageId;
                            }
                            onOpenSession(targetSessionId, notif.projectId, opts);
                          }}
                        >
                          {targetMessageId
                            ? t("notifications.jumpToMessage")
                            : isMilestone
                              ? t("notifications.jumpToCaptain")
                              : t("notifications.jump")}
                          <ArrowUpRight className="h-3 w-3 ml-0.5" />
                        </Button>
                      )}
                      {isUnread && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={isBusy}
                          aria-label={t("notifications.markAsReadAriaLabel", {
                            title: stripMarkdownToPlainText(notif.title),
                          })}
                          title={t("notifications.markAsReadTitle")}
                          onClick={() => void handleMarkRead(notif.id)}
                        >
                          <Check className="h-3.5 w-3.5" />
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={isBusy}
                        aria-label={t("notifications.dismissAriaLabel", {
                          title: stripMarkdownToPlainText(notif.title),
                        })}
                        title={t("notifications.dismissTitle")}
                        onClick={() => void handleDismissNotif(notif.id)}
                      >
                        <X className="h-3.5 w-3.5 text-muted-foreground" />
                      </Button>
                    </div>
                  </div>

                  {showNotifBody && notif.body && (
                    <MarkdownMessage
                      content={notif.body}
                      variant="compact"
                      preserveLineBreaks
                      stopLinkPropagation
                      sessionId={targetSessionId ?? undefined}
                      className="text-xs text-muted-foreground line-clamp-6"
                    />
                  )}

                  {isMilestone &&
                    milestoneMeta &&
                    milestoneMeta.suggestedActions.length > 0 && (
                      <div
                        data-testid={`inbox-notif-suggested-actions-${notif.id}`}
                        className="flex flex-wrap gap-1.5"
                      >
                        {milestoneMeta.suggestedActions.map((action, idx) => (
                          <button
                            key={`${action.label}:${idx}`}
                            type="button"
                            disabled={isBusy}
                            title={stripMarkdownToPlainText(action.prompt)}
                            onClick={async () => {
                              setBusyNotifIds((prev) => ({
                                ...prev,
                                [notif.id]: true,
                              }));
                              try {
                                await replyToNotification(
                                  notif.id,
                                  action.prompt,
                                );
                                await loadInbox();
                              } catch (err) {
                                setError(
                                  err instanceof Error
                                    ? err.message
                                    : String(err),
                                );
                              } finally {
                                setBusyNotifIds((prev) => ({
                                  ...prev,
                                  [notif.id]: false,
                                }));
                              }
                            }}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50"
                          >
                            {action.label}
                          </button>
                        ))}
                      </div>
                    )}

                  {targetSessionId && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleReplyNotif(notif);
                      }}
                      className="flex items-center gap-1.5 pt-1"
                    >
                      <Input
                        value={draft}
                        onChange={(e) =>
                          setReplyDrafts((prev) => ({
                            ...prev,
                            [notif.id]: e.target.value,
                          }))
                        }
                        placeholder={
                          isMilestone
                            ? t("notifications.replyToCaptainPlaceholder")
                            : t("notifications.replyToSessionPlaceholder")
                        }
                        aria-label={t("notifications.replyAriaLabel", {
                          title: stripMarkdownToPlainText(notif.title),
                        })}
                        className="h-7 text-xs flex-1"
                      />
                      <Button
                        type="submit"
                        size="xs"
                        variant="secondary"
                        disabled={isBusy || !draft.trim()}
                      >
                        {isBusy ? (
                          <Loader2 className="h-3 w-3 animate-spin mr-1" />
                        ) : (
                          <Send className="h-3 w-3 mr-1" />
                        )}
                        {t("notifications.reply")}
                      </Button>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </OverlayScrollArea>

      {activeTab === "action_needed" && (
        <div
          data-testid="inbox-keyboard-legend"
          className="hidden sm:flex items-center flex-wrap gap-x-3 gap-y-1 px-4 py-1.5 border-t border-border/60 bg-muted/20 text-[11px] text-muted-foreground shrink-0"
        >
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">j</kbd>
            <span>/</span>
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">k</kbd>
            <span className="text-muted-foreground/70">·</span>
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">↑</kbd>
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">↓</kbd>
            <span className="ml-0.5">{t("keyboardLegend.navigate")}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">Enter</kbd>
            <span>{t("keyboardLegend.open")}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">a</kbd>
            <span>{t("keyboardLegend.approve")}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">d</kbd>
            <span>{t("keyboardLegend.dismiss")}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">r</kbd>
            <span>/</span>
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">/</kbd>
            <span>{t("keyboardLegend.reply")}</span>
          </span>
          <span className="inline-flex items-center gap-1 ml-auto">
            <kbd className="px-1 py-0.5 rounded border border-border bg-muted font-mono text-[10px] text-foreground">?</kbd>
            <span>{t("keyboardLegend.shortcuts")}</span>
          </span>
        </div>
      )}
    </div>
  );
}
