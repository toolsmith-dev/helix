import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Compass,
  Filter,
  FilterX,
  List,
  ListTodo,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Rows2,
  Search,
  Settings,
  X,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  CrossProjectIssueError,
  CrossProjectIssueItem,
  CrossProjectIssuePage,
  CrossProjectLinkedIssueProject,
  CrossProjectUnlinkedProject,
  IssueFilterDensity,
  IssueFilterGroupMode,
  IssueFilterPreset,
  IssueFilterQueue,
  IssueFilterSortMode,
  IssueFilterState,
  IssueFilterStateValue,
  IssueLinkedPullRequest,
  IssueSummary,
  Project,
  SourceControlProviderKind,
} from "../../types";
import {
  createIssueFilterPreset,
  deleteIssueFilterPreset,
  getIssueViewState,
  listAllIssues,
  listIssueFilterPresets,
  saveIssueViewState,
  startSessionFromIssue,
  updateIssueFilterPreset,
} from "../../api";
import { isLocalBackend } from "../../backend";
import { setSessionDraft } from "../../utils/sessionDrafts";
import {
  buildIssuePlanPrefill,
  type CaptainPlanPrefill,
} from "../../utils/plannerHandoff";
import { formatRelativeTime } from "../ProjectSidebar";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { cn } from "../../lib/utils";
import {
  hasOpenModalDialog,
  isComposingEvent,
  isEditableElement,
} from "../../utils/keyboard";
import IssueDetailView from "./IssueDetailView";
import IssueFilterPresetsMenu from "./IssueFilterPresetsMenu";
import QueueIssueTaskModal, {
  type QueueIssueTaskTarget,
} from "./QueueIssueTaskModal";
import { providerDisplayLabel } from "./PullRequestDetailView";
import RateLimitIndicator from "./RateLimitIndicator";
import { notifySessionSourceControlLinksChanged } from "./SessionSourceControlChips";
import {
  DEFAULT_ISSUE_FILTER_STATE,
  INBOX_ISSUE_VIEW_SCOPE,
  clearIssueFilters,
  hasActiveIssueFilters,
  sanitizeIssueFilterState,
} from "./issueFilterPresets";
import {
  CreateIssueModal,
  ISSUE_SMART_QUEUES,
  ISSUE_TRIAGE_BUCKET_META,
  ISSUE_TRIAGE_BUCKET_ORDER,
  IssueLabelPill,
  IssueStateIcon,
  classifyIssueTriage,
  compareIssueSummaries,
  formatIssueDraftPrompt,
  issueStateBadgeClass,
  matchesIssueFacets,
  matchesIssueQueue,
  type IssueSmartQueueId,
} from "./issueUi";

export interface OpenIssueTabTarget {
  projectId: string;
  projectName: string;
  issueScope?: string;
  issue: IssueSummary;
}

export interface InitialIssueProjectFilter {
  projectId: string;
  nonce: number;
}

export interface AllIssuesViewProps {
  projects: Project[];
  initialProjectFilter?: InitialIssueProjectFilter | null;
  onOpenIssueTab?: (target: OpenIssueTabTarget) => void;
  onOpenPullRequest?: (
    projectId: string,
    projectName: string,
    pr: IssueLinkedPullRequest,
    provider: SourceControlProviderKind,
  ) => void;
  onOpenProject?: (projectId: string) => void;
  onOpenSettings?: () => void;
  onSessionCreated?: (sessionId: string) => void;
  onSendToCaptain?: (projectId: string, prompt: string) => void | Promise<void>;
  onSendToPlanner?: (prefill: CaptainPlanPrefill) => void | Promise<void>;
  onTaskQueued?: (projectId: string, taskId: string) => void;
}

function issueItemKey(item: CrossProjectIssueItem): string {
  return `${item.projectId}:${item.issue.key}`;
}

