import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Archive,
  ArchiveRestore,
  ArrowUpDown,
  BarChart3,
  BellOff,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock,
  Columns2,
  Compass,
  Download,
  EyeOff,
  FoldVertical,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitPullRequest,
  Inbox,
  Layers,
  LayoutDashboard,
  ListTodo,
  Loader2,
  MessageSquare,
  Moon,
  MoreHorizontal,
  PauseCircle,
  Pencil,
  Pin,
  PinOff,
  PlayCircle,
  Plug,
  Plus,
  Server,
  Settings,
  Sparkles,
  Sun,
  Tag as TagIcon,
  Trash2,
  UnfoldVertical,
  Users,
  Workflow,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  Project,
  ProjectActivitySummary,
  ProjectLifecycleStatus,
  Session,
  Tag,
  UiPreferencesUpdatedEvent,
  WorkerNode,
} from "../types";
import { getWorkerKindLabel, getWorkerKindStyle } from "./SessionWorkerPill";
import OriginPlatformBadge, { getOriginPlatform } from "./OriginPlatformBadge";
import { cn } from "../lib/utils";
import {
  getPinnedSessions,
  pickDirectory,
  setPinnedSessions,
  togglePinSession as apiTogglePinSession,
} from "../api";
import { backendListen, isLocalBackend } from "../backend";
import {
  hasStoredPinnedSessions,
  loadPinnedSessions,
  sanitizePinnedSessionIds,
  savePinnedSessionsToStorage,
  type WorkspaceShortcutId,
  type WorkspaceShortcuts,
} from "../settings";
import RemotePathPickerModal from "./RemotePathPickerModal";
import TagManagerModal, { TAG_COLOR_SWATCHES } from "./TagManagerModal";
import CaptainScopePicker from "./captain/CaptainScopePicker";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { OverlayScrollArea } from "./OverlayScrollArea";