export default function AllIssuesView({
  projects,
  initialProjectFilter = null,
  onOpenIssueTab,
  onOpenPullRequest,
  onOpenProject,
  onOpenSettings,
  onSessionCreated,
  onSendToCaptain,
  onSendToPlanner,
  onTaskQueued,
}: AllIssuesViewProps) {
  const { t } = useTranslation("git");
  const [items, setItems] = useState<CrossProjectIssueItem[]>([]);
  const [errors, setErrors] = useState<CrossProjectIssueError[]>([]);
  const [linkedProjects, setLinkedProjects] = useState<
    CrossProjectLinkedIssueProject[]
  >([]);
  const [unlinkedProjects, setUnlinkedProjects] = useState<
    CrossProjectUnlinkedProject[]
  >([]);
  const [configuredCount, setConfiguredCount] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [rateLimitTick, setRateLimitTick] = useState(0);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Filter & layout state
  const [queue, setQueue] = useState<IssueFilterQueue>(
    DEFAULT_ISSUE_FILTER_STATE.queue,
  );
  const [stateFilter, setStateFilter] = useState<IssueFilterStateValue>(
    DEFAULT_ISSUE_FILTER_STATE.stateFilter,
  );
  const [projectFilter, setProjectFilter] = useState<string>(
    DEFAULT_ISSUE_FILTER_STATE.projectFilter,
  );
  const [providerFilter, setProviderFilter] = useState<
    "all" | SourceControlProviderKind
  >(DEFAULT_ISSUE_FILTER_STATE.providerFilter);
  const [assigneeFilter, setAssigneeFilter] = useState<string>(
    DEFAULT_ISSUE_FILTER_STATE.assigneeFilter,
  );
  const [authorFilter, setAuthorFilter] = useState<string>(
    DEFAULT_ISSUE_FILTER_STATE.authorFilter,
  );
  const [labelFilter, setLabelFilter] = useState<string>(
    DEFAULT_ISSUE_FILTER_STATE.labelFilter,
  );
  const [typeFilter, setTypeFilter] = useState<string>(
    DEFAULT_ISSUE_FILTER_STATE.typeFilter,
  );
  const [search, setSearch] = useState<string>(
    DEFAULT_ISSUE_FILTER_STATE.search,
  );
  const [sortMode, setSortMode] = useState<IssueFilterSortMode>(
    DEFAULT_ISSUE_FILTER_STATE.sortMode,
  );
  const [mobileToolbarOpen, setMobileToolbarOpen] = useState(false);
  const [groupMode, setGroupMode] = useState<IssueFilterGroupMode>(
    DEFAULT_ISSUE_FILTER_STATE.groupMode,
  );
  const [density, setDensity] = useState<IssueFilterDensity>(
    DEFAULT_ISSUE_FILTER_STATE.density,
  );
  const [showMoreFilters, setShowMoreFilters] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<
    Record<string, boolean>
  >({});

  // Persisted view state & presets
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [presets, setPresets] = useState<IssueFilterPreset[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const initialProjectFilterRef = useRef(initialProjectFilter);
  initialProjectFilterRef.current = initialProjectFilter;
  const appliedInitialNonceRef = useRef<number | null>(null);

  const lastSavedSnapshotRef = useRef<string | null>(null);
  const pendingSaveRef = useRef<{
    scopeKey: string;
    filters: IssueFilterState;
    activePresetId: string | null;
  } | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Selection, preview & modals
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [queueTaskTarget, setQueueTaskTarget] =
    useState<QueueIssueTaskTarget | null>(null);
  const [busyRowKey, setBusyRowKey] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const currentFilterState = useMemo<IssueFilterState>(
    () => ({
      queue,
      stateFilter,
      projectFilter,
      providerFilter,
      assigneeFilter,
      authorFilter,
      labelFilter,
      typeFilter,
      search,
      sortMode,
      groupMode,
      density,
    }),
    [
      queue,
      stateFilter,
      projectFilter,
      providerFilter,
      assigneeFilter,
      authorFilter,
      labelFilter,
      typeFilter,
      search,
      sortMode,
      groupMode,
      density,
    ],
  );

  const applyFilterState = useCallback((next: IssueFilterState) => {
    setQueue(next.queue);
    setStateFilter(next.stateFilter);
    setProjectFilter(next.projectFilter);
    setProviderFilter(next.providerFilter);
    setAssigneeFilter(next.assigneeFilter);
    setAuthorFilter(next.authorFilter);
    setLabelFilter(next.labelFilter);
    setTypeFilter(next.typeFilter);
    setSearch(next.search);
    setSortMode(next.sortMode);
    setGroupMode(next.groupMode);
    setDensity(next.density);
  }, []);

  const flushPendingSave = useCallback(() => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    lastSavedSnapshotRef.current = JSON.stringify(pending);
    void Promise.resolve(
      saveIssueViewState(
        pending.scopeKey,
        pending.filters,
        pending.activePresetId,
      ),
    ).catch(() => {});
  }, []);

  // Hydrate remembered view state & presets before initial issue fetch
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [viewState, loadedPresets] = await Promise.all([
        getIssueViewState(INBOX_ISSUE_VIEW_SCOPE).catch(() => null),
        listIssueFilterPresets().catch(() => [] as IssueFilterPreset[]),
      ]);
      if (cancelled) return;

      const validProjectIds = projectsRef.current.map((p) => p.id);
      let hydratedFilters = viewState
        ? sanitizeIssueFilterState(viewState.filters, validProjectIds)
        : { ...DEFAULT_ISSUE_FILTER_STATE };
      let hydratedActivePresetId =
        viewState?.activePresetId &&
        loadedPresets.some((p) => p.id === viewState.activePresetId)
          ? viewState.activePresetId
          : null;

      // Honor Mission Control's "Pick from Issues" override if provided
      const initialOverride = initialProjectFilterRef.current;
      if (initialOverride) {
        appliedInitialNonceRef.current = initialOverride.nonce;
        hydratedFilters = {
          ...hydratedFilters,
          projectFilter: initialOverride.projectId,
          queue: "all_open",
          stateFilter: "open",
        };
        hydratedActivePresetId = null;
      }

      setPresets(loadedPresets);
      applyFilterState(hydratedFilters);
      setActivePresetId(hydratedActivePresetId);
      lastSavedSnapshotRef.current = JSON.stringify({
        scopeKey: INBOX_ISSUE_VIEW_SCOPE,
        filters: hydratedFilters,
        activePresetId: hydratedActivePresetId,
      });
      setPreferencesLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [applyFilterState]);

  // Apply subsequent Mission Control "Pick from Issues" navigations while mounted
  useEffect(() => {
    if (!preferencesLoaded || !initialProjectFilter) return;
    if (appliedInitialNonceRef.current === initialProjectFilter.nonce) return;
    appliedInitialNonceRef.current = initialProjectFilter.nonce;
    setProjectFilter(initialProjectFilter.projectId);
    setQueue("all_open");
    setStateFilter("open");
    setActivePresetId(null);
  }, [preferencesLoaded, initialProjectFilter]);

  // Fall back projectFilter to "all" if the selected project is removed
  useEffect(() => {
    if (!preferencesLoaded || projectFilter === "all") return;
    if (!projects.some((p) => p.id === projectFilter)) {
      setProjectFilter("all");
    }
  }, [preferencesLoaded, projects, projectFilter]);

  // Debounced auto-save (~300ms) for remembered filters & layout
  useEffect(() => {
    if (!preferencesLoaded) return;
    const payload = {
      scopeKey: INBOX_ISSUE_VIEW_SCOPE,
      filters: currentFilterState,
      activePresetId,
    };
    const serialized = JSON.stringify(payload);
    if (serialized === lastSavedSnapshotRef.current) {
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      pendingSaveRef.current = null;
      return;
    }

    pendingSaveRef.current = payload;
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = setTimeout(() => {
      flushPendingSave();
    }, 300);
  }, [preferencesLoaded, currentFilterState, activePresetId, flushPendingSave]);

  useEffect(() => {
    return () => {
      flushPendingSave();
    };
  }, [flushPendingSave]);

  const backendStateParam = useMemo<"open" | "closed" | "all">(() => {
    if (queue === "closed" || stateFilter === "closed") return "closed";
    if (queue === "all" || stateFilter === "all") return "all";
    return "open";
  }, [queue, stateFilter]);

  const loadAll = useCallback(
    async (forceRefresh = false, targetPage = 1, append = false) => {
      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setFatalError(null);
      try {
        const filter = {
          state: backendStateParam,
          involvement: "all" as const,
          provider: providerFilter === "all" ? undefined : providerFilter,
          projectIds: projectFilter === "all" ? undefined : [projectFilter],
          limitPerProject: 40,
          page: targetPage,
        };
        const res = forceRefresh
          ? await listAllIssues(filter, true)
          : await listAllIssues(filter);
        const page =
          res && typeof res === "object" && !Array.isArray(res)
            ? (res as Partial<CrossProjectIssuePage>)
            : {};
        const nextItems = Array.isArray(page.items) ? page.items : [];
        const nextErrors = Array.isArray(page.errors) ? page.errors : [];
        const nextLinkedProjects = Array.isArray(page.linkedProjects)
          ? page.linkedProjects
          : [];
        const nextUnlinkedProjects = Array.isArray(page.unlinkedProjects)
          ? page.unlinkedProjects
          : [];
        setItems((prev) => {
          if (!append) return nextItems;
          const seen = new Set(prev.map(issueItemKey));
          const merged = [...prev];
          for (const item of nextItems) {
            const k = issueItemKey(item);
            if (!seen.has(k)) {
              seen.add(k);
              merged.push(item);
            }
          }
          return merged;
        });
        setErrors(nextErrors);
        setConfiguredCount(
          typeof page.configuredProjectCount === "number" &&
            Number.isFinite(page.configuredProjectCount)
            ? page.configuredProjectCount
            : 0,
        );
        setLinkedProjects(nextLinkedProjects);
        setUnlinkedProjects(nextUnlinkedProjects);
        setPage(
          typeof page.page === "number" && Number.isFinite(page.page)
            ? page.page
            : targetPage,
        );
        setHasMore(Boolean(page.hasMore));
      } catch (err) {
        setFatalError(String(err));
      } finally {
        setLoading(false);
        setLoadingMore(false);
        setRateLimitTick((t) => t + 1);
      }
    },
    [backendStateParam, providerFilter, projectFilter],
  );

  useEffect(() => {
    if (!preferencesLoaded) return;
    void loadAll(false, 1, false);
  }, [preferencesLoaded, loadAll]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    for (const lp of linkedProjects) map.set(lp.projectId, lp.projectName);
    return map;
  }, [projects, linkedProjects]);

  // Dynamic facet choices from loaded items
  const projectChoices = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    for (const lp of linkedProjects) map.set(lp.projectId, lp.projectName);
    return [
      { value: "all", name: t("issues.filters.allProjects") },
      ...Array.from(map.entries())
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([value, name]) => ({ value, name })),
    ];
  }, [projects, linkedProjects, t]);

  const assigneeChoices = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      for (const a of item.issue.assignees) {
        if (a.login && !map.has(a.login)) {
          map.set(a.login, a.displayName ? `${a.displayName} (${a.login})` : a.login);
        }
      }
    }
    if (
      assigneeFilter !== "all" &&
      assigneeFilter !== "me" &&
      assigneeFilter !== "unassigned" &&
      !map.has(assigneeFilter)
    ) {
      map.set(assigneeFilter, assigneeFilter);
    }
    return [
      { value: "all", name: t("issues.filters.allAssignees") },
      { value: "me", name: t("issues.filters.assignedToMe") },
      { value: "unassigned", name: t("issues.filters.unassigned") },
      ...Array.from(map.entries())
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([value, name]) => ({ value, name })),
    ];
  }, [items, assigneeFilter, t]);

  const authorChoices = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      const a = item.issue.author;
      if (a?.login && !map.has(a.login)) {
        map.set(a.login, a.displayName ? `${a.displayName} (${a.login})` : a.login);
      }
    }
    if (authorFilter !== "all" && !map.has(authorFilter)) {
      map.set(authorFilter, authorFilter);
    }
    return [
      { value: "all", name: t("issues.filters.allAuthors") },
      ...Array.from(map.entries())
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([value, name]) => ({ value, name })),
    ];
  }, [items, authorFilter, t]);

  const labelChoices = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      for (const l of item.issue.labels) {
        if (l.name) set.add(l.name);
      }
    }
    if (labelFilter !== "all") set.add(labelFilter);
    return [
      { value: "all", name: t("issues.filters.allLabels") },
      ...Array.from(set)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ value: name, name })),
    ];
  }, [items, labelFilter, t]);

  const typeChoices = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.issue.workItemType) set.add(item.issue.workItemType);
    }
    if (typeFilter !== "all") set.add(typeFilter);
    return [
      { value: "all", name: t("issues.filters.allTypes") },
      ...Array.from(set)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ value: name, name })),
    ];
  }, [items, typeFilter, t]);

  // Queue counts (computed from loaded items)
  const queueCounts = useMemo(() => {
    const counts: Record<IssueSmartQueueId, number> = {
      assigned_to_me: 0,
      unassigned: 0,
      in_progress: 0,
      all_open: 0,
      closed: 0,
    };
    for (const item of items) {
      for (const q of ISSUE_SMART_QUEUES) {
        if (matchesIssueQueue(item.issue, q.id)) {
          counts[q.id] += 1;
        }
      }
    }
    return counts;
  }, [items]);

  // Filtered + sorted items
  const filteredItems = useMemo(() => {
    return items
      .filter((item) => {
        if (projectFilter !== "all" && item.projectId !== projectFilter) {
          return false;
        }
        if (
          providerFilter !== "all" &&
          item.issue.provider !== providerFilter
        ) {
          return false;
        }
        return matchesIssueFacets(
          item.issue,
          currentFilterState,
          `${item.projectName} ${item.issueScope}`,
        );
      })
      .sort((a, b) => compareIssueSummaries(a.issue, b.issue, sortMode));
  }, [items, projectFilter, providerFilter, currentFilterState, sortMode]);

  // Grouped items
  const groupedSections = useMemo(() => {
    if (groupMode === "flat") {
      return [
        {
          id: "all",
          label: t("issues.filters.flatGroupTitle", {
            count: filteredItems.length,
          }),
          toneClass: "text-muted-foreground",
          items: filteredItems,
        },
      ];
    }

    const buckets = new Map<
      string,
      { label: string; toneClass: string; items: CrossProjectIssueItem[] }
    >();

    if (groupMode === "triage") {
      for (const bucketId of ISSUE_TRIAGE_BUCKET_ORDER) {
        buckets.set(bucketId, {
          label: t(`issues.triageBuckets.${bucketId}`),
          toneClass: ISSUE_TRIAGE_BUCKET_META[bucketId].toneClass,
          items: [],
        });
      }
      for (const item of filteredItems) {
        const b = classifyIssueTriage(item.issue);
        buckets.get(b)?.items.push(item);
      }
      return ISSUE_TRIAGE_BUCKET_ORDER.map((id) => ({
        id,
        ...buckets.get(id)!,
      })).filter((s) => s.items.length > 0);
    }

    for (const item of filteredItems) {
      let key = "other";
      let label = t("issues.filters.otherGroup");
      if (groupMode === "project") {
        key = item.projectId;
        label = item.projectName;
      } else if (groupMode === "state") {
        key = item.issue.state.toLowerCase();
        label = item.issue.state;
      } else if (groupMode === "assignee") {
        const first = item.issue.assignees[0];
        key = first ? first.login : "__unassigned__";
        label = first
          ? first.displayName || first.login
          : t("issues.filters.unassigned");
      } else if (groupMode === "provider") {
        key = item.issue.provider;
        label = providerDisplayLabel(item.issue.provider);
      } else if (groupMode === "type") {
        key = item.issue.workItemType || "__issue__";
        label =
          item.issue.workItemType || t("issues.filters.fallbackIssueType");
      }
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { label, toneClass: "text-foreground", items: [] };
        buckets.set(key, bucket);
      }
      bucket.items.push(item);
    }

    return Array.from(buckets.entries())
      .sort((a, b) => a[1].label.localeCompare(b[1].label))
      .map(([id, data]) => ({ id, ...data }));
  }, [filteredItems, groupMode, t]);

  const orderedVisibleItems = useMemo(
    () =>
      groupedSections.flatMap((section) =>
        collapsedSections[section.id] ? [] : section.items,
      ),
    [groupedSections, collapsedSections],
  );

  const previewItem = useMemo(
    () => items.find((i) => issueItemKey(i) === previewKey) ?? null,
    [items, previewKey],
  );

  const handleSelectQueue = (nextQueue: IssueSmartQueueId) => {
    setQueue(nextQueue);
    if (nextQueue === "closed") {
      setStateFilter("closed");
    } else if (nextQueue === "in_progress") {
      setStateFilter("in_progress");
    } else {
      setStateFilter("open");
    }
  };

  const handleRowStartChat = async (item: CrossProjectIssueItem) => {
    if (onSendToCaptain) {
      await onSendToCaptain(item.projectId, formatIssueDraftPrompt(item.issue));
      return;
    }
    const key = issueItemKey(item);
    setBusyRowKey(key);
    try {
      const session = await startSessionFromIssue(
        item.projectId,
        item.issue.key,
        false,
      );
      setSessionDraft(session.id, formatIssueDraftPrompt(item.issue));
      notifySessionSourceControlLinksChanged(session.id);
      onSessionCreated?.(session.id);
    } catch (err) {
      setToastMessage(
        t("issues.toasts.failedToStartChat", { error: String(err) }),
      );
    } finally {
      setBusyRowKey(null);
    }
  };

  const handleRowQueueTask = (item: CrossProjectIssueItem) => {
    setQueueTaskTarget({
      projectId: item.projectId,
      projectName: item.projectName,
      issueKey: item.issue.key,
      displayKey: item.issue.displayKey,
      title: item.issue.title,
    });
  };

  const handleRowSendToPlanner = (item: CrossProjectIssueItem) => {
    if (!onSendToPlanner) return;
    void onSendToPlanner(
      buildIssuePlanPrefill({
        projectId: item.projectId,
        issue: item.issue,
        repository: item.issueScope || item.repoPath || undefined,
        projectName: item.projectName,
      }),
    );
  };

  // Keyboard shortcuts: j/k, Enter, o, /, r, Esc
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isComposingEvent(e)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (hasOpenModalDialog()) return;

      if (e.key === "Escape") {
        if (document.activeElement === searchInputRef.current) {
          searchInputRef.current?.blur();
          return;
        }
        if (previewKey) {
          setPreviewKey(null);
          return;
        }
        if (selectedKey) {
          setSelectedKey(null);
        }
        return;
      }

      if (isEditableElement(e.target)) return;

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (e.key === "r") {
        e.preventDefault();
        void loadAll(true, 1, false);
        return;
      }

      if (
        e.key === "j" ||
        e.key === "k" ||
        e.key === "ArrowDown" ||
        e.key === "ArrowUp"
      ) {
        if (orderedVisibleItems.length === 0) return;
        e.preventDefault();
        const curIdx = selectedKey
          ? orderedVisibleItems.findIndex((i) => issueItemKey(i) === selectedKey)
          : -1;
        const isDown = e.key === "j" || e.key === "ArrowDown";
        const nextIdx = isDown
          ? Math.min(orderedVisibleItems.length - 1, curIdx + 1)
          : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
        const nextItem = orderedVisibleItems[nextIdx];
        if (nextItem) {
          const nextKey = issueItemKey(nextItem);
          setSelectedKey(nextKey);
          rowRefs.current[nextKey]?.scrollIntoView({ block: "nearest" });
        }
        return;
      }

      if (e.key === "Enter" && selectedKey) {
        const item = orderedVisibleItems.find(
          (i) => issueItemKey(i) === selectedKey,
        );
        if (item) {
          e.preventDefault();
          if (previewKey === selectedKey) {
            onOpenIssueTab?.({
              projectId: item.projectId,
              projectName: item.projectName,
              issueScope: item.issueScope,
              issue: item.issue,
            });
          } else {
            setPreviewKey(selectedKey);
          }
        }
        return;
      }

      if (e.key === "o" && selectedKey) {
        const item = orderedVisibleItems.find(
          (i) => issueItemKey(i) === selectedKey,
        );
        if (item?.issue.url) {
          e.preventDefault();
          if (isLocalBackend()) {
            void openUrl(item.issue.url).catch(() => {
              window.open(item.issue.url, "_blank", "noopener,noreferrer");
            });
          } else {
            window.open(item.issue.url, "_blank", "noopener,noreferrer");
          }
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [orderedVisibleItems, selectedKey, previewKey, loadAll, onOpenIssueTab]);

  const filtersActive = hasActiveIssueFilters(currentFilterState, "inbox");

  return (
    <div className="h-full flex flex-col min-h-0 bg-background">
      {/* Top Header */}
      <div className="px-2.5 md:px-5 py-2 md:py-3 border-b border-border bg-card/40 shrink-0 space-y-1.5 md:space-y-2.5">
        <div className="flex items-center justify-between gap-1.5 md:gap-3 flex-nowrap md:flex-wrap">
          <div className="flex items-center gap-1.5 md:gap-2 min-w-0">
            <CircleDot className="h-4 w-4 text-primary shrink-0" />
            <h1 className="text-sm font-semibold text-foreground truncate">
              {t("issues.header.titleShort")}
              <span className="hidden md:inline">
                {t("issues.header.titleSuffix")}
              </span>
            </h1>
            {configuredCount > 0 && (
              <Badge variant="secondary" className="text-[10px] font-normal shrink-0">
                {t("issues.header.projectCount", { count: configuredCount })}
              </Badge>
            )}
          </div>

          <div className="flex items-center gap-1 md:gap-1.5 shrink-0">
            <div className="hidden md:block">
              <IssueFilterPresetsMenu
                mode="inbox"
                presets={presets}
                activePresetId={activePresetId}
                currentFilters={currentFilterState}
                projectNameById={projectNameById}
                onApplyPreset={(preset) => {
                  const sanitized = sanitizeIssueFilterState(
                    preset.filters,
                    projects.map((p) => p.id),
                  );
                  applyFilterState(sanitized);
                  setActivePresetId(preset.id);
                }}
                onCreatePreset={async (name, filters) => {
                  const created = await createIssueFilterPreset(name, filters);
                  setPresets((prev) =>
                    [...prev, created].sort((a, b) =>
                      a.name.localeCompare(b.name),
                    ),
                  );
                  setActivePresetId(created.id);
                  return created;
                }}
                onUpdatePreset={async (id, name, filters) => {
                  const updated = await updateIssueFilterPreset(
                    id,
                    name,
                    filters,
                  );
                  setPresets((prev) =>
                    prev
                      .map((p) => (p.id === id ? updated : p))
                      .sort((a, b) => a.name.localeCompare(b.name)),
                  );
                  return updated;
                }}
                onDeletePreset={async (id) => {
                  await deleteIssueFilterPreset(id);
                  setPresets((prev) => prev.filter((p) => p.id !== id));
                  setActivePresetId((cur) => (cur === id ? null : cur));
                }}
              />
            </div>

            <Button
              type="button"
              variant={mobileToolbarOpen || filtersActive ? "secondary" : "outline"}
              size="sm"
              data-testid="issues-mobile-filters-toggle"
              aria-label={t("issues.header.toggleFiltersAriaLabel")}
              aria-expanded={mobileToolbarOpen}
              onClick={() => setMobileToolbarOpen((v) => !v)}
              className="md:hidden h-7 px-2 relative"
            >
              <Filter className="h-3.5 w-3.5" />
              {filtersActive && (
                <span
                  aria-hidden="true"
                  className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-primary"
                />
              )}
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void loadAll(true, 1, false)}
              disabled={loading}
              aria-label={t("issues.header.refreshAriaLabel")}
              title={t("issues.header.refreshTitle")}
              className="h-7 md:h-8 px-2 md:px-2.5"
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", loading && "animate-spin")}
              />
            </Button>

            {linkedProjects.length > 0 && (
              <Button
                type="button"
                size="sm"
                onClick={() => setShowCreateModal(true)}
                aria-label={t("issues.header.newIssue")}
                className="h-7 md:h-8 px-2 md:px-2.5 text-xs"
              >
                <Plus className="h-3.5 w-3.5 md:mr-1" />
                <span className="hidden md:inline">
                  {t("issues.header.newIssue")}
                </span>
              </Button>
            )}
          </div>
        </div>

        {/* 5 Smart Triage Queue Tabs */}
        <div
          role="tablist"
          aria-label={t("issues.queues.ariaLabel")}
          className="flex items-center gap-1 md:gap-1.5 flex-nowrap overflow-x-auto no-scrollbar md:flex-wrap"
        >
          {ISSUE_SMART_QUEUES.map((q) => {
            const active = queue === q.id;
            const count = queueCounts[q.id];
            return (
              <button
                key={q.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={t(`issues.queues.${q.id}.description`)}
                onClick={() => handleSelectQueue(q.id)}
                className={cn(
                  "inline-flex items-center gap-1.5 h-7 px-2 md:px-2.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0",
                  active
                    ? "bg-primary/15 text-primary border border-primary/35"
                    : "text-muted-foreground hover:text-foreground hover:bg-muted/70 border border-transparent",
                )}
              >
                <span>{t(`issues.queues.${q.id}.label`)}</span>
                {count > 0 && (
                  <span
                    className={cn(
                      "px-1.5 py-0 rounded-full text-[10px] tabular-nums",
                      active
                        ? "bg-primary/20 text-primary"
                        : "bg-muted text-muted-foreground",
                    )}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Filter & View Controls Bar */}
        <div
          data-testid="issues-primary-filter-row"
          className={cn(
            mobileToolbarOpen ? "flex" : "hidden md:flex",
            "items-center gap-2 flex-wrap",
          )}
        >
          <div className="relative flex-1 min-w-[160px] max-w-xs">
            <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-2.5" />
            <Input
              ref={searchInputRef}
              placeholder={t("issues.filters.searchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 pl-8 pr-7 text-xs"
            />
            {search && (
              <button
                type="button"
                aria-label={t("issues.filters.clearSearchAriaLabel")}
                onClick={() => setSearch("")}
                className="absolute right-2 top-2 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="w-40">
            <SearchableConfigSelect
              ariaLabel={t("issues.filters.projectAriaLabel")}
              optionName={t("issues.filters.projectOptionName")}
              value={projectFilter}
              onChange={(val) => setProjectFilter(val)}
              variant="compact"
              triggerClassName="h-8 text-xs"
              choices={projectChoices}
            />
          </div>

          <div className="w-32">
            <SearchableConfigSelect
              ariaLabel={t("issues.filters.providerAriaLabel")}
              optionName={t("issues.filters.providerOptionName")}
              value={providerFilter}
              onChange={(val) =>
                setProviderFilter(val as "all" | SourceControlProviderKind)
              }
              variant="compact"
              triggerClassName="h-8 text-xs"
              choices={[
                { value: "all", name: t("issues.filters.allProviders") },
                { value: "github", name: "GitHub" },
                { value: "azure_devops", name: "Azure DevOps" },
                { value: "gitlab", name: "GitLab" },
              ]}
            />
          </div>

          <div className="w-36">
            <SearchableConfigSelect
              ariaLabel={t("issues.filters.sortAriaLabel")}
              optionName={t("issues.filters.sortOptionName")}
              value={sortMode}
              onChange={(val) => setSortMode(val as IssueFilterSortMode)}
              variant="compact"
              triggerClassName="h-8 text-xs"
              choices={[
                { value: "triage", name: t("issues.filters.sort.triage") },
                { value: "updated", name: t("issues.filters.sort.updated") },
                { value: "newest", name: t("issues.filters.sort.newest") },
                { value: "oldest", name: t("issues.filters.sort.oldest") },
                {
                  value: "most_discussed",
                  name: t("issues.filters.sort.mostDiscussed"),
                },
              ]}
            />
          </div>

          <div className="w-32">
            <SearchableConfigSelect
              ariaLabel={t("issues.filters.groupAriaLabel")}
              optionName={t("issues.filters.groupOptionName")}
              value={groupMode}
              onChange={(val) => setGroupMode(val as IssueFilterGroupMode)}
              variant="compact"
              triggerClassName="h-8 text-xs"
              choices={[
                { value: "triage", name: t("issues.filters.group.triage") },
                { value: "flat", name: t("issues.filters.group.flat") },
                { value: "project", name: t("issues.filters.group.project") },
                { value: "state", name: t("issues.filters.group.state") },
                { value: "assignee", name: t("issues.filters.group.assignee") },
                { value: "provider", name: t("issues.filters.group.provider") },
                { value: "type", name: t("issues.filters.group.type") },
              ]}
            />
          </div>

          <Button
            type="button"
            variant={showMoreFilters ? "secondary" : "outline"}
            size="sm"
            onClick={() => setShowMoreFilters((v) => !v)}
            className="h-8 px-2.5 text-xs gap-1"
          >
            <Filter className="h-3.5 w-3.5" />
            {t("issues.filters.filtersButton")}
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={
              density === "compact"
                ? t("issues.filters.switchToComfortableAriaLabel")
                : t("issues.filters.switchToCompactAriaLabel")
            }
            title={
              density === "compact"
                ? t("issues.filters.comfortableDensityTitle")
                : t("issues.filters.compactDensityTitle")
            }
            onClick={() =>
              setDensity((d) => (d === "compact" ? "comfortable" : "compact"))
            }
            className="h-8 px-2"
          >
            {density === "compact" ? (
              <List className="h-3.5 w-3.5" />
            ) : (
              <Rows2 className="h-3.5 w-3.5" />
            )}
          </Button>

          {filtersActive && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                applyFilterState(clearIssueFilters(currentFilterState));
                setActivePresetId(null);
              }}
              className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground gap-1"
            >
              <FilterX className="h-3.5 w-3.5" />
              {t("issues.filters.clearButton")}
            </Button>
          )}
        </div>

        {/* Multi-facet Secondary Filter Row */}
        {showMoreFilters && (
          <div
            className={cn(
              mobileToolbarOpen ? "flex" : "hidden md:flex",
              "items-center gap-2 flex-wrap pt-1 border-t border-border/50",
            )}
          >
            <div className="w-32">
              <SearchableConfigSelect
                ariaLabel={t("issues.filters.stateAriaLabel")}
                optionName={t("issues.filters.stateOptionName")}
                value={stateFilter}
                onChange={(val) =>
                  setStateFilter(val as IssueFilterStateValue)
                }
                variant="compact"
                triggerClassName="h-8 text-xs"
                choices={[
                  { value: "open", name: t("issues.filters.states.open") },
                  {
                    value: "in_progress",
                    name: t("issues.filters.states.inProgress"),
                  },
                  { value: "closed", name: t("issues.filters.states.closed") },
                  { value: "all", name: t("issues.filters.states.all") },
                ]}
              />
            </div>
            <div className="w-40">
              <SearchableConfigSelect
                ariaLabel={t("issues.filters.assigneeAriaLabel")}
                optionName={t("issues.filters.assigneeOptionName")}
                value={assigneeFilter}
                onChange={(val) => setAssigneeFilter(val)}
                variant="compact"
                triggerClassName="h-8 text-xs"
                choices={assigneeChoices}
              />
            </div>
            <div className="w-40">
              <SearchableConfigSelect
                ariaLabel={t("issues.filters.authorAriaLabel")}
                optionName={t("issues.filters.authorOptionName")}
                value={authorFilter}
                onChange={(val) => setAuthorFilter(val)}
                variant="compact"
                triggerClassName="h-8 text-xs"
                choices={authorChoices}
              />
            </div>
            <div className="w-36">
              <SearchableConfigSelect
                ariaLabel={t("issues.filters.labelAriaLabel")}
                optionName={t("issues.filters.labelOptionName")}
                value={labelFilter}
                onChange={(val) => setLabelFilter(val)}
                variant="compact"
                triggerClassName="h-8 text-xs"
                choices={labelChoices}
              />
            </div>
            <div className="w-36">
              <SearchableConfigSelect
                ariaLabel={t("issues.filters.typeAriaLabel")}
                optionName={t("issues.filters.typeOptionName")}
                value={typeFilter}
                onChange={(val) => setTypeFilter(val)}
                variant="compact"
                triggerClassName="h-8 text-xs"
                choices={typeChoices}
              />
            </div>
          </div>
        )}
      </div>

      {/* Main Split-Pane Content */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left: Issue List */}
        <div
          data-testid="issues-list-pane"
          className={cn(
            "flex-1 min-w-0 min-h-0 overflow-y-auto px-3 sm:px-5 py-3 sm:py-4 space-y-3",
            previewItem && "hidden lg:block lg:max-w-[54%] border-r border-border",
          )}
        >
          <RateLimitIndicator
            refreshKey={rateLimitTick}
            onOpenSettings={onOpenSettings}
          />

          {toastMessage && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-foreground">
              <span>{toastMessage}</span>
              <button
                type="button"
                aria-label={t("issues.states.dismissNotificationAriaLabel")}
                onClick={() => setToastMessage(null)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {fatalError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive space-y-2">
              <div>{fatalError}</div>
              {onOpenSettings && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onOpenSettings}
                >
                  <Settings className="h-3.5 w-3.5 mr-1" />
                  {t("issues.states.openSettings")}
                </Button>
              )}
            </div>
          )}

          {errors.length > 0 && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs space-y-1">
              <div className="font-medium text-amber-700 dark:text-amber-400 flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                {t("issues.states.someProjectsFailed", {
                  count: errors.length,
                })}
              </div>
              {errors.map((err) => (
                <div
                  key={`${err.projectId}:${err.issueScope}`}
                  className="text-[11px] text-muted-foreground"
                >
                  <span className="font-medium text-foreground">
                    {err.projectName}:
                  </span>{" "}
                  {err.message}
                </div>
              ))}
            </div>
          )}

          {loading && items.length === 0 ? (
            <div className="flex items-center gap-2 py-12 justify-center text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t("issues.states.loading")}
            </div>
          ) : configuredCount === 0 && !loading && !fatalError ? (
            <div className="rounded-lg border border-dashed border-border p-10 text-center space-y-2">
              <CircleDot className="h-7 w-7 mx-auto text-muted-foreground/50" />
              <div className="text-sm font-medium text-foreground">
                {t("issues.states.emptyUnconfiguredTitle")}
              </div>
              <p className="text-xs text-muted-foreground max-w-md mx-auto">
                {t("issues.states.emptyUnconfiguredDescription")}
              </p>
              {onOpenSettings && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onOpenSettings}
                >
                  <Settings className="h-3.5 w-3.5 mr-1" />
                  {t("issues.states.settingsButton")}
                </Button>
              )}
            </div>
          ) : filteredItems.length === 0 && !loading ? (
            <div className="rounded-lg border border-dashed border-border p-10 text-center space-y-2 text-xs text-muted-foreground">
              <CircleDot className="h-6 w-6 mx-auto opacity-50" />
              <div>{t("issues.states.emptyFiltered")}</div>
              {filtersActive && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    applyFilterState(clearIssueFilters(currentFilterState));
                    setActivePresetId(null);
                  }}
                >
                  {t("issues.states.clearFilters")}
                </Button>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {groupedSections.map((section) => {
                const isCollapsed = Boolean(collapsedSections[section.id]);
                return (
                  <div key={section.id} className="space-y-1.5">
                    {groupMode !== "flat" && (
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsedSections((prev) => ({
                            ...prev,
                            [section.id]: !prev[section.id],
                          }))
                        }
                        className="flex items-center gap-1.5 text-xs font-semibold hover:opacity-80 transition-opacity cursor-pointer"
                      >
                        {isCollapsed ? (
                          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                        )}
                        <span className={section.toneClass}>
                          {section.label}
                        </span>
                        <span className="text-[11px] font-normal text-muted-foreground">
                          ({section.items.length})
                        </span>
                      </button>
                    )}

                    {!isCollapsed && (
                      <div className="divide-y divide-border/60 rounded-lg border border-border bg-card/40 overflow-hidden">
                        {section.items.map((item) => {
                          const key = issueItemKey(item);
                          const isSelected = selectedKey === key;
                          const isPreviewed = previewKey === key;
                          const isBusy = busyRowKey === key;
                          const sessionCount =
                            item.linkedSessionCount ||
                            item.issue.linkedSessionCount ||
                            0;

                          return (
                            <div
                              key={key}
                              ref={(el) => {
                                rowRefs.current[key] = el;
                              }}
                              data-testid={`issue-row-${item.projectId}-${item.issue.key}`}
                              onClick={() => {
                                setSelectedKey(key);
                                setPreviewKey(key);
                              }}
                              onDoubleClick={() =>
                                onOpenIssueTab?.({
                                  projectId: item.projectId,
                                  projectName: item.projectName,
                                  issueScope: item.issueScope,
                                  issue: item.issue,
                                })
                              }
                              className={cn(
                                "group flex items-start justify-between gap-3 cursor-pointer transition-colors",
                                density === "compact"
                                  ? "px-3 py-1.5"
                                  : "px-3.5 py-2.5",
                                isPreviewed || isSelected
                                  ? "bg-primary/10"
                                  : "hover:bg-muted/40",
                              )}
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <IssueStateIcon
                                    category={item.issue.stateCategory}
                                    className="h-3.5 w-3.5 shrink-0"
                                  />
                                  <Badge
                                    variant="outline"
                                    className="text-[10px] px-1.5 py-0 h-4 font-normal shrink-0"
                                  >
                                    {item.projectName}
                                  </Badge>
                                  {item.issue.workItemType && (
                                    <Badge
                                      variant="secondary"
                                      className="text-[10px] px-1.5 py-0 h-4 shrink-0"
                                    >
                                      {item.issue.workItemType}
                                    </Badge>
                                  )}
                                  <span className="font-mono text-[11px] text-muted-foreground shrink-0">
                                    {item.issue.displayKey}
                                  </span>
                                  <span className="text-xs font-medium text-foreground truncate">
                                    {item.issue.title}
                                  </span>
                                </div>

                                {density === "comfortable" && (
                                  <div className="flex items-center gap-2 flex-wrap text-[11px] text-muted-foreground">
                                    <Badge
                                      variant="outline"
                                      className={cn(
                                        "text-[10px] px-1.5 py-0 h-4",
                                        issueStateBadgeClass(
                                          item.issue.stateCategory,
                                        ),
                                      )}
                                    >
                                      {item.issue.state}
                                    </Badge>
                                    {item.issue.author && (
                                      <span>
                                        {item.issue.author.displayName ||
                                          item.issue.author.login}
                                      </span>
                                    )}
                                    {item.issue.assignees.length > 0 && (
                                      <span>
                                        •{" "}
                                        {item.issue.assignees
                                          .map((a) => a.displayName || a.login)
                                          .join(", ")}
                                      </span>
                                    )}
                                    {item.issue.updatedAt && (
                                      <span>
                                        •{" "}
                                        {formatRelativeTime(
                                          item.issue.updatedAt,
                                        )}
                                      </span>
                                    )}
                                    {item.issue.commentCount > 0 && (
                                      <span className="inline-flex items-center gap-0.5">
                                        <MessageSquare className="h-3 w-3" />
                                        {item.issue.commentCount}
                                      </span>
                                    )}
                                    {sessionCount > 0 && (
                                      <Badge
                                        variant="secondary"
                                        className="text-[10px] px-1.5 py-0 h-4"
                                      >
                                        {t("issues.row.sessions", {
                                          count: sessionCount,
                                        })}
                                      </Badge>
                                    )}
                                    {item.issue.labels
                                      .slice(0, 3)
                                      .map((label) => (
                                        <IssueLabelPill
                                          key={label.name}
                                          label={label}
                                        />
                                      ))}
                                  </div>
                                )}
                              </div>

                              {/* Quick Row Actions */}
                              <div
                                className="flex items-center gap-1 shrink-0 opacity-80 group-hover:opacity-100"
                                onClick={(e) => e.stopPropagation()}
                              >
                                {onSendToPlanner && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    disabled={isBusy}
                                    data-testid={`issue-send-to-planner-${item.projectId}-${item.issue.key}`}
                                    aria-label={t("issues.row.sendToPlanner")}
                                    title={t("issues.row.sendToPlanner")}
                                    onClick={() => handleRowSendToPlanner(item)}
                                    className="h-6 px-1.5 text-[11px]"
                                  >
                                    <Compass className="h-3 w-3 shrink-0" />
                                    <span className="hidden sm:inline ml-1">
                                      {t("issues.row.plan")}
                                    </span>
                                  </Button>
                                )}
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={isBusy}
                                  aria-label={
                                    onSendToCaptain
                                      ? t("issues.row.sendToCaptainAriaLabel", {
                                          key: item.issue.displayKey,
                                        })
                                      : t("issues.row.startChatAriaLabel", {
                                          key: item.issue.displayKey,
                                        })
                                  }
                                  title={
                                    onSendToCaptain
                                      ? t("issues.row.sendToCaptainTitle")
                                      : t("issues.row.startChatTitle")
                                  }
                                  onClick={() => void handleRowStartChat(item)}
                                  className="h-6 px-1.5 text-[11px]"
                                >
                                  {isBusy ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <MessageSquarePlus className="h-3 w-3" />
                                  )}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={isBusy}
                                  aria-label={t("issues.row.queueTaskAriaLabel", {
                                    key: item.issue.displayKey,
                                  })}
                                  title={t("issues.row.queueTaskTitle")}
                                  onClick={() => void handleRowQueueTask(item)}
                                  className="h-6 px-1.5 text-[11px]"
                                >
                                  <ListTodo className="h-3 w-3" />
                                </Button>
                                {onOpenIssueTab && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    aria-label={t(
                                      "issues.row.openInTabAriaLabel",
                                      { key: item.issue.displayKey },
                                    )}
                                    title={t("issues.row.openInTabTitle")}
                                    onClick={() =>
                                      onOpenIssueTab({
                                        projectId: item.projectId,
                                        projectName: item.projectName,
                                        issueScope: item.issueScope,
                                        issue: item.issue,
                                      })
                                    }
                                    className="h-6 px-1.5 text-[11px]"
                                  >
                                    <ArrowUpRight className="h-3 w-3" />
                                  </Button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}

              {hasMore && (
                <div className="flex justify-center pt-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={loadingMore}
                    onClick={() => void loadAll(false, page + 1, true)}
                  >
                    {loadingMore && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
                    )}
                    {t("issues.states.loadMore")}
                  </Button>
                </div>
              )}

              {unlinkedProjects.length > 0 && (
                <div className="text-[11px] text-muted-foreground pt-2">
                  {t("issues.states.unlinkedProjects", {
                    count: unlinkedProjects.length,
                    projects: unlinkedProjects
                      .map((u) => u.projectName)
                      .join(", "),
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right: Split-pane IssueDetailView Preview */}
        {previewItem && (
          <div
            data-testid="issues-preview-pane"
            className="flex-1 min-w-0 min-h-0 overflow-hidden bg-background"
          >
            <IssueDetailView
              fullHeight
              projectId={previewItem.projectId}
              projectName={previewItem.projectName}
              issueScope={previewItem.issueScope}
              issueKey={previewItem.issue.key}
              onBack={() => setPreviewKey(null)}
              backLabel={t("issues.preview.closePreview")}
              onOpenInTab={
                onOpenIssueTab
                  ? (summary) =>
                      onOpenIssueTab({
                        projectId: previewItem.projectId,
                        projectName: previewItem.projectName,
                        issueScope: previewItem.issueScope,
                        issue: summary,
                      })
                  : undefined
              }
              onOpenProject={onOpenProject}
              onOpenSettings={onOpenSettings}
              onSendToPlanner={onSendToPlanner}
              onSessionCreated={onSessionCreated}
              onTaskQueued={(taskId) =>
                onTaskQueued?.(previewItem.projectId, taskId)
              }
              onOpenLinkedPr={
                onOpenPullRequest
                  ? (pr, summary) =>
                      onOpenPullRequest(
                        previewItem.projectId,
                        previewItem.projectName,
                        pr,
                        summary.provider,
                      )
                  : undefined
              }
              onIssueUpdated={(detail) => {
                setItems((prev) =>
                  prev.map((it) =>
                    it.projectId === previewItem.projectId &&
                    it.issue.key === detail.summary.key
                      ? { ...it, issue: detail.summary }
                      : it,
                  ),
                );
              }}
            />
          </div>
        )}
      </div>

      {/* Create Issue Modal */}
      <CreateIssueModal
        open={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        linkedProjects={linkedProjects}
        defaultProjectId={projectFilter !== "all" ? projectFilter : null}
        onCreated={(targetProjectId, created) => {
          const lp = linkedProjects.find(
            (p) => p.projectId === targetProjectId,
          );
          const nextItem: CrossProjectIssueItem = {
            projectId: targetProjectId,
            projectName:
              lp?.projectName ??
              projectNameById.get(targetProjectId) ??
              targetProjectId,
            repoPath: lp?.repoPath ?? "",
            issueScope: lp?.issueScope ?? "",
            host: lp?.host ?? "",
            issue: created,
            linkedSessionCount: 0,
          };
          setItems((prev) => [nextItem, ...prev]);
          const k = issueItemKey(nextItem);
          setSelectedKey(k);
          setPreviewKey(k);
        }}
      />
      <QueueIssueTaskModal
        target={queueTaskTarget}
        onClose={() => setQueueTaskTarget(null)}
        onQueued={(task, pid) => {
          setToastMessage(
            t("issues.toasts.queuedTask", { title: task.title }),
          );
          onTaskQueued?.(pid, task.id);
        }}
      />
    </div>
  );
}