export function stripWorkerTitleSuffix(
  title: string,
  workerName?: string | null,
  workerOs?: string | null,
): string {
  let result = title;
  const candidates: string[] = [];
  if (workerName && workerName.trim()) {
    candidates.push(workerName.trim());
  }
  if (workerOs && workerOs.trim()) {
    candidates.push(workerOs.trim());
  }
  candidates.push("Linux", "macOS", "Windows");
  for (const label of candidates) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\s*\\(${escaped}\\)$`, "i");
    if (re.test(result)) {
      const stripped = result.replace(re, "").trim();
      if (stripped.length > 0) {
        result = stripped;
        break;
      }
    }
  }
  return result;
}

export interface SessionActivity {
  isLoading: boolean;
  hasPendingPermission: boolean;
  isPromptLoading?: boolean;
  isTeamworkRunning?: boolean;
  isTaskRunning?: boolean;
  mode?: string | null;
  model?: string | null;
  completionState?: "finished" | "error" | null;
  completionPulseUntil?: number | null;
}

export function isTeamworkStatusWorking(status?: string | null): boolean {
  return status === "planning" || status === "running" || status === "synthesizing";
}

type StatusFilter = "all" | "working" | "approval";
type SidebarViewMode = "grouped" | "recent";
export type ProjectSortMode = "activity" | "updated" | "manual" | "name";
const DEFAULT_SECTION_CAP = 5;
const QUICK_CHATS_DEFAULT_CAP = 3;
const EXPANDED_PROJECTS_STORAGE_KEY = "helix_sidebar_expanded_projects";
const CAPTAINS_EXPANDED_STORAGE_KEY = "helix_sidebar_captains_expanded";
const QUICK_CHATS_EXPANDED_STORAGE_KEY = "helix_sidebar_quick_chats_expanded";
const PROJECT_SORT_STORAGE_KEY = "helix_sidebar_project_sort";
const SESSION_DRAG_MIME = "application/x-helix-session-id";
const DRAG_HOVER_EXPAND_MS = 450;

const PROJECT_SORT_OPTIONS: Array<{ id: ProjectSortMode; label: string }> = [
  { id: "activity", label: "Activity" },
  { id: "updated", label: "Recently Updated" },
  { id: "manual", label: "Manual Order" },
  { id: "name", label: "Name" },
];

const MONOGRAM_PALETTE = [
  "bg-rose-500/20 text-rose-400 border-rose-500/30",
  "bg-primary/20 text-primary border-primary/30",
  "bg-amber-500/20 text-amber-400 border-amber-500/30",
  "bg-emerald-500/20 text-emerald-400 border-emerald-500/30",
  "bg-violet-500/20 text-violet-400 border-violet-500/30",
  "bg-cyan-500/20 text-cyan-400 border-cyan-500/30",
];

export function projectMonogram(name: string): {
  initials: string;
  colorClass: string;
} {
  const words = name.trim().split(/[\s\-_/]+/).filter(Boolean);
  const initials =
    words.length >= 2
      ? `${words[0][0]}${words[1][0]}`.toUpperCase()
      : (words[0]?.slice(0, 2) || "P").toUpperCase();
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return {
    initials,
    colorClass: MONOGRAM_PALETTE[hash % MONOGRAM_PALETTE.length],
  };
}

export function isSessionSnoozed(session: Session, now = Date.now()): boolean {
  if (!session.snoozed_until) return false;
  const ts = Date.parse(session.snoozed_until);
  return Number.isFinite(ts) && ts > now;
}

export function computeSnoozePresetIso(
  preset: "15m" | "1h" | "tomorrow",
  now = new Date(),
): string {
  if (preset === "15m") {
    return new Date(now.getTime() + 15 * 60 * 1000).toISOString();
  }
  if (preset === "1h") {
    return new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  }
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return tomorrow.toISOString();
}

function formatSnoozeShort(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const date = new Date(ts);
  const now = new Date();
  const timeStr = date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return `Until ${timeStr}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow =
    date.getFullYear() === tomorrow.getFullYear() &&
    date.getMonth() === tomorrow.getMonth() &&
    date.getDate() === tomorrow.getDate();
  if (isTomorrow) return `Tomorrow ${timeStr}`;
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${timeStr}`;
}

function toDatetimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatRelativeTime(iso: string, now = Date.now()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d`;
  const diffWk = Math.floor(diffDay / 7);
  if (diffWk < 8) return `${diffWk}w`;
  return new Date(ts).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

interface ProjectSidebarProps {
  projects: Project[];
  sessionsByProject: Record<string, Session[]>;
  standaloneSessions: Session[];
  agentConnections?: AgentConnection[];
  workerNodes?: WorkerNode[];
  selectedProjectId: string | null;
  openSessionIds: string[];
  focusedSessionId: string | null;
  pinnedSessionIds?: string[];
  onTogglePinSession?: (sessionId: string) => void;
  sessionActivity: Record<string, SessionActivity>;
  onSelectProject: (id: string) => void;
  onCreateProject: (name: string, description: string, workingDir: string) => void;
  onOpenCreateProject?: () => void;
  onOpenPullRemoteProject?: () => void;
  onSyncProjectWithWorker?: (project: Project) => void;
  onCreateSession: (projectId: string) => void;
  onCreateStandaloneSession: () => void;
  onCreateQuickChat?: () => void;
  onCreateCaptainSession?: (projectId: string | null) => void;
  isCreatingSession?: boolean;
  onDeleteSession: (session: Session) => void;
  onOpenSession: (session: Session, mode: "focus" | "tile") => void;
  onRenameSession: (session: Session, newTitle: string) => void;
  onMoveSessionToProject?: (
    session: Session,
    projectId: string | null,
  ) => Promise<void> | void;
  onSnoozeSession?: (
    session: Session,
    snoozedUntil: string,
  ) => Promise<void> | void;
  onUnsnoozeSession?: (session: Session) => Promise<void> | void;
  tags?: Tag[];
  sessionTagIds?: Record<string, string[]>;
  onCreateTag?: (name: string, color: string) => Promise<Tag>;
  onUpdateTag?: (id: string, name: string, color: string) => Promise<Tag>;
  onDeleteTag?: (id: string) => Promise<void>;
  onToggleSessionTag?: (sessionId: string, tagId: string) => Promise<void> | void;
  onOpenAgents?: () => void;
  onOpenBackends: () => void;
  onOpenMcpServers?: () => void;
  onOpenMemory?: () => void;
  onOpenUsageReport?: () => void;
  onOpenMissionControl?: () => void;
  isMissionControlActive?: boolean;
  missionControlBadgeCount?: number;
  onOpenWorkflows?: () => void;
  isWorkflowsActive?: boolean;
  onOpenInbox?: () => void;
  isInboxActive?: boolean;
  inboxBadgeCount?: number;
  onOpenPullRequests?: () => void;
  isPullRequestsActive?: boolean;
  pullRequestBadgeCount?: number;
  onOpenIssues?: () => void;
  isIssuesActive?: boolean;
  onHideWorkspaceNavItem?: (item: WorkspaceShortcutId | "workflows") => void;
  workspaceShortcuts?: WorkspaceShortcuts;
  projectActivityById?: Record<string, ProjectActivitySummary>;
  onTogglePinProject?: (project: Project) => Promise<void> | void;
  onSetProjectLifecycle?: (
    project: Project,
    status: ProjectLifecycleStatus,
  ) => Promise<void> | void;
  onSetProjectGroup?: (
    project: Project,
    groupName: string | null,
  ) => Promise<void> | void;
  onOpenSettings?: () => void;
  onOpenImportSessions?: () => void;
  activeBackendLabel: string;
  darkMode: boolean;
  onToggleDarkMode: () => void;
  width?: number;
  onCloseMobileDrawer?: () => void;
}

export default function ProjectSidebar({
  projects,
  sessionsByProject,
  standaloneSessions,
  agentConnections = [],
  workerNodes = [],
  selectedProjectId,
  openSessionIds,
  focusedSessionId,
  pinnedSessionIds,
  onTogglePinSession,
  sessionActivity,
  onSelectProject,
  onCreateProject,
  onOpenCreateProject,
  onOpenPullRemoteProject,
  onSyncProjectWithWorker,
  onCreateSession,
  onCreateStandaloneSession,
  onCreateQuickChat,
  onCreateCaptainSession,
  isCreatingSession = false,
  onDeleteSession,
  onOpenSession,
  onRenameSession,
  onMoveSessionToProject,
  onSnoozeSession,
  onUnsnoozeSession,
  tags = [],
  sessionTagIds = {},
  onCreateTag,
  onUpdateTag,
  onDeleteTag,
  onToggleSessionTag,
  onOpenBackends,
  onOpenMcpServers,
  onOpenMemory,
  onOpenUsageReport,
  onOpenMissionControl,
  isMissionControlActive = false,
  missionControlBadgeCount = 0,
  onOpenWorkflows,
  isWorkflowsActive = false,
  onOpenInbox,
  isInboxActive = false,
  inboxBadgeCount = 0,
  onOpenPullRequests,
  isPullRequestsActive = false,
  pullRequestBadgeCount = 0,
  onOpenIssues,
  isIssuesActive = false,
  onHideWorkspaceNavItem,
  workspaceShortcuts,
  projectActivityById = {},
  onTogglePinProject,
  onSetProjectLifecycle,
  onSetProjectGroup,
  onOpenSettings,
  onOpenImportSessions,
  activeBackendLabel,
  darkMode,
  onToggleDarkMode,
  width,
  onCloseMobileDrawer,
}: ProjectSidebarProps) {
  const { t } = useTranslation(["navigation", "common"]);
  const [isCreating, setIsCreating] = useState(false);
  const [selectedTagId, setSelectedTagId] = useState<string | null>(null);
  const [showTagManager, setShowTagManager] = useState(false);
  const [tagPopover, setTagPopover] = useState<{
    session: Session;
    x: number;
    y: number;
  } | null>(null);
  const [inlineTagName, setInlineTagName] = useState("");
  const [inlineTagColor, setInlineTagColor] = useState(TAG_COLOR_SWATCHES[0]);
  const [inlineTagError, setInlineTagError] = useState<string | null>(null);
  const [inlineTagSaving, setInlineTagSaving] = useState(false);
  const tagPopoverRef = useRef<HTMLDivElement | null>(null);

  const tagsById = useMemo(
    () => new Map(tags.map((t) => [t.id, t])),
    [tags],
  );

  useEffect(() => {
    if (selectedTagId && !tagsById.has(selectedTagId)) {
      setSelectedTagId(null);
    }
  }, [selectedTagId, tagsById]);

  useEffect(() => {
    if (!tagPopover) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        tagPopoverRef.current &&
        !tagPopoverRef.current.contains(e.target as Node)
      ) {
        setTagPopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setTagPopover(null);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [tagPopover]);

  const openTagPopoverAt = (session: Session, x: number, y: number) => {
    const clampedX = Math.max(
      8,
      Math.min(x, (typeof window !== "undefined" ? window.innerWidth : 1024) - 248),
    );
    const clampedY = Math.max(
      8,
      Math.min(y, (typeof window !== "undefined" ? window.innerHeight : 768) - 290),
    );
    setInlineTagName("");
    setInlineTagError(null);
    setInlineTagColor(TAG_COLOR_SWATCHES[tags.length % TAG_COLOR_SWATCHES.length]);
    setTagPopover({ session, x: clampedX, y: clampedY });
  };

  const handleQuickCreateAndAssignTag = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tagPopover || !onCreateTag) return;
    const trimmed = inlineTagName.trim();
    if (!trimmed) return;
    setInlineTagSaving(true);
    setInlineTagError(null);
    try {
      const created = await onCreateTag(trimmed, inlineTagColor);
      if (onToggleSessionTag) {
        await onToggleSessionTag(tagPopover.session.id, created.id);
      }
      setInlineTagName("");
      setInlineTagColor(
        TAG_COLOR_SWATCHES[(tags.length + 1) % TAG_COLOR_SWATCHES.length],
      );
    } catch (err) {
      setInlineTagError(err instanceof Error ? err.message : String(err));
    } finally {
      setInlineTagSaving(false);
    }
  };
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [workingDir, setWorkingDir] = useState("");
  const [expandedProjects, setExpandedProjects] = useState<
    Record<string, boolean>
  >(() => {
    if (typeof window === "undefined") return {};
    try {
      const raw = localStorage.getItem(EXPANDED_PROJECTS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        return Object.fromEntries(
          parsed
            .filter((id): id is string => typeof id === "string")
            .map((id) => [id, true]),
        );
      }
      return {};
    } catch {
      return {};
    }
  });
  const [expandedChildGroups, setExpandedChildGroups] = useState<
    Record<string, boolean>
  >({});
  const [captainsExpanded, setCaptainsExpanded] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    return localStorage.getItem(CAPTAINS_EXPANDED_STORAGE_KEY) !== "false";
  });
  const [captainScopePopover, setCaptainScopePopover] = useState<{
    x: number;
    y: number;
  } | null>(null);
  const captainScopePopoverRef = useRef<HTMLDivElement | null>(null);
  const captainScopeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [quickChatsExpanded, setQuickChatsExpanded] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return localStorage.getItem(QUICK_CHATS_EXPANDED_STORAGE_KEY) === "true";
  });
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(
    null,
  );
  const [draftSessionTitle, setDraftSessionTitle] = useState("");
  const [statusMenuOpen, setStatusMenuOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const statusMenuRef = useRef<HTMLDivElement | null>(null);
  const statusTriggerRef = useRef<HTMLButtonElement | null>(null);
  const statusOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [viewMode, setViewMode] = useState<SidebarViewMode>(() => {
    if (typeof window === "undefined") return "grouped";
    return localStorage.getItem("helix_sidebar_view") === "recent"
      ? "recent"
      : "grouped";
  });
  const [internalPinnedIds, setInternalPinnedIds] = useState<string[]>(() =>
    loadPinnedSessions(),
  );
  const pinnedIds = pinnedSessionIds ?? internalPinnedIds;
  const [pinnedExpanded, setPinnedExpanded] = useState(true);
  const [showAllBySection, setShowAllBySection] = useState<
    Record<string, boolean>
  >({});
  const [draggingSessionId, setDraggingSessionId] = useState<string | null>(
    null,
  );
  const [dragOverTarget, setDragOverTarget] = useState<
    { type: "project"; projectId: string } | { type: "quick" } | null
  >(null);
  const hoverExpandTimerRef = useRef<number | null>(null);
  const hoverExpandKeyRef = useRef<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    session: Session;
    x: number;
    y: number;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const [projectContextMenu, setProjectContextMenu] = useState<{
    project: Project;
    x: number;
    y: number;
  } | null>(null);
  const projectContextMenuRef = useRef<HTMLDivElement | null>(null);
  const [groupModalProject, setGroupModalProject] = useState<Project | null>(
    null,
  );
  const [groupModalInput, setGroupModalInput] = useState("");
  const [projectSortMode, setProjectSortMode] = useState<ProjectSortMode>(
    () => {
      if (typeof window === "undefined") return "activity";
      const saved = localStorage.getItem(PROJECT_SORT_STORAGE_KEY);
      if (
        saved === "activity" ||
        saved === "updated" ||
        saved === "manual" ||
        saved === "name"
      ) {
        return saved;
      }
      return "activity";
    },
  );
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const sortMenuRef = useRef<HTMLDivElement | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<
    Record<string, boolean>
  >({});
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [snoozedExpanded, setSnoozedExpanded] = useState(false);
  const [customSnoozeSession, setCustomSnoozeSession] =
    useState<Session | null>(null);
  const [customSnoozeValue, setCustomSnoozeValue] = useState("");
  const [snoozePopover, setSnoozePopover] = useState<{
    session: Session;
    x: number;
    y: number;
  } | null>(null);
  const snoozePopoverRef = useRef<HTMLDivElement | null>(null);
  const [workspaceNavContextMenu, setWorkspaceNavContextMenu] = useState<{
    item: WorkspaceShortcutId | "workflows";
    label: string;
    x: number;
    y: number;
  } | null>(null);
  const workspaceNavContextMenuRef = useRef<HTMLDivElement | null>(null);
  const [pulseTick, setPulseTick] = useState(0);
  const [snoozeTick, setSnoozeTick] = useState(0);

  useEffect(() => {
    if (!snoozePopover) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        snoozePopoverRef.current &&
        !snoozePopoverRef.current.contains(e.target as Node)
      ) {
        setSnoozePopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSnoozePopover(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [snoozePopover]);

  const openCustomSnoozeModal = (session: Session) => {
    const defaultDate = new Date(Date.now() + 2 * 60 * 60 * 1000);
    setCustomSnoozeValue(toDatetimeLocalValue(defaultDate));
    setCustomSnoozeSession(session);
  };

  useEffect(() => {
    const currentNow = Date.now();
    let earliestExpiry: number | null = null;
    for (const act of Object.values(sessionActivity)) {
      const until = act?.completionPulseUntil;
      if (typeof until === "number" && until > currentNow) {
        if (earliestExpiry === null || until < earliestExpiry) {
          earliestExpiry = until;
        }
      }
    }
    if (earliestExpiry === null) return;
    const delay = Math.max(0, earliestExpiry - currentNow) + 16;
    const timer = window.setTimeout(() => {
      setPulseTick((t) => t + 1);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [sessionActivity, pulseTick]);

  useEffect(() => {
    const currentNow = Date.now();
    let earliestExpiry: number | null = null;
    const consider = (s: Session) => {
      if (!s.snoozed_until) return;
      const ts = Date.parse(s.snoozed_until);
      if (Number.isFinite(ts) && ts > currentNow) {
        if (earliestExpiry === null || ts < earliestExpiry) {
          earliestExpiry = ts;
        }
      }
    };
    for (const s of standaloneSessions) consider(s);
    for (const list of Object.values(sessionsByProject)) {
      for (const s of list) consider(s);
    }
    if (earliestExpiry === null) return;
    const delay = Math.min(Math.max(0, earliestExpiry - currentNow) + 16, 2_147_483_647);
    const timer = window.setTimeout(() => {
      setSnoozeTick((t) => t + 1);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [standaloneSessions, sessionsByProject, snoozeTick]);

  useEffect(() => {
    localStorage.setItem("helix_sidebar_view", viewMode);
  }, [viewMode]);

  useEffect(() => {
    if (pinnedSessionIds !== undefined) return;
    savePinnedSessionsToStorage(internalPinnedIds);
  }, [pinnedSessionIds, internalPinnedIds]);

  useEffect(() => {
    if (pinnedSessionIds !== undefined) return;
    let active = true;
    if (typeof getPinnedSessions === "function") {
      void Promise.resolve(getPinnedSessions())
        .then((remote) => {
          if (!active || !Array.isArray(remote)) return;
          const sanitized = sanitizePinnedSessionIds(remote);
          if (sanitized.length > 0) {
            savePinnedSessionsToStorage(sanitized);
            setInternalPinnedIds(sanitized);
          } else if (hasStoredPinnedSessions()) {
            const local = loadPinnedSessions();
            if (local.length > 0 && typeof setPinnedSessions === "function") {
              void Promise.resolve(setPinnedSessions(local)).catch(() => {});
            }
          }
        })
        .catch(() => {});
    }
    let unlisten: (() => void) | null = null;
    if (typeof backendListen === "function") {
      void Promise.resolve(
        backendListen<UiPreferencesUpdatedEvent>(
          "ui-preferences-updated",
          (event) => {
            if (!active || !event.payload) return;
            if (
              event.payload.kind === "pinned_sessions" &&
              Array.isArray(event.payload.pinnedSessionIds)
            ) {
              const sanitized = sanitizePinnedSessionIds(
                event.payload.pinnedSessionIds,
              );
              savePinnedSessionsToStorage(sanitized);
              setInternalPinnedIds(sanitized);
            }
          },
        ),
      )
        .then((fn) => {
          if (active) {
            unlisten = fn;
          } else if (typeof fn === "function") {
            fn();
          }
        })
        .catch(() => {});
    }
    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, [pinnedSessionIds]);

  useEffect(() => {
    const expandedIds = Object.entries(expandedProjects)
      .filter(([, expanded]) => expanded)
      .map(([id]) => id);
    localStorage.setItem(
      EXPANDED_PROJECTS_STORAGE_KEY,
      JSON.stringify(expandedIds),
    );
  }, [expandedProjects]);

  useEffect(() => {
    localStorage.setItem(
      CAPTAINS_EXPANDED_STORAGE_KEY,
      String(captainsExpanded),
    );
  }, [captainsExpanded]);

  useEffect(() => {
    if (!captainScopePopover) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        captainScopePopoverRef.current &&
        !captainScopePopoverRef.current.contains(target) &&
        !(
          captainScopeTriggerRef.current &&
          captainScopeTriggerRef.current.contains(target)
        )
      ) {
        setCaptainScopePopover(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setCaptainScopePopover(null);
      }
    };
    const handleScroll = (event: Event) => {
      if (
        captainScopePopoverRef.current &&
        event.target instanceof Node &&
        captainScopePopoverRef.current.contains(event.target)
      ) {
        return;
      }
      setCaptainScopePopover(null);
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [captainScopePopover]);

  const handleNewCaptainTriggerClick = (
    e: React.MouseEvent<HTMLButtonElement>,
  ) => {
    e.stopPropagation();
    if (!onCreateCaptainSession) return;
    if (projects.length === 0) {
      setCaptainScopePopover(null);
      onCreateCaptainSession(null);
      return;
    }
    if (captainScopePopover) {
      setCaptainScopePopover(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const menuWidth = 240;
    const menuHeight = Math.min(320, 96 + projects.length * 36);
    const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
    const vh = typeof window !== "undefined" ? window.innerHeight : 768;
    const x = Math.max(8, Math.min(rect.left, vw - menuWidth - 8));
    const y = Math.max(8, Math.min(rect.bottom + 6, vh - menuHeight - 8));
    setCaptainScopePopover({ x, y });
  };

  useEffect(() => {
    localStorage.setItem(
      QUICK_CHATS_EXPANDED_STORAGE_KEY,
      String(quickChatsExpanded),
    );
  }, [quickChatsExpanded]);

  useEffect(() => {
    localStorage.setItem(PROJECT_SORT_STORAGE_KEY, projectSortMode);
  }, [projectSortMode]);

  useEffect(() => {
    if (!sortMenuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        sortMenuRef.current &&
        !sortMenuRef.current.contains(event.target as Node)
      ) {
        setSortMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSortMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [sortMenuOpen]);

  useEffect(() => {
    if (!projectContextMenu) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        projectContextMenuRef.current &&
        !projectContextMenuRef.current.contains(event.target as Node)
      ) {
        setProjectContextMenu(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setProjectContextMenu(null);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [projectContextMenu]);

  useEffect(() => {
    if (!statusMenuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        statusMenuRef.current &&
        !statusMenuRef.current.contains(event.target as Node)
      ) {
        setStatusMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setStatusMenuOpen(false);
        statusTriggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [statusMenuOpen]);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        moreMenuRef.current &&
        !moreMenuRef.current.contains(event.target as Node)
      ) {
        setMoreMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMoreMenuOpen(false);
        moreTriggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    if (!contextMenu) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        contextMenuRef.current &&
        !contextMenuRef.current.contains(event.target as Node)
      ) {
        setContextMenu(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setContextMenu(null);
      }
    };
    const handleScroll = (event: Event) => {
      if (
        contextMenuRef.current &&
        event.target instanceof Node &&
        contextMenuRef.current.contains(event.target)
      ) {
        return;
      }
      setContextMenu(null);
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!workspaceNavContextMenu) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        workspaceNavContextMenuRef.current &&
        !workspaceNavContextMenuRef.current.contains(event.target as Node)
      ) {
        setWorkspaceNavContextMenu(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setWorkspaceNavContextMenu(null);
      }
    };
    const handleScroll = () => setWorkspaceNavContextMenu(null);
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [workspaceNavContextMenu]);

  const openWorkspaceNavContextMenu = (
    e: React.MouseEvent,
    item: WorkspaceShortcutId | "workflows",
    label: string,
  ) => {
    if (!onHideWorkspaceNavItem) return;
    e.preventDefault();
    e.stopPropagation();
    setContextMenu(null);
    setProjectContextMenu(null);
    const vw = typeof window !== "undefined" ? window.innerWidth : 800;
    const vh = typeof window !== "undefined" ? window.innerHeight : 600;
    const x = Math.max(8, Math.min(e.clientX, vw - 210));
    const y = Math.max(8, Math.min(e.clientY, vh - 60));
    setWorkspaceNavContextMenu({ item, label, x, y });
  };

  useEffect(() => {
    return () => {
      if (hoverExpandTimerRef.current !== null) {
        window.clearTimeout(hoverExpandTimerRef.current);
      }
    };
  }, []);

  const allSessionsById = useMemo(() => {
    const map = new Map<string, Session>();
    for (const s of standaloneSessions) {
      map.set(s.id, s);
    }
    for (const project of projects) {
      for (const s of sessionsByProject[project.id] ?? []) {
        map.set(s.id, s);
      }
    }
    return map;
  }, [standaloneSessions, projects, sessionsByProject]);

  const draggingSession = draggingSessionId
    ? (allSessionsById.get(draggingSessionId) ?? null)
    : null;

  const clearHoverExpandTimer = () => {
    if (hoverExpandTimerRef.current !== null) {
      window.clearTimeout(hoverExpandTimerRef.current);
      hoverExpandTimerRef.current = null;
    }
    hoverExpandKeyRef.current = null;
  };

  const scheduleHoverExpand = (key: string, expand: () => void) => {
    if (hoverExpandKeyRef.current === key) return;
    clearHoverExpandTimer();
    hoverExpandKeyRef.current = key;
    hoverExpandTimerRef.current = window.setTimeout(() => {
      hoverExpandTimerRef.current = null;
      hoverExpandKeyRef.current = null;
      expand();
    }, DRAG_HOVER_EXPAND_MS);
  };

  const clearDragState = () => {
    clearHoverExpandTimer();
    setDraggingSessionId(null);
    setDragOverTarget(null);
  };

  const resolveDraggedSession = (
    e?: React.DragEvent,
  ): Session | null => {
    if (draggingSession) return draggingSession;
    const rawId = e?.dataTransfer?.getData(SESSION_DRAG_MIME);
    if (rawId) {
      return allSessionsById.get(rawId) ?? null;
    }
    return null;
  };

  const canMoveSessionToTarget = (
    session: Session | null,
    targetProjectId: string | null,
  ): session is Session => {
    if (!session || !onMoveSessionToProject) return false;
    if (session.parent_session_id) return false;
    return (session.project_id ?? null) !== targetProjectId;
  };

  const handleDropOnTarget = (
    e: React.DragEvent,
    targetProjectId: string | null,
  ) => {
    const session = resolveDraggedSession(e);
    if (!canMoveSessionToTarget(session, targetProjectId)) {
      clearDragState();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    clearDragState();
    if (targetProjectId === null) {
      setQuickChatsExpanded(true);
    } else {
      setExpandedProjects((prev) => ({ ...prev, [targetProjectId]: true }));
    }
    void onMoveSessionToProject?.(session, targetProjectId);
  };

  const togglePin = (sessionId: string) => {
    if (onTogglePinSession) {
      onTogglePinSession(sessionId);
      return;
    }
    const trimmed = sessionId.trim();
    if (!trimmed) return;
    setInternalPinnedIds((prev) =>
      prev.includes(trimmed)
        ? prev.filter((id) => id !== trimmed)
        : [trimmed, ...prev],
    );
    if (typeof apiTogglePinSession === "function") {
      void Promise.resolve(apiTogglePinSession(trimmed))
        .then((updated) => {
          if (!Array.isArray(updated)) return;
          const sanitized = sanitizePinnedSessionIds(updated);
          savePinnedSessionsToStorage(sanitized);
          setInternalPinnedIds(sanitized);
        })
        .catch(() => {});
    }
  };

  const agentById = useMemo(
    () => new Map(agentConnections.map((a) => [a.id, a])),
    [agentConnections],
  );
  const workerNodeById = useMemo(
    () => new Map(workerNodes.map((n) => [n.id, n])),
    [workerNodes],
  );
  const defaultAgent = useMemo(
    () => agentConnections.find((a) => a.is_default) ?? null,
    [agentConnections],
  );

  const resolveAgentName = (
    session: Session,
    project?: Project,
  ): string | null => {
    const id =
      session.agent_connection_id ?? project?.default_agent_connection_id;
    if (id) {
      return agentById.get(id)?.name ?? null;
    }
    return defaultAgent?.name ?? null;
  };

  const commitSessionRename = (session: Session) => {
    const trimmed = draftSessionTitle.trim();
    setRenamingSessionId(null);
    if (trimmed && trimmed !== session.title) {
      onRenameSession(session, trimmed);
    }
  };

  const toggleProject = (id: string) => {
    setExpandedProjects((prev) => {
      if (prev[id]) {
        return { ...prev, [id]: false };
      }
      // Accordion mode: expanding one project collapses the others
      return { [id]: true };
    });
  };

  const submit = () => {
    if (!name.trim()) return;
    onCreateProject(name.trim(), description.trim(), workingDir.trim());
    setName("");
    setDescription("");
    setWorkingDir("");
    setIsCreating(false);
  };

  const [showRemoteDirPicker, setShowRemoteDirPicker] = useState(false);

  const handlePickWorkingDir = async () => {
    if (!isLocalBackend()) {
      setShowRemoteDirPicker(true);
      return;
    }
    try {
      const picked = await pickDirectory(workingDir);
      if (picked) {
        setWorkingDir(picked);
      }
    } catch {
      // Ignore on web/remote backends where native folder dialog is unavailable
    }
  };

  const handleOpenCreateProject = () => {
    if (onOpenCreateProject) {
      onOpenCreateProject();
    } else {
      setIsCreating((v) => !v);
    }
  };

  const isFiltering = statusFilter !== "all" || selectedTagId !== null;

  const matchesSession = (session: Session): boolean => {
    const act = sessionActivity[session.id];
    const isRunning = act?.isLoading ?? false;
    const needsPerm = act?.hasPendingPermission ?? false;

    if (statusFilter === "working" && !isRunning && !needsPerm) return false;
    if (statusFilter === "approval" && !needsPerm) return false;
    if (selectedTagId) {
      const assigned = sessionTagIds[session.id] ?? [];
      if (!assigned.includes(selectedTagId)) return false;
    }
    return true;
  };

  const childrenByParentId = useMemo(() => {
    const all: Session[] = [
      ...standaloneSessions,
      ...projects.flatMap((p) => sessionsByProject[p.id] ?? []),
    ];
    const idSet = new Set(all.map((s) => s.id));
    const seenChildIds = new Set<string>();
    const map: Record<string, Session[]> = {};
    for (const s of all) {
      if (s.session_kind === "planning") continue;
      if (s.parent_session_id && idSet.has(s.parent_session_id) && !seenChildIds.has(s.id)) {
        seenChildIds.add(s.id);
        (map[s.parent_session_id] ??= []).push(s);
      }
    }
    return map;
  }, [standaloneSessions, projects, sessionsByProject]);

  const isPlanningSession = (s: Session) => s.session_kind === "planning";
  const isNestedChild = (s: Session) => Boolean(s.parent_session_id);
  const isCaptainSession = (s: Session) => s.session_kind === "captain";
  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  const visibleStandalone = useMemo(() => {
    const now = Date.now();
    return standaloneSessions.filter(
      (s) => !isPlanningSession(s) && !isNestedChild(s) && !isSessionSnoozed(s, now),
    );
  }, [standaloneSessions, snoozeTick]);

  const snoozedEntries = useMemo(() => {
    const now = Date.now();
    const list: Array<{ session: Session; project?: Project }> = [];
    for (const s of standaloneSessions) {
      if (!isPlanningSession(s) && !isNestedChild(s) && isSessionSnoozed(s, now)) {
        list.push({ session: s });
      }
    }
    for (const project of projects) {
      for (const s of sessionsByProject[project.id] ?? []) {
        if (!isPlanningSession(s) && !isNestedChild(s) && isSessionSnoozed(s, now)) {
          list.push({ session: s, project });
        }
      }
    }
    return list.sort((a, b) => {
      const ta = Date.parse(a.session.snoozed_until ?? "") || 0;
      const tb = Date.parse(b.session.snoozed_until ?? "") || 0;
      return ta - tb;
    });
  }, [standaloneSessions, projects, sessionsByProject, childrenByParentId, snoozeTick]);

  const visibleProjectSessions = useMemo(() => {
    const now = Date.now();
    const map: Record<string, Session[]> = {};
    for (const project of projects) {
      const projectSessions = sessionsByProject[project.id] ?? [];
      const nestedChildTitles = new Set<string>();
      for (const s of projectSessions) {
        for (const child of childrenByParentId[s.id] ?? []) {
          nestedChildTitles.add(child.title);
        }
      }
      map[project.id] = projectSessions.filter((s) => {
        if (isPlanningSession(s)) return false;
        if (isNestedChild(s)) return false;
        if (isSessionSnoozed(s, now)) return false;
        if (
          !s.parent_session_id &&
          /^\[T\d+\]\s/i.test(s.title) &&
          nestedChildTitles.has(s.title)
        ) {
          return false;
        }
        return true;
      });
    }
    return map;
  }, [projects, sessionsByProject, childrenByParentId, snoozeTick]);

  const { totalCount, workingCount, approvalCount } = useMemo(() => {
    const topLevel: Session[] = [
      ...visibleStandalone,
      ...projects.flatMap((p) => visibleProjectSessions[p.id] ?? []),
    ];
    let working = 0;
    let approval = 0;
    for (const s of topLevel) {
      const act = sessionActivity[s.id];
      if (act?.hasPendingPermission) {
        approval += 1;
        working += 1;
      } else if (act?.isLoading) {
        working += 1;
      }
    }
    return {
      totalCount: topLevel.length,
      workingCount: working,
      approvalCount: approval,
    };
  }, [visibleStandalone, projects, visibleProjectSessions, sessionActivity]);

  const visibleCaptainEntries = useMemo(() => {
    const entries: Array<{ session: Session; project?: Project }> = [];
    for (const s of visibleStandalone) {
      if (isCaptainSession(s)) {
        entries.push({ session: s });
      }
    }
    for (const project of projects) {
      for (const s of visibleProjectSessions[project.id] ?? []) {
        if (isCaptainSession(s)) {
          entries.push({ session: s, project });
        }
      }
    }
    return entries.sort((a, b) => {
      const ta = Date.parse(a.session.updated_at) || 0;
      const tb = Date.parse(b.session.updated_at) || 0;
      return tb - ta;
    });
  }, [visibleStandalone, projects, visibleProjectSessions]);

  const filteredCaptainEntries = useMemo(
    () =>
      visibleCaptainEntries.filter(({ session }) => matchesSession(session)),
    [
      visibleCaptainEntries,
      statusFilter,
      selectedTagId,
      sessionTagIds,
      sessionActivity,
    ],
  );

  const filteredStandalone = useMemo(
    () => visibleStandalone.filter((s) => matchesSession(s)),
    [visibleStandalone, statusFilter, selectedTagId, sessionTagIds, sessionActivity],
  );

  const filteredQuickChats = useMemo(
    () => filteredStandalone.filter((s) => !isCaptainSession(s)),
    [filteredStandalone],
  );

  const filteredProjects = useMemo(() => {
    return projects
      .map((project) => {
        const allSessions = visibleProjectSessions[project.id] ?? [];
        const matchedSessions = allSessions.filter(
          (s) => !isCaptainSession(s) && matchesSession(s),
        );

        if (isFiltering && matchedSessions.length === 0) {
          return null;
        }
        return { project, sessions: matchedSessions };
      })
      .filter((entry): entry is { project: Project; sessions: Session[] } =>
        Boolean(entry),
      );
  }, [
    projects,
    visibleProjectSessions,
    statusFilter,
    selectedTagId,
    sessionTagIds,
    isFiltering,
    sessionActivity,
  ]);

  const existingProjectGroups = useMemo(() => {
    const groups = new Set<string>();
    for (const p of projects) {
      const g = p.group_name?.trim();
      if (g) groups.add(g);
    }
    return Array.from(groups).sort((a, b) => a.localeCompare(b));
  }, [projects]);

  const getProjectHealth = (project: Project, sessions: Session[]) => {
    const summary = projectActivityById[project.id];
    let fallbackRunning = 0;
    let fallbackAttention = 0;
    for (const s of sessions) {
      const act = sessionActivity[s.id];
      if (act?.hasPendingPermission) fallbackAttention += 1;
      if (act?.isLoading) fallbackRunning += 1;
    }
    const runningCount = summary
      ? summary.runningSessionsCount + summary.runningTasksCount
      : fallbackRunning;
    const attentionCount = summary
      ? summary.needsAttentionCount
      : fallbackAttention;
    const queuedCount = summary ? summary.queuedTasksCount : 0;
    const lastActivityTs =
      Date.parse(summary?.lastActivityAt ?? project.updated_at) || 0;
    return {
      runningCount,
      attentionCount,
      queuedCount,
      lastActivityTs,
    };
  };

  const {
    pinnedProjectEntries,
    groupedProjectBuckets,
    ungroupedProjectEntries,
    archivedProjectEntries,
    activeProjectCount,
  } = useMemo(() => {
    const sortEntries = (
      entries: Array<{ project: Project; sessions: Session[] }>,
    ) => {
      return [...entries].sort((a, b) => {
        if (projectSortMode === "name") {
          return a.project.name.localeCompare(b.project.name);
        }
        if (projectSortMode === "manual") {
          const orderDiff =
            (a.project.sort_order ?? 0) - (b.project.sort_order ?? 0);
          if (orderDiff !== 0) return orderDiff;
          return a.project.name.localeCompare(b.project.name);
        }
        if (projectSortMode === "updated") {
          const ta = Date.parse(a.project.updated_at) || 0;
          const tb = Date.parse(b.project.updated_at) || 0;
          if (tb !== ta) return tb - ta;
          return a.project.name.localeCompare(b.project.name);
        }
        // "activity" (default)
        const ha = getProjectHealth(a.project, a.sessions);
        const hb = getProjectHealth(b.project, b.sessions);
        if (hb.attentionCount !== ha.attentionCount) {
          return hb.attentionCount - ha.attentionCount;
        }
        if (hb.runningCount !== ha.runningCount) {
          return hb.runningCount - ha.runningCount;
        }
        if (hb.queuedCount !== ha.queuedCount) {
          return hb.queuedCount - ha.queuedCount;
        }
        if (hb.lastActivityTs !== ha.lastActivityTs) {
          return hb.lastActivityTs - ha.lastActivityTs;
        }
        return a.project.name.localeCompare(b.project.name);
      });
    };

    const nonArchived: Array<{ project: Project; sessions: Session[] }> = [];
    const archived: Array<{ project: Project; sessions: Session[] }> = [];
    for (const entry of filteredProjects) {
      if (entry.project.lifecycle_status === "archived") {
        archived.push(entry);
      } else {
        nonArchived.push(entry);
      }
    }

    const pinned = sortEntries(nonArchived.filter((e) => Boolean(e.project.pinned)));
    const unpinned = nonArchived.filter((e) => !e.project.pinned);

    const byGroup = new Map<
      string,
      Array<{ project: Project; sessions: Session[] }>
    >();
    const ungrouped: Array<{ project: Project; sessions: Session[] }> = [];
    for (const entry of unpinned) {
      const group = entry.project.group_name?.trim();
      if (group) {
        const list = byGroup.get(group) ?? [];
        list.push(entry);
        byGroup.set(group, list);
      } else {
        ungrouped.push(entry);
      }
    }

    const buckets = Array.from(byGroup.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([groupName, entries]) => ({
        groupName,
        entries: sortEntries(entries),
      }));

    return {
      pinnedProjectEntries: pinned,
      groupedProjectBuckets: buckets,
      ungroupedProjectEntries: sortEntries(ungrouped),
      archivedProjectEntries: sortEntries(archived),
      activeProjectCount: nonArchived.length,
    };
  }, [filteredProjects, projectSortMode, projectActivityById, sessionActivity]);

  const hasProjectMutationActions = Boolean(
    onTogglePinProject || onSetProjectLifecycle || onSetProjectGroup,
  );

  const openProjectContextMenuAt = (project: Project, x: number, y: number) => {
    if (!hasProjectMutationActions) return;
    const clampedX = Math.max(
      8,
      Math.min(
        x,
        (typeof window !== "undefined" ? window.innerWidth : 1024) - 216,
      ),
    );
    const clampedY = Math.max(
      8,
      Math.min(
        y,
        (typeof window !== "undefined" ? window.innerHeight : 768) - 220,
      ),
    );
    setProjectContextMenu({ project, x: clampedX, y: clampedY });
  };

  const activeSessions = useMemo(() => {
    const all: Session[] = [
      ...standaloneSessions,
      ...projects.flatMap((p) => sessionsByProject[p.id] ?? []),
    ];
    return all.filter((s) => {
      if (isPlanningSession(s)) return false;
      if (isNestedChild(s)) return false;
      const act = sessionActivity[s.id];
      return Boolean(act?.hasPendingPermission || act?.isLoading);
    });
  }, [standaloneSessions, projects, sessionsByProject, sessionActivity, childrenByParentId]);

  const allFilteredEntries = useMemo(() => {
    const entries: Array<{ session: Session; project?: Project }> = [
      ...filteredCaptainEntries,
      ...filteredQuickChats.map((session) => ({ session })),
      ...filteredProjects.flatMap(({ project, sessions }) =>
        sessions.map((session) => ({ session, project })),
      ),
    ];
    return entries.sort((a, b) => {
      const ta = Date.parse(a.session.updated_at) || 0;
      const tb = Date.parse(b.session.updated_at) || 0;
      return tb - ta;
    });
  }, [filteredCaptainEntries, filteredQuickChats, filteredProjects]);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  const pinnedEntries = useMemo(() => {
    if (pinnedIds.length === 0) return [];
    const byId = new Map(
      allFilteredEntries.map((entry) => [entry.session.id, entry]),
    );
    return pinnedIds
      .map((id) => byId.get(id))
      .filter((e): e is { session: Session; project?: Project } => Boolean(e));
  }, [allFilteredEntries, pinnedIds]);

  const recentEntries = useMemo(
    () => allFilteredEntries.filter((e) => !pinnedSet.has(e.session.id)),
    [allFilteredEntries, pinnedSet],
  );

  const hasAnyExpanded =
    (captainsExpanded && filteredCaptainEntries.length > 0) ||
    quickChatsExpanded ||
    filteredProjects.some(({ project }) => Boolean(expandedProjects[project.id]));

  const handleToggleCollapseAll = () => {
    if (hasAnyExpanded) {
      setCaptainsExpanded(false);
      setQuickChatsExpanded(false);
      setExpandedProjects({});
      setExpandedChildGroups({});
    } else {
      setCaptainsExpanded(true);
      setQuickChatsExpanded(true);
      setExpandedProjects(
        Object.fromEntries(projects.map((p) => [p.id, true])),
      );
    }
  };

  const renderSessionRow = (
    session: Session,
    project?: Project,
    options?: {
      showScopeBadge?: boolean;
      keyPrefix?: string;
      hideCaptainBadge?: boolean;
    },
  ) => {
    const isOpen = openSessionIds.includes(session.id);
    const isFocused = focusedSessionId === session.id;
    const isPinned = pinnedSet.has(session.id);
    const activity = sessionActivity[session.id];
    const isRunning = activity?.isLoading ?? false;
    const needsPerm = activity?.hasPendingPermission ?? false;
    const completionState = activity?.completionState ?? null;
    const isCompletionPulsing =
      typeof activity?.completionPulseUntil === "number" &&
      activity.completionPulseUntil > Date.now();
    const statusLabel = needsPerm
      ? "Waiting for permission"
      : isRunning
        ? "Agent running"
        : completionState === "error"
          ? "Finished with error"
          : completionState === "finished"
            ? "Finished"
            : isOpen
              ? "Open in workspace"
              : "Idle";
    const agentName = resolveAgentName(session, project);
    const boundWorkerNode = session.worker_node_id
      ? workerNodeById.get(session.worker_node_id) ?? null
      : null;
    const isRemoteBound = Boolean(session.worker_node_id);
    const displayTitle = isRemoteBound
      ? stripWorkerTitleSuffix(
          session.title,
          boundWorkerNode?.name,
          boundWorkerNode?.os,
        )
      : session.title;
    const workerStyle = isRemoteBound
      ? getWorkerKindStyle(boundWorkerNode?.kind)
      : null;
    const relativeTime = formatRelativeTime(session.updated_at);
    const originPlatform = getOriginPlatform(session);
    const scopeBadge = project ? projectMonogram(project.name) : null;
    const isTopLevelSession = !isNestedChild(session);
    const isDraggable =
      Boolean(onMoveSessionToProject) &&
      renamingSessionId !== session.id &&
      isTopLevelSession;
    const isDragging = draggingSessionId === session.id;

    return (
      <div
        key={`${options?.keyPrefix ?? ""}${session.id}`}
        draggable={isDraggable}
        data-session-id={session.id}
        onDragStart={(e) => {
          if (!isDraggable) {
            e.preventDefault();
            return;
          }
          setContextMenu(null);
          setDraggingSessionId(session.id);
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData(SESSION_DRAG_MIME, session.id);
            e.dataTransfer.setData("text/plain", session.title);
          }
        }}
        onDragEnd={() => {
          clearDragState();
        }}
        onContextMenu={(e) => {
          if (renamingSessionId === session.id || !isTopLevelSession) return;
          e.preventDefault();
          e.stopPropagation();
          const menuWidth = 224;
          const menuHeight = 280;
          const x = Math.min(
            e.clientX,
            Math.max(8, window.innerWidth - menuWidth - 8),
          );
          const y = Math.min(
            e.clientY,
            Math.max(8, window.innerHeight - menuHeight - 8),
          );
          setContextMenu({ session, x, y });
        }}
        onClick={() => {
          if (renamingSessionId !== session.id) {
            onOpenSession(session, "focus");
          }
        }}
        className={cn(
          "group relative rounded-lg px-2.5 py-2 md:py-1.5 transition-colors border-l-2",
          renamingSessionId !== session.id && "cursor-pointer",
          isDragging && "opacity-50",
          isFocused
            ? "bg-primary/10 border-l-primary text-foreground"
            : isOpen
              ? "bg-accent/40 border-l-transparent text-foreground/90 hover:bg-accent/60"
              : "bg-transparent border-l-transparent text-muted-foreground hover:bg-accent/40 hover:text-foreground",
        )}
      >
        {renamingSessionId === session.id ? (
          <Input
            aria-label="Rename sidebar chat"
            autoFocus
            className="h-6 px-1.5 text-xs w-full"
            value={draftSessionTitle}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setDraftSessionTitle(e.target.value)}
            onBlur={() => commitSessionRename(session)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitSessionRename(session);
              } else if (e.key === "Escape") {
                setRenamingSessionId(null);
              }
            }}
          />
        ) : (
          <>
            {/* Row 1: Status dot + Title + Time / Hover actions */}
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                data-testid={`sidebar-status-dot-${session.id}`}
                data-status={
                  needsPerm
                    ? "permission"
                    : isRunning
                      ? "running"
                      : completionState === "error"
                        ? "error"
                        : completionState === "finished"
                          ? "finished"
                          : isOpen
                            ? "open"
                            : "idle"
                }
                title={statusLabel}
                aria-label={statusLabel}
                className={cn(
                  "h-1.5 w-1.5 rounded-full shrink-0",
                  needsPerm
                    ? "bg-amber-500 animate-pulse"
                    : isRunning
                      ? "bg-primary animate-pulse"
                      : completionState === "error"
                        ? cn("bg-rose-500", isCompletionPulsing && "animate-pulse")
                        : completionState === "finished"
                          ? cn(
                              "bg-emerald-500",
                              isCompletionPulsing && "animate-pulse",
                            )
                          : isOpen
                            ? "bg-muted-foreground/45"
                            : "bg-muted-foreground/20",
                )}
              />
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenSession(session, "focus");
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  setRenamingSessionId(session.id);
                  setDraftSessionTitle(session.title);
                }}
                className="flex-1 text-left min-w-0 cursor-pointer md:group-hover:pr-16 md:group-focus-within:pr-16"
              >
                <span
                  className={cn(
                    "flex items-center gap-1.5 min-w-0 text-[13px] leading-snug",
                    isFocused || isOpen
                      ? "font-medium text-foreground"
                      : "font-medium text-foreground/90",
                  )}
                >
                  {session.session_kind === "captain" && (
                    <Compass
                      aria-hidden="true"
                      className="h-3.5 w-3.5 text-primary shrink-0"
                    />
                  )}
                  <span className="truncate">{displayTitle}</span>
                  {session.session_kind === "captain" && !options?.hideCaptainBadge && (
                    <span
                      data-testid={`sidebar-captain-badge-${session.id}`}
                      className="px-1.5 py-0 rounded-full bg-primary/15 text-primary text-[9.5px] font-semibold uppercase tracking-wide shrink-0"
                    >
                      Captain
                    </span>
                  )}
                </span>
              </button>

              <div className="shrink-0 flex items-center gap-1">
                <span
                  className={cn(
                    "text-[11px] tabular-nums md:group-hover:opacity-0 md:group-focus-within:opacity-0 transition-opacity",
                    needsPerm
                      ? "text-amber-500 font-medium"
                      : isRunning
                        ? "text-primary font-medium"
                        : "text-muted-foreground/75",
                  )}
                >
                  {needsPerm
                    ? "Waiting"
                    : isRunning
                      ? "Working"
                      : relativeTime}
                </span>
                {isTopLevelSession && (
                  <button
                    type="button"
                    data-testid={`sidebar-mobile-more-${session.id}`}
                    aria-label={`More actions for ${session.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      const menuWidth = 224;
                      const menuHeight = 280;
                      const x = Math.min(
                        Math.max(8, rect.right - menuWidth),
                        Math.max(8, window.innerWidth - menuWidth - 8),
                      );
                      const y = Math.min(
                        rect.bottom + 4,
                        Math.max(8, window.innerHeight - menuHeight - 8),
                      );
                      setContextMenu({ session, x, y });
                    }}
                    className="md:hidden h-8 w-8 -mr-1 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors cursor-pointer shrink-0"
                  >
                    <MoreHorizontal className="h-4 w-4" />
                  </button>
                )}
                <div className="hidden md:group-hover:flex md:group-focus-within:flex md:absolute md:right-1.5 md:top-1.5 items-center gap-0.5">
                  <button
                    type="button"
                    aria-label={
                      isPinned
                        ? `Unpin ${session.title}`
                        : `Pin ${session.title}`
                    }
                    title={isPinned ? "Unpin chat" : "Pin chat"}
                    onClick={(e) => {
                      e.stopPropagation();
                      togglePin(session.id);
                    }}
                    className="h-7 w-7 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-black/10 dark:hover:bg-black/25 text-muted-foreground hover:text-foreground transition-colors"
                  >
                    <Pin
                      className={cn(
                        "h-3.5 w-3.5 md:h-3 md:w-3",
                        isPinned && "fill-current text-primary",
                      )}
                    />
                  </button>
                  <button
                    type="button"
                    aria-label={`Rename ${session.title}`}
                    title="Rename chat"
                    onClick={(e) => {
                      e.stopPropagation();
                      setRenamingSessionId(session.id);
                      setDraftSessionTitle(session.title);
                    }}
                    className="h-7 w-7 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-black/10 dark:hover:bg-black/25 text-muted-foreground hover:text-foreground transition-colors"
                  >
                    <Pencil className="h-3.5 w-3.5 md:h-3 md:w-3" />
                  </button>
                  {onToggleSessionTag && (
                    <button
                      type="button"
                      aria-label={`Manage tags for ${session.title}`}
                      title="Tags"
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        openTagPopoverAt(session, rect.left, rect.bottom + 6);
                      }}
                      className="h-7 w-7 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-black/10 dark:hover:bg-black/25 text-muted-foreground hover:text-foreground transition-colors"
                    >
                      <TagIcon className="h-3.5 w-3.5 md:h-3 md:w-3" />
                    </button>
                  )}
                  {onSnoozeSession && (
                    <button
                      type="button"
                      aria-label={`Snooze ${session.title}`}
                      title="Snooze chat"
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        const clampedX = Math.max(
                          8,
                          Math.min(
                            rect.left,
                            (typeof window !== "undefined"
                              ? window.innerWidth
                              : 1024) - 210,
                          ),
                        );
                        const clampedY = Math.max(
                          8,
                          Math.min(
                            rect.bottom + 6,
                            (typeof window !== "undefined"
                              ? window.innerHeight
                              : 768) - 200,
                          ),
                        );
                        setSnoozePopover({ session, x: clampedX, y: clampedY });
                      }}
                      className="h-7 w-7 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-black/10 dark:hover:bg-black/25 text-muted-foreground hover:text-foreground transition-colors"
                    >
                      <Clock className="h-3.5 w-3.5 md:h-3 md:w-3" />
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`Tile ${session.title}`}
                    title="Open in side-by-side tile"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenSession(session, "tile");
                    }}
                    className="hidden md:inline-flex p-0.5 rounded hover:bg-black/10 dark:hover:bg-black/25 text-muted-foreground hover:text-foreground transition-colors"
                  >
                    <Columns2 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${session.title}`}
                    title="Delete chat"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteSession(session);
                    }}
                    className="h-7 w-7 md:h-auto md:w-auto md:p-0.5 inline-flex items-center justify-center rounded hover:bg-destructive/15 text-muted-foreground hover:text-destructive"
                  >
                    <Trash2 className="h-3.5 w-3.5 md:h-3 md:w-3" />
                  </button>
                </div>
              </div>
            </div>

            {/* Row 2: Project Scope / Origin / Worker / Branch + Agent */}
            {(Boolean(options?.showScopeBadge && project && scopeBadge) ||
              Boolean(originPlatform) ||
              isRemoteBound ||
              session.worktree_branch ||
              agentName) && (
              <div className="mt-1 pl-3 flex items-center justify-between gap-2 text-[11px] text-muted-foreground/80 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0 truncate">
                  {options?.showScopeBadge && project && scopeBadge && (
                    <span
                      className="inline-flex items-center gap-1 min-w-0 truncate text-[10px] text-muted-foreground"
                      title={`Project: ${project.name}`}
                    >
                      <span
                        className={cn(
                          "h-3.5 w-3.5 rounded border inline-flex items-center justify-center text-[8px] font-bold shrink-0",
                          scopeBadge.colorClass,
                        )}
                        style={
                          project.accent_color
                            ? {
                                borderColor: project.accent_color,
                                backgroundColor: `${project.accent_color}22`,
                                color: project.accent_color,
                              }
                            : undefined
                        }
                      >
                        {scopeBadge.initials}
                      </span>
                      <span className="truncate">{project.name}</span>
                    </span>
                  )}
                  {originPlatform && (
                    <OriginPlatformBadge
                      platform={originPlatform}
                      compact
                      testId={`sidebar-origin-badge-${session.id}`}
                    />
                  )}
                  {isRemoteBound && workerStyle && (
                    <span
                      data-testid={`sidebar-worker-badge-${session.id}`}
                      title={`Remote worker: ${boundWorkerNode?.name ?? "Remote"} (${getWorkerKindLabel(boundWorkerNode?.kind)})${session.remote_working_dir ? ` · ${session.remote_working_dir}` : ""}`}
                      className={cn(
                        "inline-flex items-center gap-1 rounded border px-1.5 py-0 text-[10px] font-medium shrink-0 max-w-[110px]",
                        workerStyle.sidebarBadge,
                      )}
                    >
                      <Server className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">
                        {boundWorkerNode?.name ?? "Remote"}
                      </span>
                    </span>
                  )}
                  {session.worktree_branch && (
                    <span
                      className="inline-flex items-center gap-1 truncate font-mono text-[10px]"
                      title={session.worktree_branch}
                    >
                      <GitBranch className="h-2.5 w-2.5 shrink-0 opacity-75" />
                      <span className="truncate">{session.worktree_branch}</span>
                    </span>
                  )}
                </div>
                {agentName && (
                  <span
                    className="inline-flex items-center gap-1 shrink-0 text-[11px] text-muted-foreground/70 max-w-[115px]"
                    title={`Agent: ${agentName}`}
                  >
                    <Sparkles className="h-2.5 w-2.5 shrink-0 text-muted-foreground/60" />
                    <span className="truncate">{agentName}</span>
                  </span>
                )}
              </div>
            )}

            {/* Row 3: Assigned Conversation Tags */}
            {(() => {
              const assignedIds = sessionTagIds[session.id] ?? [];
              const assignedTags = assignedIds
                .map((id) => tagsById.get(id))
                .filter((t): t is Tag => Boolean(t));
              if (assignedTags.length === 0) return null;
              const visibleTags = assignedTags.slice(0, 3);
              const overflowCount = assignedTags.length - visibleTags.length;
              return (
                <div
                  data-testid={`session-tags-${session.id}`}
                  className="mt-1 pl-3 flex flex-wrap items-center gap-1"
                >
                  {visibleTags.map((tag) => (
                    <span
                      key={tag.id}
                      className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full text-[10px] leading-tight font-medium border max-w-[96px]"
                      style={{
                        backgroundColor: `${tag.color}1a`,
                        borderColor: `${tag.color}4d`,
                        color: tag.color,
                      }}
                      title={tag.name}
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full shrink-0"
                        style={{ backgroundColor: tag.color }}
                      />
                      <span className="truncate">{tag.name}</span>
                    </span>
                  ))}
                  {overflowCount > 0 && (
                    <span className="text-[10px] text-muted-foreground px-1">
                      +{overflowCount}
                    </span>
                  )}
                </div>
              );
            })()}
          </>
        )}
      </div>
    );
  };

  const renderChildRunsDisclosure = (
    s: Session,
    children: Session[],
    project?: Project,
  ) => {
    const childOpen = Boolean(expandedChildGroups[s.id]);
    const hasFocusedChild = children.some((c) => c.id === focusedSessionId);
    const anyRunning = children.some((c) => sessionActivity[c.id]?.isLoading);
    const isCaptainParent = s.session_kind === "captain";
    const childLabel = isCaptainParent
      ? t("sidebar.workstreams", { count: children.length })
      : t("sidebar.agentRuns", { count: children.length });
    return (
      <div className="pl-3 space-y-0.5">
        <button
          type="button"
          aria-expanded={childOpen}
          aria-label={childLabel}
          onClick={() =>
            setExpandedChildGroups((prev) => ({
              ...prev,
              [s.id]: !prev[s.id],
            }))
          }
          className={cn(
            "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50",
            hasFocusedChild && !childOpen
              ? "text-violet-300"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {childOpen ? (
            <ChevronDown className="h-3 w-3" />
          ) : (
            <ChevronRight className="h-3 w-3" />
          )}
          <Users className="h-2.5 w-2.5 text-violet-400 shrink-0" />
          <span>{childLabel}</span>
          {anyRunning && (
            <Loader2 className="h-2.5 w-2.5 animate-spin text-violet-400" />
          )}
          {hasFocusedChild && !childOpen && !anyRunning && (
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-full bg-violet-400"
            />
          )}
        </button>
        {childOpen && (
          <div className="ml-3 pl-2.5 border-l border-violet-500/25 space-y-0.5">
            {children.map((child) => {
              const childProject =
                project ??
                (child.project_id ? projectById.get(child.project_id) : undefined);
              return renderSessionRow(child, childProject);
            })}
          </div>
        )}
      </div>
    );
  };

  const isCompactSidebar = typeof width === "number" && width < 260;

  const statusOptions = [
    {
      id: "all" as const,
      label: t("sidebar.statusFilter.all"),
      count: totalCount,
      accent: "default" as const,
    },
    {
      id: "working" as const,
      label: t("sidebar.statusFilter.working"),
      count: workingCount,
      accent: "primary" as const,
    },
    {
      id: "approval" as const,
      label: t("sidebar.statusFilter.needsApproval"),
      count: approvalCount,
      accent: "amber" as const,
    },
  ] as const;

  const focusStatusOption = (index: number) => {
    const total = statusOptions.length;
    const nextIdx = ((index % total) + total) % total;
    statusOptionRefs.current[nextIdx]?.focus();
  };

  useEffect(() => {
    localStorage.setItem(PROJECT_SORT_STORAGE_KEY, projectSortMode);
  }, [projectSortMode]);

  useEffect(() => {
    if (!sortMenuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        sortMenuRef.current &&
        !sortMenuRef.current.contains(event.target as Node)
      ) {
        setSortMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSortMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [sortMenuOpen]);

  useEffect(() => {
    if (!projectContextMenu) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        projectContextMenuRef.current &&
        !projectContextMenuRef.current.contains(event.target as Node)
      ) {
        setProjectContextMenu(null);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setProjectContextMenu(null);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [projectContextMenu]);

  useEffect(() => {
    if (!statusMenuOpen) return;
    const activeIndex = statusOptions.findIndex((o) => o.id === statusFilter);
    statusOptionRefs.current[activeIndex >= 0 ? activeIndex : 0]?.focus();
  }, [statusMenuOpen]);

  const renderEmptyFilterState = () => (
    <div className="px-3 py-6 text-center space-y-1.5">
      <p className="text-xs text-muted-foreground">
        {statusFilter === "approval"
          ? t("sidebar.statusFilter.emptyApproval")
          : t("sidebar.statusFilter.emptyWorking")}
      </p>
      <button
        type="button"
        onClick={() => setStatusFilter("all")}
        className="text-xs font-medium text-primary hover:underline cursor-pointer"
      >
        {t("sidebar.statusFilter.showAll")}
      </button>
    </div>
  );

  const renderProjectEntry = ({
    project,
    sessions,
  }: {
    project: Project;
    sessions: Session[];
  }) => {
    const isExpanded = isFiltering ? true : Boolean(expandedProjects[project.id]);
    const isSelectedProject =
      selectedProjectId === project.id && focusedSessionId === null;
    const badge = projectMonogram(project.name);
    const showAll = Boolean(showAllBySection[project.id]);
    const displayedSessions =
      isFiltering || showAll ? sessions : sessions.slice(0, DEFAULT_SECTION_CAP);
    const isDropTarget =
      dragOverTarget?.type === "project" &&
      dragOverTarget.projectId === project.id;
    const lifecycle = project.lifecycle_status ?? "active";
    const isPaused = lifecycle === "paused";
    const isArchived = lifecycle === "archived";
    const health = getProjectHealth(project, sessions);

    return (
      <div
        key={project.id}
        data-testid={`drop-zone-project-${project.id}`}
        data-project-lifecycle={lifecycle}
        onDragOver={(e) => {
          const session = resolveDraggedSession(e);
          if (!canMoveSessionToTarget(session, project.id)) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
          if (!isDropTarget) {
            setDragOverTarget({
              type: "project",
              projectId: project.id,
            });
          }
          if (!isExpanded) {
            scheduleHoverExpand(`project:${project.id}`, () =>
              setExpandedProjects((prev) => ({
                ...prev,
                [project.id]: true,
              })),
            );
          }
        }}
        onDragLeave={(e) => {
          if (
            e.relatedTarget instanceof Node &&
            e.currentTarget.contains(e.relatedTarget)
          ) {
            return;
          }
          if (isDropTarget) {
            setDragOverTarget(null);
          }
          if (hoverExpandKeyRef.current === `project:${project.id}`) {
            clearHoverExpandTimer();
          }
        }}
        onDrop={(e) => handleDropOnTarget(e, project.id)}
        className={cn(
          "space-y-1 rounded-lg transition-colors",
          isDropTarget && "ring-2 ring-primary/60 bg-primary/10 p-0.5",
        )}
      >
        <div
          onContextMenu={(e) => {
            if (!hasProjectMutationActions) return;
            e.preventDefault();
            openProjectContextMenuAt(project, e.clientX, e.clientY);
          }}
          className={cn(
            "group flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs transition-colors",
            isSelectedProject
              ? "bg-accent text-accent-foreground font-medium"
              : "hover:bg-accent/50 text-foreground",
            isPaused && "opacity-65",
            isArchived && "opacity-60",
          )}
        >
          <button
            type="button"
            aria-label={`Toggle ${project.name}`}
            onClick={() => toggleProject(project.id)}
            className="p-0.5 rounded hover:bg-background/60 text-muted-foreground shrink-0"
          >
            {isExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => onSelectProject(project.id)}
            className="flex-1 flex items-center gap-1.5 text-left min-w-0"
          >
            <span
              className={cn(
                "h-4 w-4 rounded border inline-flex items-center justify-center text-[9px] font-bold shrink-0",
                badge.colorClass,
              )}
              style={
                project.accent_color
                  ? {
                      borderColor: project.accent_color,
                      backgroundColor: `${project.accent_color}22`,
                      color: project.accent_color,
                    }
                  : undefined
              }
            >
              {badge.initials}
            </span>
            <span className="truncate font-medium">{project.name}</span>
            {project.pinned && (
              <Pin
                className="h-2.5 w-2.5 text-primary shrink-0 fill-current"
                aria-label={t("sidebar.pinnedProject")}
              />
            )}
            {isPaused && (
              <span
                data-testid={`project-paused-badge-${project.id}`}
                className="px-1 py-0 rounded text-[9px] font-medium bg-muted text-muted-foreground border border-border/70 shrink-0"
              >
                {t("sidebar.paused")}
              </span>
            )}
          </button>
          {isDropTarget ? (
            <span className="text-[10px] font-medium text-primary px-1.5 py-0.5 rounded bg-primary/15 shrink-0">
              {t("sidebar.moveHere")}
            </span>
          ) : (
            <div className="flex items-center gap-1 shrink-0">
              {/* Compact collapsed health counters */}
              {!isExpanded &&
                project.lifecycle_status !== "archived" &&
                project.lifecycle_status !== "paused" &&
                (health.attentionCount > 0 ||
                  health.runningCount > 0 ||
                  health.queuedCount > 0) && (
                  <div
                    data-testid={`project-health-counters-${project.id}`}
                    className="flex items-center gap-1 text-[10px] tabular-nums"
                  >
                    {health.attentionCount > 0 && (
                      <span
                        data-testid={`project-health-attention-${project.id}`}
                        title={t("sidebar.projectActions.needingAttention", {
                          count: health.attentionCount,
                        })}
                        className="inline-flex items-center gap-0.5 text-amber-500 font-semibold"
                      >
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse"
                        />
                        {health.attentionCount}
                      </span>
                    )}
                    {health.runningCount > 0 && (
                      <span
                        data-testid={`project-health-running-${project.id}`}
                        title={t("sidebar.projectActions.running", {
                          count: health.runningCount,
                        })}
                        className="inline-flex items-center gap-0.5 text-primary font-medium"
                      >
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        {health.runningCount}
                      </span>
                    )}
                    {health.queuedCount > 0 && (
                      <span
                        data-testid={`project-health-queued-${project.id}`}
                        title={t("sidebar.projectActions.queued", {
                          count: health.queuedCount,
                        })}
                        className="inline-flex items-center gap-0.5 text-muted-foreground"
                      >
                        <ListTodo className="h-2.5 w-2.5" />
                        {health.queuedCount}
                      </span>
                    )}
                  </div>
                )}
              {hasProjectMutationActions && (
                <button
                  type="button"
                  aria-label={`Project actions for ${project.name}`}
                  title={`Actions for ${project.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    openProjectContextMenuAt(project, rect.left, rect.bottom + 4);
                  }}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded hover:bg-background text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </button>
              )}
              {onSyncProjectWithWorker && (
                <button
                  type="button"
                  aria-label={t("sidebar.projectActions.syncWithWorker", {
                    project: project.name,
                  })}
                  title={t("sidebar.projectActions.syncWithRemoteWorker", {
                    project: project.name,
                  })}
                  onClick={() => onSyncProjectWithWorker(project)}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded hover:bg-background text-muted-foreground hover:text-foreground shrink-0"
                >
                  <Server className="h-3.5 w-3.5" />
                </button>
              )}
              {onCreateCaptainSession && (
                <button
                  type="button"
                  aria-label={t("sidebar.projectActions.newCaptainInProject", {
                    project: project.name,
                  })}
                  title={t("sidebar.projectActions.newCaptainInProject", {
                    project: project.name,
                  })}
                  disabled={isCreatingSession}
                  onClick={() => onCreateCaptainSession(project.id)}
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-1 rounded hover:bg-background text-primary/80 hover:text-primary shrink-0 cursor-pointer disabled:opacity-40 disabled:pointer-events-none"
                >
                  <Compass className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                aria-label={t("sidebar.newChatInProject", {
                  project: project.name,
                })}
                title={t("sidebar.newChatInProject", {
                  project: project.name,
                })}
                disabled={isCreatingSession}
                onClick={() => onCreateSession(project.id)}
                className="opacity-70 group-hover:opacity-100 p-1 rounded hover:bg-background text-muted-foreground hover:text-foreground shrink-0 disabled:opacity-40 disabled:pointer-events-none"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>

        {isExpanded && (
          <div className="pl-3 space-y-1">
            {sessions.length === 0 ? (
              <p className="px-2 py-1 text-[11px] text-muted-foreground">
                {t("sidebar.noChats")}
              </p>
            ) : (
              <>
                {displayedSessions.map((s) => {
                  const children = childrenByParentId[s.id] ?? [];
                  return (
                    <div key={s.id} className="space-y-0.5">
                      {renderSessionRow(s, project)}
                      {children.length > 0 &&
                        renderChildRunsDisclosure(s, children, project)}
                    </div>
                  );
                })}
                {!isFiltering && sessions.length > DEFAULT_SECTION_CAP && (
                  <button
                    type="button"
                    onClick={() =>
                      setShowAllBySection((prev) => ({
                        ...prev,
                        [project.id]: !prev[project.id],
                      }))
                    }
                    className="w-full px-2 py-1 rounded text-left text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent/40 transition-colors"
                  >
                    {showAll
                      ? t("sidebar.showLess")
                      : t("sidebar.showMore", {
                          count: sessions.length - DEFAULT_SECTION_CAP,
                        })}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      style={width ? { width: `${width}px` } : undefined}
      className="w-72 max-w-full h-full border-r border-border bg-card md:bg-card/40 helix-glass-sidebar flex flex-col shrink-0"
    >
      {/* Top 2-Row Header */}
      <div className="px-3 pt-2.5 pb-2 border-b border-border/80 space-y-2 shrink-0">
        {/* Row 1: Primary + New chat CTA + Compact New project icon (36px) */}
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label={t("sidebar.newChat")}
            title={t("sidebar.newChatShortcut")}
            disabled={isCreatingSession}
            onClick={onCreateStandaloneSession}
            className="flex-1 min-w-0 h-9 px-3 rounded-lg border border-primary/25 bg-primary/10 hover:bg-primary/15 text-primary inline-flex items-center gap-2 text-xs font-medium transition-colors cursor-pointer disabled:opacity-60 disabled:pointer-events-none"
          >
            <Plus className="h-4 w-4 text-primary shrink-0" />
            <span className="truncate">{t("sidebar.newChat")}</span>
          </button>
          {onCreateCaptainSession && (
            <button
              type="button"
              aria-label={t("sidebar.newWorkspaceCaptain")}
              title={t("sidebar.newWorkspaceCaptain")}
              disabled={isCreatingSession}
              onClick={() => onCreateCaptainSession(null)}
              className="h-9 w-9 inline-flex items-center justify-center rounded-lg border border-primary/25 bg-primary/10 hover:bg-primary/15 text-primary transition-colors shrink-0 cursor-pointer disabled:opacity-60 disabled:pointer-events-none"
            >
              <Compass className="h-4 w-4" />
            </button>
          )}
          <button
            type="button"
            aria-label={t("sidebar.newProject")}
            title={t("sidebar.newProject")}
            onClick={handleOpenCreateProject}
            className={cn(
              "h-9 w-9 inline-flex items-center justify-center rounded-lg border border-border/80 bg-muted/50 hover:bg-accent text-foreground/75 hover:text-foreground transition-colors shrink-0 cursor-pointer",
              isCreating && "bg-accent text-foreground border-border",
            )}
          >
            <FolderPlus className="h-4 w-4" />
          </button>
          {onCloseMobileDrawer && (
            <button
              type="button"
              data-testid="mobile-sidebar-close"
              aria-label={t("sidebar.closeSidebar")}
              title={t("sidebar.closeSidebar")}
              onClick={onCloseMobileDrawer}
              className="md:hidden h-9 w-9 inline-flex items-center justify-center rounded-lg border border-border/80 bg-muted/50 hover:bg-accent text-muted-foreground hover:text-foreground transition-colors shrink-0 cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {/* Workspace Navigation (Mission Control, Workflows, Inbox, Pull Requests, Issues) */}
        {(onOpenMissionControl ||
          onOpenWorkflows ||
          onOpenInbox ||
          onOpenPullRequests ||
          onOpenIssues) && (
          <nav
            aria-label={t("sidebar.ariaLabel")}
            data-testid="sidebar-workspace-nav"
            className="space-y-0.5 pt-0.5"
          >
            {onOpenMissionControl && (
              <button
                type="button"
                aria-label={t("views.missionControl")}
                aria-current={isMissionControlActive ? "page" : undefined}
                title={
                  workspaceShortcuts?.missionControl
                    ? `${t("views.missionControl")} (${workspaceShortcuts.missionControl})`
                    : t("views.missionControl")
                }
                onClick={onOpenMissionControl}
                onContextMenu={(e) =>
                  openWorkspaceNavContextMenu(
                    e,
                    "missionControl",
                    t("views.missionControl"),
                  )
                }
                className={cn(
                  "w-full h-10 md:h-7 px-2 rounded-md inline-flex items-center justify-between gap-2 text-xs font-medium transition-colors cursor-pointer",
                  isMissionControlActive
                    ? "bg-primary/15 text-primary"
                    : "text-foreground/80 hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <LayoutDashboard className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{t("views.missionControl")}</span>
                </span>
                {missionControlBadgeCount > 0 && (
                  <span
                    data-testid="mission-control-attention-badge"
                    className="min-w-[16px] h-4 px-1 rounded-full bg-amber-500/20 text-amber-500 text-[10px] font-semibold tabular-nums inline-flex items-center justify-center shrink-0"
                  >
                    {missionControlBadgeCount > 99
                      ? "99+"
                      : missionControlBadgeCount}
                  </span>
                )}
              </button>
            )}
            {onOpenWorkflows && (
              <button
                type="button"
                data-testid="sidebar-nav-workflows"
                aria-label={t("views.workflows")}
                aria-current={isWorkflowsActive ? "page" : undefined}
                title={t("views.workflows")}
                onClick={onOpenWorkflows}
                onContextMenu={(e) =>
                  openWorkspaceNavContextMenu(
                    e,
                    "workflows",
                    t("views.workflows"),
                  )
                }
                className={cn(
                  "w-full h-10 md:h-7 px-2 rounded-md inline-flex items-center justify-between gap-2 text-xs font-medium transition-colors cursor-pointer",
                  isWorkflowsActive
                    ? "bg-primary/15 text-primary"
                    : "text-foreground/80 hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <Workflow className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{t("views.workflows")}</span>
                </span>
              </button>
            )}
            {onOpenInbox && (
              <button
                type="button"
                aria-label={t("views.inbox")}
                aria-current={isInboxActive ? "page" : undefined}
                title={
                  workspaceShortcuts?.inbox
                    ? `${t("views.inbox")} (${workspaceShortcuts.inbox})`
                    : t("views.inbox")
                }
                onClick={onOpenInbox}
                onContextMenu={(e) =>
                  openWorkspaceNavContextMenu(e, "inbox", t("views.inbox"))
                }
                className={cn(
                  "w-full h-10 md:h-7 px-2 rounded-md inline-flex items-center justify-between gap-2 text-xs font-medium transition-colors cursor-pointer",
                  isInboxActive
                    ? "bg-primary/15 text-primary"
                    : "text-foreground/80 hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <Inbox className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{t("views.inbox")}</span>
                </span>
                {inboxBadgeCount > 0 && (
                  <span
                    data-testid="inbox-unread-badge"
                    className="min-w-[16px] h-4 px-1 rounded-full bg-amber-500/20 text-amber-500 text-[10px] font-semibold tabular-nums inline-flex items-center justify-center shrink-0"
                  >
                    {inboxBadgeCount > 99 ? "99+" : inboxBadgeCount}
                  </span>
                )}
              </button>
            )}
            {onOpenPullRequests && (
              <button
                type="button"
                aria-label={t("views.pullRequests")}
                aria-current={isPullRequestsActive ? "page" : undefined}
                title={
                  pullRequestBadgeCount > 0
                    ? `${t("sidebar.pullRequestsNeedingReview", { count: pullRequestBadgeCount })}${workspaceShortcuts?.pullRequests ? ` — ${workspaceShortcuts.pullRequests}` : ""}`
                    : workspaceShortcuts?.pullRequests
                      ? `${t("views.pullRequests")} (${workspaceShortcuts.pullRequests})`
                      : t("views.pullRequests")
                }
                onClick={onOpenPullRequests}
                onContextMenu={(e) =>
                  openWorkspaceNavContextMenu(
                    e,
                    "pullRequests",
                    t("views.pullRequests"),
                  )
                }
                className={cn(
                  "w-full h-10 md:h-7 px-2 rounded-md inline-flex items-center justify-between gap-2 text-xs font-medium transition-colors cursor-pointer",
                  isPullRequestsActive
                    ? "bg-primary/15 text-primary"
                    : "text-foreground/80 hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <GitPullRequest className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{t("views.pullRequests")}</span>
                </span>
                {pullRequestBadgeCount > 0 && (
                  <span
                    data-testid="pr-review-badge"
                    className="min-w-[16px] h-4 px-1 rounded-full bg-primary text-primary-foreground text-[10px] font-semibold tabular-nums inline-flex items-center justify-center shrink-0"
                  >
                    {pullRequestBadgeCount > 99 ? "99+" : pullRequestBadgeCount}
                  </span>
                )}
              </button>
            )}
            {onOpenIssues && (
              <button
                type="button"
                aria-label={t("views.issuesAndWorkItems")}
                aria-current={isIssuesActive ? "page" : undefined}
                title={
                  workspaceShortcuts?.issues
                    ? `${t("views.issuesAndWorkItems")} (${workspaceShortcuts.issues})`
                    : t("views.issuesAndWorkItems")
                }
                onClick={onOpenIssues}
                onContextMenu={(e) =>
                  openWorkspaceNavContextMenu(
                    e,
                    "issues",
                    t("views.issuesAndWorkItems"),
                  )
                }
                className={cn(
                  "w-full h-10 md:h-7 px-2 rounded-md inline-flex items-center justify-between gap-2 text-xs font-medium transition-colors cursor-pointer",
                  isIssuesActive
                    ? "bg-primary/15 text-primary"
                    : "text-foreground/80 hover:bg-accent/60 hover:text-foreground",
                )}
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <CircleDot className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{t("views.issuesAndWorkItems")}</span>
                </span>
              </button>
            )}
          </nav>
        )}

        {/* Row 2: Lightweight View Tabs + Status Filter Dropdown + Collapse/Expand All */}
        <div className="h-7 flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1 min-w-0">
            <button
              type="button"
              aria-label={t("sidebar.grouped")}
              title={t("sidebar.grouped")}
              aria-pressed={viewMode === "grouped"}
              onClick={() => setViewMode("grouped")}
              className={cn(
                "h-6 px-2 rounded-md inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer shrink-0",
                viewMode === "grouped"
                  ? "bg-accent/80 text-foreground"
                  : "text-muted-foreground hover:bg-accent/40 hover:text-foreground",
              )}
            >
              <Layers className="h-3 w-3 shrink-0" />
              {!isCompactSidebar && <span>{t("sidebar.grouped")}</span>}
            </button>
            <button
              type="button"
              aria-label={t("sidebar.recent")}
              title={t("sidebar.recent")}
              aria-pressed={viewMode === "recent"}
              onClick={() => setViewMode("recent")}
              className={cn(
                "h-6 px-2 rounded-md inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer shrink-0",
                viewMode === "recent"
                  ? "bg-accent/80 text-foreground"
                  : "text-muted-foreground hover:bg-accent/40 hover:text-foreground",
              )}
            >
              <Clock className="h-3 w-3 shrink-0" />
              {!isCompactSidebar && <span>{t("sidebar.recent")}</span>}
            </button>
          </div>

          <div className="flex items-center gap-1 shrink-0 min-w-0">
            <div ref={statusMenuRef} className="relative shrink-0">
              <button
                ref={statusTriggerRef}
                type="button"
                aria-label={t("sidebar.statusFilter.ariaLabel")}
                title={
                  statusFilter === "approval"
                    ? t("sidebar.statusFilter.titleApproval")
                    : statusFilter === "working"
                      ? t("sidebar.statusFilter.titleWorking")
                      : t("sidebar.statusFilter.ariaLabel")
                }
                aria-haspopup="menu"
                aria-expanded={statusMenuOpen}
                onClick={() => setStatusMenuOpen((v) => !v)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    setStatusMenuOpen(true);
                  }
                }}
                className={cn(
                  "h-6 max-w-[118px] px-1.5 inline-flex items-center gap-1 rounded-md border text-[11px] font-medium transition-colors cursor-pointer",
                  statusFilter === "approval"
                    ? "border-amber-500/40 bg-amber-500/15 text-amber-500"
                    : statusFilter === "working"
                      ? "border-primary/35 bg-primary/15 text-primary"
                      : approvalCount > 0
                        ? "border-amber-500/35 bg-amber-500/10 text-foreground hover:bg-amber-500/15"
                        : "border-transparent bg-transparent text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                )}
              >
                {statusFilter === "all" && approvalCount > 0 && (
                  <span
                    aria-hidden="true"
                    className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse shrink-0"
                  />
                )}
                <span className="truncate">
                  {statusFilter === "all"
                    ? t("sidebar.statusFilter.all")
                    : statusFilter === "working"
                      ? t("sidebar.statusFilter.working")
                      : t("sidebar.statusFilter.approval")}
                </span>
                {statusFilter === "working" && workingCount > 0 && (
                  <span className="text-[10px] tabular-nums opacity-85 shrink-0">
                    ({workingCount})
                  </span>
                )}
                {statusFilter === "approval" && approvalCount > 0 && (
                  <span className="text-[10px] tabular-nums opacity-85 shrink-0">
                    ({approvalCount})
                  </span>
                )}
                {statusFilter === "all" && approvalCount > 0 && (
                  <span className="text-[10px] tabular-nums font-semibold text-amber-500 shrink-0">
                    {approvalCount}
                  </span>
                )}
                <ChevronDown
                  className={cn(
                    "h-3 w-3 shrink-0 opacity-70 transition-transform",
                    statusMenuOpen && "rotate-180",
                  )}
                />
              </button>

              {statusMenuOpen && (
                <div
                  role="menu"
                  aria-label={t("sidebar.statusFilter.menuAria")}
                  className="absolute right-0 top-full mt-1 z-50 min-w-[172px] rounded-lg border border-border bg-popover p-1 shadow-lg text-popover-foreground"
                >
                  {statusOptions.map((opt, idx) => {
                    const isSelected = statusFilter === opt.id;
                    const highlightAmber =
                      opt.accent === "amber" && opt.count > 0;
                    const showCount =
                      opt.id === "all" ? true : opt.count > 0;
                    return (
                      <button
                        key={opt.id}
                        ref={(el) => {
                          statusOptionRefs.current[idx] = el;
                        }}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        onClick={() => {
                          setStatusFilter(opt.id);
                          setStatusMenuOpen(false);
                          statusTriggerRef.current?.focus();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "ArrowDown") {
                            e.preventDefault();
                            focusStatusOption(idx + 1);
                          } else if (e.key === "ArrowUp") {
                            e.preventDefault();
                            focusStatusOption(idx - 1);
                          } else if (e.key === "Home") {
                            e.preventDefault();
                            focusStatusOption(0);
                          } else if (e.key === "End") {
                            e.preventDefault();
                            focusStatusOption(statusOptions.length - 1);
                          }
                        }}
                        className={cn(
                          "w-full flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-primary/60",
                          isSelected
                            ? highlightAmber
                              ? "bg-amber-500/15 text-amber-500 font-medium"
                              : "bg-accent text-foreground font-medium"
                            : highlightAmber
                              ? "text-amber-500 hover:bg-amber-500/10 focus:bg-amber-500/10"
                              : "text-foreground/85 hover:bg-accent/70 focus:bg-accent/70 hover:text-foreground",
                        )}
                      >
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          <Check
                            className={cn(
                              "h-3 w-3 shrink-0",
                              isSelected ? "opacity-100" : "opacity-0",
                            )}
                          />
                          <span className="truncate">{opt.label}</span>
                        </span>
                        {showCount && (
                          <span
                            className={cn(
                              "px-1.5 py-0.5 rounded-full text-[10px] leading-none font-medium tabular-nums shrink-0",
                              opt.accent === "amber"
                                ? "bg-amber-500/20 text-amber-500"
                                : opt.accent === "primary"
                                  ? "bg-primary/15 text-primary"
                                  : "bg-muted text-muted-foreground",
                            )}
                          >
                            {opt.count}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {(onCreateTag || onUpdateTag || onDeleteTag) && (
              <button
                type="button"
                aria-label={t("sidebar.manageTags")}
                title={t("sidebar.manageConversationTags")}
                onClick={() => setShowTagManager(true)}
                className={cn(
                  "h-6 w-6 inline-flex items-center justify-center rounded-md transition-colors shrink-0 cursor-pointer",
                  selectedTagId
                    ? "bg-primary/15 text-primary"
                    : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
                )}
              >
                <TagIcon className="h-3.5 w-3.5" />
              </button>
            )}

            {viewMode === "grouped" && (
              <button
                type="button"
                aria-label={
                  hasAnyExpanded
                    ? t("sidebar.collapseAll")
                    : t("sidebar.expandAll")
                }
                title={
                  hasAnyExpanded
                    ? t("sidebar.collapseAllProjects")
                    : t("sidebar.expandAllProjects")
                }
                disabled={isFiltering}
                onClick={handleToggleCollapseAll}
                className="h-6 w-6 inline-flex items-center justify-center rounded-md text-muted-foreground hover:bg-accent/70 hover:text-foreground disabled:opacity-40 disabled:pointer-events-none transition-colors shrink-0 cursor-pointer"
              >
                {hasAnyExpanded ? (
                  <FoldVertical className="h-3.5 w-3.5" />
                ) : (
                  <UnfoldVertical className="h-3.5 w-3.5" />
                )}
              </button>
            )}
          </div>
        </div>

        {/* Row 3: Tag Filter Chips (shown when tags exist) */}
        {tags.length > 0 && (
          <div
            data-testid="sidebar-tag-filter-bar"
            role="group"
            aria-label={t("sidebar.filterByTag")}
            className="flex items-center gap-1 overflow-x-auto no-scrollbar pt-0.5"
          >
            {selectedTagId && (
              <button
                type="button"
                aria-label={t("sidebar.clearTagFilter")}
                onClick={() => setSelectedTagId(null)}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-medium border border-border bg-muted/60 text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
              >
                <X className="h-2.5 w-2.5" />
                {t("sidebar.statusFilter.all")}
              </button>
            )}
            {tags.map((tag) => {
              const active = selectedTagId === tag.id;
              return (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={active}
                  aria-label={`Filter by tag ${tag.name}`}
                  onClick={() =>
                    setSelectedTagId((prev) => (prev === tag.id ? null : tag.id))
                  }
                  className={cn(
                    "inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium border transition-colors shrink-0 max-w-[120px] cursor-pointer",
                    active ? "ring-1 ring-offset-1 ring-offset-sidebar" : "opacity-80 hover:opacity-100",
                  )}
                  style={{
                    backgroundColor: active ? `${tag.color}30` : `${tag.color}14`,
                    borderColor: active ? tag.color : `${tag.color}45`,
                    color: tag.color,
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: tag.color }}
                  />
                  <span className="truncate">{tag.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {isCreating && (
        <div className="p-3 border-b border-border bg-card space-y-2">
          <Input
            placeholder="Project name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <Input
            placeholder="Description (optional)"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
          <div className="flex gap-1.5 items-center">
            <Input
              className="font-mono text-xs flex-1"
              placeholder="Working directory (optional)"
              value={workingDir}
              onChange={(e) => setWorkingDir(e.target.value)}
            />
            <Button
              type="button"
              size="icon"
              variant="outline"
              aria-label="Browse working directory"
              title="Browse folder"
              onClick={handlePickWorkingDir}
            >
              <FolderOpen className="h-3.5 w-3.5" />
            </Button>
          </div>
          <div className="flex gap-2">
            <Button size="sm" className="flex-1" onClick={submit}>
              Create
            </Button>
            <Button
              size="sm"
              variant="secondary"
              className="flex-1"
              onClick={() => setIsCreating(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      <OverlayScrollArea className="flex-1 min-h-0" contentClassName="p-2 space-y-3">
        {pinnedEntries.length > 0 && (
          <div className="space-y-1 pb-2 border-b border-border/50">
            <button
              type="button"
              aria-label={t("sidebar.togglePinned")}
              onClick={() => setPinnedExpanded((v) => !v)}
              className="w-full flex items-center gap-1.5 rounded-md px-1.5 py-1 text-left hover:bg-accent/50 transition-colors"
            >
              {isFiltering || pinnedExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              )}
              <Pin className="h-3 w-3 text-primary shrink-0" />
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t("sidebar.pinned")}
              </span>
              <span className="ml-auto text-[10px] text-muted-foreground/75 tabular-nums">
                {pinnedEntries.length}
              </span>
            </button>
            {(isFiltering || pinnedExpanded) && (
              <div className="pl-2 space-y-1">
                {pinnedEntries.map(({ session, project }) =>
                  renderSessionRow(session, project, {
                    showScopeBadge: true,
                    keyPrefix: "pin-",
                  }),
                )}
              </div>
            )}
          </div>
        )}

        {viewMode === "recent" ? (
          recentEntries.length === 0 && pinnedEntries.length === 0 ? (
            isFiltering ? (
              renderEmptyFilterState()
            ) : (
              <p className="p-4 text-center text-xs text-muted-foreground">
                {t("sidebar.noChatsYet")}
              </p>
            )
          ) : recentEntries.length === 0 ? null : (
            <div className="space-y-1">
              {recentEntries.map(({ session, project }) =>
                renderSessionRow(session, project, {
                  showScopeBadge: true,
                  keyPrefix: "recent-",
                }),
              )}
            </div>
          )
        ) : isFiltering &&
          filteredCaptainEntries.length === 0 &&
          filteredQuickChats.length === 0 &&
          filteredProjects.length === 0 ? (
          renderEmptyFilterState()
        ) : (
          <>
            {(!isFiltering || filteredCaptainEntries.length > 0) && (
              <div
                data-testid="sidebar-captains-section"
                className="space-y-1 pb-2 border-b border-border/50"
              >
                <div className="flex items-center gap-1 px-1.5 py-0.5">
                  <button
                    type="button"
                    aria-label={t("sidebar.toggleCaptains")}
                    aria-expanded={isFiltering || captainsExpanded}
                    onClick={() => setCaptainsExpanded((v) => !v)}
                    className="flex-1 min-w-0 flex items-center gap-1.5 rounded-md py-0.5 text-left hover:bg-accent/50 transition-colors cursor-pointer"
                  >
                    {isFiltering || captainsExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    )}
                    <Compass
                      className="h-3 w-3 text-primary shrink-0"
                      aria-hidden="true"
                    />
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      {t("sidebar.captains")}
                    </span>
                    {filteredCaptainEntries.length > 0 && (
                      <span
                        data-testid="sidebar-captains-count"
                        className="text-[10px] text-muted-foreground/75 tabular-nums"
                      >
                        {filteredCaptainEntries.length}
                      </span>
                    )}
                  </button>
                  {onCreateCaptainSession && (
                    <button
                      ref={captainScopeTriggerRef}
                      type="button"
                      data-testid="sidebar-captains-new-btn"
                      aria-label={t("sidebar.newCaptain")}
                      title={t("sidebar.newCaptain")}
                      aria-haspopup={projects.length > 0 ? "menu" : undefined}
                      aria-expanded={
                        projects.length > 0
                          ? Boolean(captainScopePopover)
                          : undefined
                      }
                      disabled={isCreatingSession}
                      onClick={handleNewCaptainTriggerClick}
                      className={cn(
                        "p-0.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer shrink-0 disabled:opacity-40 disabled:pointer-events-none",
                        captainScopePopover && "bg-accent text-foreground",
                      )}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                {(isFiltering || captainsExpanded) &&
                  (filteredCaptainEntries.length === 0 ? (
                    <div
                      data-testid="sidebar-captains-empty"
                      className="px-2.5 py-1"
                    >
                      {onCreateCaptainSession ? (
                        <button
                          type="button"
                          data-testid="sidebar-captains-empty-start-btn"
                          disabled={isCreatingSession}
                          onClick={handleNewCaptainTriggerClick}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-60 disabled:pointer-events-none"
                        >
                          <Plus className="h-3 w-3" />
                          <span>{t("sidebar.startCaptain")}</span>
                        </button>
                      ) : (
                        <p className="text-[11px] text-muted-foreground">
                          {t("sidebar.noCaptainsYet")}
                        </p>
                      )}
                    </div>
                  ) : (
                    <div className="pl-2 space-y-1">
                      {filteredCaptainEntries.map(({ session, project }) => {
                        const children = childrenByParentId[session.id] ?? [];
                        return (
                          <div key={session.id} className="space-y-0.5">
                            {renderSessionRow(session, project, {
                              showScopeBadge: true,
                              hideCaptainBadge: true,
                            })}
                            {children.length > 0 &&
                              renderChildRunsDisclosure(
                                session,
                                children,
                                project,
                              )}
                          </div>
                        );
                      })}
                    </div>
                  ))}
              </div>
            )}

            {(!isFiltering || filteredQuickChats.length > 0) && (
              <div
                data-testid="drop-zone-quick-chats"
                onDragOver={(e) => {
                  const session = resolveDraggedSession(e);
                  if (!canMoveSessionToTarget(session, null)) return;
                  e.preventDefault();
                  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                  if (dragOverTarget?.type !== "quick") {
                    setDragOverTarget({ type: "quick" });
                  }
                  if (!isFiltering && !quickChatsExpanded) {
                    scheduleHoverExpand("quick", () =>
                      setQuickChatsExpanded(true),
                    );
                  }
                }}
                onDragLeave={(e) => {
                  if (
                    e.relatedTarget instanceof Node &&
                    e.currentTarget.contains(e.relatedTarget)
                  ) {
                    return;
                  }
                  if (dragOverTarget?.type === "quick") {
                    setDragOverTarget(null);
                  }
                  if (hoverExpandKeyRef.current === "quick") {
                    clearHoverExpandTimer();
                  }
                }}
                onDrop={(e) => handleDropOnTarget(e, null)}
                className={cn(
                  "space-y-1 pb-2 border-b border-border/50 rounded-lg transition-colors",
                  dragOverTarget?.type === "quick" &&
                    "ring-2 ring-primary/60 bg-primary/10 px-1 py-1",
                )}
              >
                <button
                  type="button"
                  aria-label={t("sidebar.toggleQuickChats")}
                  onClick={() => setQuickChatsExpanded((v) => !v)}
                  className="w-full flex items-center gap-1.5 rounded-md px-1.5 py-1 text-left hover:bg-accent/50 transition-colors"
                >
                  {isFiltering || quickChatsExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  )}
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("views.quickChats")}
                  </span>
                  {dragOverTarget?.type === "quick" ? (
                    <span className="ml-auto text-[10px] font-medium text-primary px-1.5 py-0.5 rounded bg-primary/15">
                      {t("sidebar.moveHere")}
                    </span>
                  ) : (
                    filteredQuickChats.length > 0 && (
                      <span className="ml-auto text-[10px] text-muted-foreground/75 tabular-nums">
                        {filteredQuickChats.length}
                      </span>
                    )
                  )}
                </button>
                {(isFiltering || quickChatsExpanded) &&
                  (filteredQuickChats.length === 0 ? (
                    <div className="px-2 py-1.5 space-y-1">
                      <p className="text-[11px] text-muted-foreground">
                        {t("sidebar.quickChatsEmpty")}
                      </p>
                      <button
                        type="button"
                        disabled={isCreatingSession}
                        onClick={onCreateQuickChat ?? onCreateStandaloneSession}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-60 disabled:pointer-events-none"
                      >
                        <Plus className="h-3 w-3" />
                        {t("sidebar.startQuickChat")}
                      </button>
                    </div>
                  ) : (
                    <div className="pl-3 space-y-1">
                      {(isFiltering || showAllBySection["quick"]
                        ? filteredQuickChats
                        : filteredQuickChats.slice(0, QUICK_CHATS_DEFAULT_CAP)
                      ).map((s) => {
                        const children = childrenByParentId[s.id] ?? [];
                        return (
                          <div key={s.id} className="space-y-0.5">
                            {renderSessionRow(s)}
                            {children.length > 0 && (
                              renderChildRunsDisclosure(s, children)
                            )}
                          </div>
                        );
                      })}
                      {!isFiltering &&
                        filteredQuickChats.length > QUICK_CHATS_DEFAULT_CAP && (
                          <button
                            type="button"
                            onClick={() =>
                              setShowAllBySection((prev) => ({
                                ...prev,
                                quick: !prev["quick"],
                              }))
                            }
                            className="w-full px-2 py-1 rounded text-left text-[11px] text-muted-foreground hover:text-foreground hover:bg-accent/40 transition-colors"
                          >
                            {showAllBySection["quick"]
                              ? t("sidebar.showLess")
                              : t("sidebar.showMore", {
                                  count:
                                    filteredQuickChats.length -
                                    QUICK_CHATS_DEFAULT_CAP,
                                })}
                          </button>
                        )}
                    </div>
                  ))}
              </div>
            )}

            {(!isFiltering || filteredProjects.length > 0) && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 px-1.5 py-0.5">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {t("views.projects")}
                  </span>
                  {activeProjectCount > 0 && (
                    <span className="text-[10px] text-muted-foreground/75 tabular-nums">
                      {activeProjectCount}
                    </span>
                  )}
                  <div className="ml-auto flex items-center gap-0.5">
                    <div ref={sortMenuRef} className="relative">
                      <button
                        type="button"
                        aria-label={t("sidebar.sort.ariaLabel")}
                        title={t("sidebar.sort.title", {
                          mode: t(`sidebar.sort.${projectSortMode}`),
                        })}
                        aria-haspopup="menu"
                        aria-expanded={sortMenuOpen}
                        onClick={() => setSortMenuOpen((v) => !v)}
                        className={cn(
                          "p-0.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer",
                          sortMenuOpen && "bg-accent text-foreground",
                        )}
                      >
                        <ArrowUpDown className="h-3.5 w-3.5" />
                      </button>
                      {sortMenuOpen && (
                        <div
                          role="menu"
                          aria-label={t("sidebar.sort.menuAria")}
                          className="absolute right-0 top-full mt-1 z-50 w-40 rounded-lg border border-border bg-popover p-1 shadow-lg text-popover-foreground text-xs"
                        >
                          {PROJECT_SORT_OPTIONS.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              role="menuitemradio"
                              aria-checked={projectSortMode === opt.id}
                              onClick={() => {
                                setProjectSortMode(opt.id);
                                setSortMenuOpen(false);
                              }}
                              className={cn(
                                "w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors cursor-pointer",
                                projectSortMode === opt.id
                                  ? "bg-accent text-foreground font-medium"
                                  : "text-foreground/85 hover:bg-accent/70",
                              )}
                            >
                              <Check
                                className={cn(
                                  "h-3 w-3 shrink-0",
                                  projectSortMode === opt.id
                                    ? "opacity-100 text-primary"
                                    : "opacity-0",
                                )}
                              />
                              <span className="truncate">
                                {t(`sidebar.sort.${opt.id}`)}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    {onOpenPullRemoteProject && (
                      <button
                        type="button"
                        aria-label={t("sidebar.projectActions.pullFromWorker")}
                        title={t("sidebar.projectActions.pullFromRemoteWorker")}
                        onClick={onOpenPullRemoteProject}
                        className="p-0.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={t("sidebar.addProject")}
                      title={t("sidebar.newProject")}
                      onClick={handleOpenCreateProject}
                      className="p-0.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                {!isFiltering && projects.length === 0 && (
                  <button
                    type="button"
                    onClick={handleOpenCreateProject}
                    className="w-full text-left p-3 rounded-lg border border-dashed border-border/70 bg-card/30 hover:bg-accent/50 hover:border-border transition-colors space-y-1 cursor-pointer"
                  >
                    <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <FolderPlus className="h-3.5 w-3.5 text-primary shrink-0" />
                      <span>{t("sidebar.createProjectTitle")}</span>
                    </div>
                    <p className="text-[11px] text-muted-foreground leading-relaxed">
                      {t("sidebar.createProjectDescription")}
                    </p>
                  </button>
                )}

                {pinnedProjectEntries.length > 0 && (
                  <div
                    data-testid="sidebar-pinned-projects"
                    className="space-y-1"
                  >
                    {pinnedProjectEntries.map(renderProjectEntry)}
                  </div>
                )}

                {groupedProjectBuckets.map(({ groupName, entries }) => {
                  const isGroupCollapsed = Boolean(collapsedGroups[groupName]);
                  const showGroupItems = isFiltering || !isGroupCollapsed;
                  return (
                    <div
                      key={`group-${groupName}`}
                      data-testid={`sidebar-project-group-${groupName}`}
                      className="space-y-1 pt-0.5"
                    >
                      <button
                        type="button"
                        aria-expanded={showGroupItems}
                        onClick={() =>
                          setCollapsedGroups((prev) => ({
                            ...prev,
                            [groupName]: !prev[groupName],
                          }))
                        }
                        className="w-full flex items-center gap-1.5 px-1.5 py-0.5 rounded text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent/40 transition-colors cursor-pointer"
                      >
                        {showGroupItems ? (
                          <ChevronDown className="h-3 w-3 shrink-0" />
                        ) : (
                          <ChevronRight className="h-3 w-3 shrink-0" />
                        )}
                        <Folder className="h-3 w-3 shrink-0 opacity-75" />
                        <span className="truncate">{groupName}</span>
                        <span className="ml-auto text-[10px] opacity-75 tabular-nums">
                          {entries.length}
                        </span>
                      </button>
                      {showGroupItems && (
                        <div className="pl-2 space-y-1">
                          {entries.map(renderProjectEntry)}
                        </div>
                      )}
                    </div>
                  );
                })}

                {ungroupedProjectEntries.map(renderProjectEntry)}

                {archivedProjectEntries.length > 0 && (
                  <div
                    data-testid="sidebar-archived-projects"
                    className="pt-1.5 mt-1 border-t border-border/50 space-y-1"
                  >
                    <button
                      type="button"
                      aria-expanded={isFiltering || archivedExpanded}
                      onClick={() => setArchivedExpanded((v) => !v)}
                      className="w-full flex items-center gap-1.5 px-1.5 py-1 rounded text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-accent/40 transition-colors cursor-pointer"
                    >
                      {isFiltering || archivedExpanded ? (
                        <ChevronDown className="h-3 w-3 shrink-0" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0" />
                      )}
                      <Archive className="h-3 w-3 shrink-0 opacity-75" />
                      <span>{t("sidebar.archived")}</span>
                      <span className="ml-auto text-[10px] opacity-75 tabular-nums">
                        {archivedProjectEntries.length}
                      </span>
                    </button>
                    {(isFiltering || archivedExpanded) && (
                      <div className="pl-1 space-y-1">
                        {archivedProjectEntries.map(renderProjectEntry)}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* Collapsible Snoozed Sessions Section */}
        {snoozedEntries.length > 0 && (
          <div
            data-testid="sidebar-snoozed-sessions"
            className="pt-2 mt-2 border-t border-border/50 space-y-1"
          >
            <button
              type="button"
              aria-expanded={snoozedExpanded}
              onClick={() => setSnoozedExpanded((v) => !v)}
              className="w-full flex items-center gap-1.5 px-1.5 py-1 rounded text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground hover:bg-accent/40 transition-colors cursor-pointer"
            >
              {snoozedExpanded ? (
                <ChevronDown className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5 shrink-0" />
              )}
              <BellOff className="h-3 w-3 shrink-0 opacity-75" />
              <span>{t("sidebar.snoozed")}</span>
              <span className="ml-auto text-[10px] opacity-75 tabular-nums">
                {snoozedEntries.length}
              </span>
            </button>
            {snoozedExpanded && (
              <div className="pl-2 space-y-1">
                {snoozedEntries.map(({ session, project }) => (
                  <div
                    key={`snoozed-${session.id}`}
                    data-testid={`sidebar-snoozed-row-${session.id}`}
                    className="group rounded-lg px-2 py-1.5 bg-muted/30 hover:bg-accent/40 transition-colors flex items-center justify-between gap-1.5"
                  >
                    <button
                      type="button"
                      onClick={() => onOpenSession(session, "focus")}
                      className="min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <div className="text-xs font-medium text-muted-foreground group-hover:text-foreground truncate">
                        {session.title}
                      </div>
                      <div className="text-[10px] text-muted-foreground/80 truncate flex items-center gap-1">
                        {project && <span>{project.name} ·</span>}
                        {session.snoozed_until && (
                          <span>{formatSnoozeShort(session.snoozed_until)}</span>
                        )}
                      </div>
                    </button>
                    {onUnsnoozeSession && (
                      <button
                        type="button"
                        aria-label={`Unsnooze ${session.title}`}
                        title={t("sidebar.wakeNow")}
                        onClick={(e) => {
                          e.stopPropagation();
                          void onUnsnoozeSession(session);
                        }}
                        className="px-1.5 py-0.5 rounded border border-border/70 bg-background/70 hover:bg-accent text-[10px] font-medium text-foreground shrink-0 cursor-pointer"
                      >
                        {t("sidebar.wake")}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </OverlayScrollArea>

      {activeSessions.length > 0 && (
        <button
          type="button"
          onClick={() => {
            const target =
              activeSessions.find(
                (s) => sessionActivity[s.id]?.hasPendingPermission,
              ) ?? activeSessions[0];
            if (target) onOpenSession(target, "focus");
          }}
          className="mx-2 mb-2 px-2.5 py-1.5 rounded-lg border border-border/80 bg-muted/60 hover:bg-accent text-xs flex items-center justify-between transition-colors"
        >
          <span className="flex items-center gap-2 font-medium text-foreground">
            <span className="h-2 w-2 rounded-full bg-primary animate-pulse" />
            {t("sidebar.working")}
          </span>
          <span className="text-[11px] text-muted-foreground tabular-nums">
            {activeSessions.length} ›
          </span>
        </button>
      )}

      <div className="p-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] md:pb-2.5 border-t border-border bg-card/40 helix-glass-sidebar-footer">
        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="sm"
            aria-label={t("sidebar.serverTooltip", { label: activeBackendLabel })}
            title={t("sidebar.serverTooltip", { label: activeBackendLabel })}
            className="h-9 md:h-7 flex-1 min-w-0 justify-start gap-1.5 px-2 text-xs hover:bg-accent/60"
            onClick={onOpenBackends}
          >
            <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="font-medium text-foreground truncate">
              {activeBackendLabel}
            </span>
          </Button>
          {onOpenUsageReport && (
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 md:h-7 md:w-7 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={t("sidebar.usageReport")}
              title={t("sidebar.usageAndStatistics")}
              onClick={onOpenUsageReport}
            >
              <BarChart3 className="h-4 w-4" />
            </Button>
          )}
          <div ref={moreMenuRef} className="relative shrink-0">
            <Button
              ref={moreTriggerRef}
              variant="ghost"
              size="icon"
              className={cn(
                "h-9 w-9 md:h-7 md:w-7 shrink-0",
                moreMenuOpen
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              aria-label={t("common:actions.more")}
              title={t("common:actions.more")}
              aria-haspopup="menu"
              aria-expanded={moreMenuOpen}
              onClick={() => setMoreMenuOpen((open) => !open)}
            >
              <MoreHorizontal className="h-4 w-4" />
            </Button>
            {moreMenuOpen && (
              <div
                role="menu"
                aria-label={t("sidebar.moreActions")}
                className="absolute bottom-full right-0 mb-1.5 z-50 w-48 rounded-lg border border-border bg-popover p-1 shadow-xl text-popover-foreground text-xs"
              >
                {onOpenMemory && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenMemory();
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                  >
                    <Brain className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span>{t("sidebar.memoryExplorer")}</span>
                  </button>
                )}
                {onOpenMcpServers && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenMcpServers();
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                  >
                    <Plug className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span>{t("sidebar.mcpServers")}</span>
                  </button>
                )}
                {onOpenImportSessions && (
                  <button
                    type="button"
                    role="menuitem"
                    title={t("sidebar.importSessionsTitle")}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenImportSessions();
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <span>{t("sidebar.importSessions")}</span>
                  </button>
                )}
                {(onOpenMemory || onOpenMcpServers || onOpenImportSessions) && (
                  <div className="my-1 border-t border-border" />
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onToggleDarkMode();
                  }}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                >
                  {darkMode ? (
                    <Sun className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <Moon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span>
                    {darkMode ? t("sidebar.lightMode") : t("sidebar.darkMode")}
                  </span>
                </button>
              </div>
            )}
          </div>
          {onOpenSettings && (
            <Button
              variant="ghost"
              size="icon"
              className="h-9 w-9 md:h-7 md:w-7 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={t("sidebar.settings")}
              title={t("sidebar.settingsShortcut")}
              onClick={onOpenSettings}
            >
              <Settings className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>
      {showRemoteDirPicker && (
        <RemotePathPickerModal
          mode="directory"
          initialPath={workingDir}
          title="Select Project Working Directory"
          onSelect={(picked) => {
            setWorkingDir(picked);
            setShowRemoteDirPicker(false);
          }}
          onClose={() => setShowRemoteDirPicker(false)}
        />
      )}
      {contextMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={contextMenuRef}
            role="menu"
            aria-label={`Chat actions for ${contextMenu.session.title}`}
            style={{ left: contextMenu.x, top: contextMenu.y }}
            className="fixed z-[80] w-56 rounded-lg border border-border bg-popover p-1 shadow-xl text-popover-foreground text-xs"
            onContextMenu={(e) => e.preventDefault()}
          >
            {onMoveSessionToProject && (
              <>
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                  <FolderInput className="h-3 w-3 shrink-0" />
                  <span>{t("sidebar.contextMenu.moveToProject")}</span>
                </div>
                <div className="max-h-48 overflow-y-auto space-y-0.5">
                  <button
                    type="button"
                    role="menuitem"
                    disabled={contextMenu.session.project_id === null}
                    onClick={() => {
                      const targetSession = contextMenu.session;
                      setContextMenu(null);
                      setQuickChatsExpanded(true);
                      void onMoveSessionToProject(targetSession, null);
                    }}
                    className={cn(
                      "w-full flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                      contextMenu.session.project_id === null
                        ? "text-muted-foreground/60 cursor-default"
                        : "hover:bg-accent hover:text-accent-foreground cursor-pointer",
                    )}
                  >
                    <span className="inline-flex items-center gap-2 min-w-0">
                      <MessageSquare className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                      <span className="truncate">{t("views.quickChats")}</span>
                    </span>
                    {contextMenu.session.project_id === null && (
                      <Check className="h-3 w-3 text-primary shrink-0" />
                    )}
                  </button>
                  {projects.map((proj) => {
                    const isCurrent = contextMenu.session.project_id === proj.id;
                    const badge = projectMonogram(proj.name);
                    return (
                      <button
                        key={proj.id}
                        type="button"
                        role="menuitem"
                        disabled={isCurrent}
                        onClick={() => {
                          const targetSession = contextMenu.session;
                          setContextMenu(null);
                          setExpandedProjects((prev) => ({
                            ...prev,
                            [proj.id]: true,
                          }));
                          void onMoveSessionToProject(targetSession, proj.id);
                        }}
                        className={cn(
                          "w-full flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                          isCurrent
                            ? "text-muted-foreground/60 cursor-default"
                            : "hover:bg-accent hover:text-accent-foreground cursor-pointer",
                        )}
                      >
                        <span className="inline-flex items-center gap-2 min-w-0">
                          <span
                            className={cn(
                              "h-3.5 w-3.5 rounded border inline-flex items-center justify-center text-[8px] font-bold shrink-0",
                              badge.colorClass,
                            )}
                          >
                            {badge.initials}
                          </span>
                          <span className="truncate">{proj.name}</span>
                        </span>
                        {isCurrent && (
                          <Check className="h-3 w-3 text-primary shrink-0" />
                        )}
                      </button>
                    );
                  })}
                </div>
                <div className="my-1 border-t border-border/70" />
              </>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const sid = contextMenu.session.id;
                setContextMenu(null);
                togglePin(sid);
              }}
              className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
            >
              <Pin className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span>
                {pinnedSet.has(contextMenu.session.id)
                  ? t("sidebar.contextMenu.unpinChat")
                  : t("sidebar.contextMenu.pinChat")}
              </span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetSession = contextMenu.session;
                setContextMenu(null);
                setRenamingSessionId(targetSession.id);
                setDraftSessionTitle(targetSession.title);
              }}
              className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
            >
              <Pencil className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span>{t("sidebar.contextMenu.renameChat")}</span>
            </button>
            {onToggleSessionTag && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const targetSession = contextMenu.session;
                  const { x, y } = contextMenu;
                  setContextMenu(null);
                  openTagPopoverAt(targetSession, x, y);
                }}
                className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
              >
                <TagIcon className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <span>{t("sidebar.contextMenu.manageTags")}</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetSession = contextMenu.session;
                setContextMenu(null);
                onOpenSession(targetSession, "tile");
              }}
              className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
            >
              <Columns2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span>{t("sidebar.contextMenu.openInTile")}</span>
            </button>
            {(onSnoozeSession || onUnsnoozeSession) && (
              <>
                <div className="my-1 border-t border-border/70" />
                {isSessionSnoozed(contextMenu.session) ? (
                  onUnsnoozeSession && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        const targetSession = contextMenu.session;
                        setContextMenu(null);
                        void onUnsnoozeSession(targetSession);
                      }}
                      className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                    >
                      <Clock className="h-3.5 w-3.5 text-primary shrink-0" />
                      <span>{t("sidebar.contextMenu.unsnoozeNow")}</span>
                    </button>
                  )
                ) : (
                  onSnoozeSession && (
                    <div className="px-2 py-1 space-y-1">
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        <span>{t("sidebar.contextMenu.snooze")}</span>
                      </div>
                      <div className="grid grid-cols-2 gap-1">
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const targetSession = contextMenu.session;
                            setContextMenu(null);
                            void onSnoozeSession(
                              targetSession,
                              computeSnoozePresetIso("15m"),
                            );
                          }}
                          className="rounded px-2 py-1 text-left bg-muted/50 hover:bg-accent text-[11px] cursor-pointer"
                        >
                          15m
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const targetSession = contextMenu.session;
                            setContextMenu(null);
                            void onSnoozeSession(
                              targetSession,
                              computeSnoozePresetIso("1h"),
                            );
                          }}
                          className="rounded px-2 py-1 text-left bg-muted/50 hover:bg-accent text-[11px] cursor-pointer"
                        >
                          1h
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const targetSession = contextMenu.session;
                            setContextMenu(null);
                            void onSnoozeSession(
                              targetSession,
                              computeSnoozePresetIso("tomorrow"),
                            );
                          }}
                          className="rounded px-2 py-1 text-left bg-muted/50 hover:bg-accent text-[11px] cursor-pointer"
                        >
                          {t("sidebar.contextMenu.snoozeTomorrow")}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            const targetSession = contextMenu.session;
                            setContextMenu(null);
                            openCustomSnoozeModal(targetSession);
                          }}
                          className="rounded px-2 py-1 text-left bg-muted/50 hover:bg-accent text-[11px] cursor-pointer"
                        >
                          {t("sidebar.contextMenu.snoozeCustom")}
                        </button>
                      </div>
                    </div>
                  )
                )}
              </>
            )}
            <div className="my-1 border-t border-border/70" />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetSession = contextMenu.session;
                setContextMenu(null);
                onDeleteSession(targetSession);
              }}
              className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-destructive hover:bg-destructive/15 transition-colors cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5 shrink-0" />
              <span>{t("sidebar.contextMenu.deleteChat")}</span>
            </button>
          </div>,
          document.body,
        )}

      {tagPopover &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={tagPopoverRef}
            role="dialog"
            aria-label={`Tags for ${tagPopover.session.title}`}
            className="fixed z-[65] w-60 rounded-lg border border-border bg-popover p-2 shadow-xl text-popover-foreground text-xs space-y-2"
            style={{ left: tagPopover.x, top: tagPopover.y }}
          >
            <div className="flex items-center justify-between gap-2 pb-1 border-b border-border/70">
              <span className="font-semibold text-[11px] truncate">
                {t("sidebar.tagsPopover.header", {
                  title: tagPopover.session.title,
                })}
              </span>
              <button
                type="button"
                aria-label={t("sidebar.tagsPopover.closeAria")}
                onClick={() => setTagPopover(null)}
                className="p-0.5 rounded text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {tags.length === 0 ? (
              <p className="text-[11px] text-muted-foreground py-1">
                {t("sidebar.tagsPopover.empty")}
              </p>
            ) : (
              <div className="max-h-40 overflow-y-auto space-y-0.5">
                {tags.map((tag) => {
                  const assigned = (
                    sessionTagIds[tagPopover.session.id] ?? []
                  ).includes(tag.id);
                  return (
                    <button
                      key={tag.id}
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={assigned}
                      onClick={() =>
                        void onToggleSessionTag?.(tagPopover.session.id, tag.id)
                      }
                      className="w-full flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent transition-colors cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2 min-w-0">
                        <span
                          className="h-2.5 w-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: tag.color }}
                        />
                        <span className="truncate">{tag.name}</span>
                      </span>
                      <Check
                        className={cn(
                          "h-3.5 w-3.5 shrink-0 text-primary",
                          assigned ? "opacity-100" : "opacity-0",
                        )}
                      />
                    </button>
                  );
                })}
              </div>
            )}

            {onCreateTag && (
              <form
                onSubmit={handleQuickCreateAndAssignTag}
                className="pt-1.5 border-t border-border/70 space-y-1.5"
              >
                <div className="flex items-center gap-1">
                  <Input
                    value={inlineTagName}
                    onChange={(e) => setInlineTagName(e.target.value)}
                    placeholder={t("sidebar.tagsPopover.newTagPlaceholder")}
                    aria-label={t("sidebar.tagsPopover.newTagAria")}
                    maxLength={40}
                    className="h-7 text-xs px-2"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    disabled={inlineTagSaving || !inlineTagName.trim()}
                    className="h-7 px-2 text-xs shrink-0"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {TAG_COLOR_SWATCHES.slice(0, 7).map((swatch) => (
                    <button
                      key={swatch}
                      type="button"
                      aria-label={`Tag color ${swatch}`}
                      onClick={() => setInlineTagColor(swatch)}
                      className={cn(
                        "h-4 w-4 rounded-full cursor-pointer border",
                        inlineTagColor === swatch
                          ? "ring-2 ring-offset-1 ring-offset-popover ring-primary border-white/70"
                          : "border-black/20",
                      )}
                      style={{ backgroundColor: swatch }}
                    />
                  ))}
                </div>
                {inlineTagError && (
                  <p className="text-[11px] text-destructive">
                    {inlineTagError}
                  </p>
                )}
              </form>
            )}

            {(onCreateTag || onUpdateTag || onDeleteTag) && (
              <button
                type="button"
                onClick={() => {
                  setTagPopover(null);
                  setShowTagManager(true);
                }}
                className="w-full pt-1.5 border-t border-border/70 text-[11px] text-muted-foreground hover:text-foreground text-left cursor-pointer"
              >
                {t("sidebar.tagsPopover.manageAll")}
              </button>
            )}
          </div>,
          document.body,
        )}

      {showTagManager && onCreateTag && onUpdateTag && onDeleteTag && (
        <TagManagerModal
          tags={tags}
          onCreateTag={onCreateTag}
          onUpdateTag={onUpdateTag}
          onDeleteTag={onDeleteTag}
          onClose={() => setShowTagManager(false)}
        />
      )}

      {workspaceNavContextMenu &&
        onHideWorkspaceNavItem &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={workspaceNavContextMenuRef}
            role="menu"
            aria-label={`Sidebar actions for ${workspaceNavContextMenu.label}`}
            style={{
              left: workspaceNavContextMenu.x,
              top: workspaceNavContextMenu.y,
            }}
            className="fixed z-[80] w-48 rounded-lg border border-border bg-popover p-1 shadow-xl text-popover-foreground text-xs"
            onContextMenu={(e) => e.preventDefault()}
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetItem = workspaceNavContextMenu.item;
                setWorkspaceNavContextMenu(null);
                onHideWorkspaceNavItem(targetItem);
              }}
              className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
            >
              <EyeOff className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span>{t("sidebar.contextMenu.hideFromSidebar")}</span>
            </button>
          </div>,
          document.body,
        )}

      {projectContextMenu &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={projectContextMenuRef}
            role="menu"
            aria-label={`Project actions for ${projectContextMenu.project.name}`}
            style={{ left: projectContextMenu.x, top: projectContextMenu.y }}
            className="fixed z-[80] w-52 rounded-lg border border-border bg-popover p-1 shadow-xl text-popover-foreground text-xs"
            onContextMenu={(e) => e.preventDefault()}
          >
            {onTogglePinProject && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const target = projectContextMenu.project;
                  setProjectContextMenu(null);
                  void onTogglePinProject(target);
                }}
                className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
              >
                {projectContextMenu.project.pinned ? (
                  <>
                    <PinOff className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span>{t("sidebar.contextMenu.unpinProject")}</span>
                  </>
                ) : (
                  <>
                    <Pin className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span>{t("sidebar.contextMenu.pinProject")}</span>
                  </>
                )}
              </button>
            )}
            {onSetProjectLifecycle && (
              <>
                {(projectContextMenu.project.lifecycle_status ?? "active") !==
                  "archived" && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const target = projectContextMenu.project;
                      const isPaused = target.lifecycle_status === "paused";
                      setProjectContextMenu(null);
                      void onSetProjectLifecycle(
                        target,
                        isPaused ? "active" : "paused",
                      );
                    }}
                    className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                  >
                    {projectContextMenu.project.lifecycle_status === "paused" ? (
                      <>
                        <PlayCircle className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                        <span>{t("sidebar.contextMenu.resumeProject")}</span>
                      </>
                    ) : (
                      <>
                        <PauseCircle className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                        <span>{t("sidebar.contextMenu.pauseProject")}</span>
                      </>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = projectContextMenu.project;
                    const isArchived = target.lifecycle_status === "archived";
                    setProjectContextMenu(null);
                    void onSetProjectLifecycle(
                      target,
                      isArchived ? "active" : "archived",
                    );
                  }}
                  className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                >
                  {projectContextMenu.project.lifecycle_status === "archived" ? (
                    <>
                      <ArchiveRestore className="h-3.5 w-3.5 text-primary shrink-0" />
                      <span>{t("sidebar.contextMenu.restoreProject")}</span>
                    </>
                  ) : (
                    <>
                      <Archive className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                      <span>{t("sidebar.contextMenu.archiveProject")}</span>
                    </>
                  )}
                </button>
              </>
            )}
            {onSetProjectGroup && (
              <>
                <div className="my-1 border-t border-border/70" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = projectContextMenu.project;
                    setProjectContextMenu(null);
                    setGroupModalProject(target);
                    setGroupModalInput(target.group_name ?? "");
                  }}
                  className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                >
                  <FolderInput className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span>{t("sidebar.contextMenu.moveToGroup")}</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}

      {snoozePopover &&
        onSnoozeSession &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={snoozePopoverRef}
            role="dialog"
            aria-label={`Snooze ${snoozePopover.session.title}`}
            style={{ left: snoozePopover.x, top: snoozePopover.y }}
            className="fixed z-[65] w-48 rounded-lg border border-border bg-popover p-1.5 shadow-xl text-popover-foreground text-xs space-y-1"
          >
            <div className="px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t("sidebar.snoozeModal.title")}
            </div>
            {(
              [
                { id: "15m", label: t("sidebar.snoozeModal.minutes15") },
                { id: "1h", label: t("sidebar.snoozeModal.hour1") },
                { id: "tomorrow", label: t("sidebar.snoozeModal.tomorrow9am") },
              ] as const
            ).map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  const target = snoozePopover.session;
                  setSnoozePopover(null);
                  void onSnoozeSession(target, computeSnoozePresetIso(preset.id));
                }}
                className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
              >
                <Clock className="h-3 w-3 text-muted-foreground shrink-0" />
                <span>{preset.label}</span>
              </button>
            ))}
            <div className="my-0.5 border-t border-border/70" />
            <button
              type="button"
              onClick={() => {
                const target = snoozePopover.session;
                setSnoozePopover(null);
                openCustomSnoozeModal(target);
              }}
              className="w-full flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
            >
              <Clock className="h-3 w-3 text-primary shrink-0" />
              <span>{t("sidebar.snoozeModal.customTime")}</span>
            </button>
          </div>,
          document.body,
        )}

      {customSnoozeSession &&
        onSnoozeSession &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
            onClick={() => setCustomSnoozeSession(null)}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`Custom snooze for ${customSnoozeSession.title}`}
              className="w-full max-w-sm rounded-xl border border-border bg-card p-4 shadow-xl space-y-3"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-foreground">
                  {t("sidebar.snoozeModal.dialogTitle", {
                    title: customSnoozeSession.title,
                  })}
                </h3>
                <button
                  type="button"
                  aria-label={t("sidebar.snoozeModal.closeAria")}
                  onClick={() => setCustomSnoozeSession(null)}
                  className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const parsed = Date.parse(customSnoozeValue);
                  if (!Number.isFinite(parsed)) return;
                  void onSnoozeSession(
                    customSnoozeSession,
                    new Date(parsed).toISOString(),
                  );
                  setCustomSnoozeSession(null);
                }}
                className="space-y-3"
              >
                <div className="space-y-1">
                  <label
                    htmlFor="custom-snooze-input"
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {t("sidebar.snoozeModal.wakeUpAt")}
                  </label>
                  <Input
                    id="custom-snooze-input"
                    type="datetime-local"
                    aria-label={t("sidebar.snoozeModal.snoozeUntil")}
                    value={customSnoozeValue}
                    onChange={(e) => setCustomSnoozeValue(e.target.value)}
                    required
                  />
                </div>
                <div className="flex items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => setCustomSnoozeSession(null)}
                  >
                    {t("common:actions.cancel")}
                  </Button>
                  <Button type="submit" size="sm">
                    {t("sidebar.contextMenu.snooze")}
                  </Button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}

      {groupModalProject &&
        onSetProjectGroup &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
            onClick={() => setGroupModalProject(null)}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={`Move ${groupModalProject.name} to group`}
              className="w-full max-w-sm rounded-xl border border-border bg-card p-4 shadow-xl space-y-3"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-foreground">
                  {t("sidebar.groupModal.title", { name: groupModalProject.name })}
                </h3>
                <button
                  type="button"
                  aria-label={t("sidebar.groupModal.closeAria")}
                  onClick={() => setGroupModalProject(null)}
                  className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              {existingProjectGroups.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {existingProjectGroups.map((g) => (
                    <button
                      key={g}
                      type="button"
                      onClick={() => {
                        void onSetProjectGroup(groupModalProject, g);
                        setGroupModalProject(null);
                      }}
                      className={cn(
                        "inline-flex items-center gap-1 px-2 py-1 rounded-md border text-xs transition-colors cursor-pointer",
                        groupModalProject.group_name === g
                          ? "border-primary bg-primary/15 text-primary font-medium"
                          : "border-border bg-muted/40 hover:bg-accent text-foreground",
                      )}
                    >
                      <Folder className="h-3 w-3 shrink-0" />
                      <span>{g}</span>
                    </button>
                  ))}
                </div>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = groupModalInput.trim();
                  void onSetProjectGroup(
                    groupModalProject,
                    trimmed.length > 0 ? trimmed : null,
                  );
                  setGroupModalProject(null);
                }}
                className="space-y-2.5"
              >
                <Input
                  value={groupModalInput}
                  onChange={(e) => setGroupModalInput(e.target.value)}
                  placeholder={t("sidebar.groupModal.placeholder")}
                  aria-label={t("sidebar.groupModal.ariaLabel")}
                  autoFocus
                />
                <div className="flex items-center justify-between gap-2">
                  {groupModalProject.group_name ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void onSetProjectGroup(groupModalProject, null);
                        setGroupModalProject(null);
                      }}
                    >
                      {t("sidebar.groupModal.removeFromGroup")}
                    </Button>
                  ) : (
                    <span />
                  )}
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => setGroupModalProject(null)}
                    >
                      {t("common:actions.cancel")}
                    </Button>
                    <Button type="submit" size="sm">
                      {t("common:actions.save")}
                    </Button>
                  </div>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}
      {captainScopePopover &&
        onCreateCaptainSession &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={captainScopePopoverRef}
            role="menu"
            aria-label="New Captain scope"
            style={{
              left: `${captainScopePopover.x}px`,
              top: `${captainScopePopover.y}px`,
            }}
            className="fixed z-[65] w-60 max-w-[calc(100vw-1rem)] rounded-xl border border-border bg-popover text-popover-foreground shadow-xl py-1.5 text-xs"
          >
            <CaptainScopePicker
              projects={projects}
              isCreatingSession={isCreatingSession}
              testIdPrefix="sidebar-new-captain"
              onSelectScope={(projectId) => {
                setCaptainScopePopover(null);
                onCreateCaptainSession(projectId);
              }}
            />
          </div>,
          document.body,
        )}
    </aside>
  );
}
