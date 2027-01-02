import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Clock,
  Filter,
  FilterX,
  GitPullRequest,
  HelpCircle,
  Link2,
  List,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Rows2,
  Search,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import type {
  CrossProjectLinkedProject,
  CrossProjectPullRequestError,
  CrossProjectPullRequestItem,
  CrossProjectUnlinkedProject,
  PrFilterPreset,
  PrFilterState,
  Project,
  PullRequestSummary,
  SourceControlProviderKind,
} from "../../types";
import {
  createPrFilterPreset,
  deletePrFilterPreset,
  getPrViewState,
  listAllPullRequests,
  listPrFilterPresets,
  listPullRequests,
  savePrViewState,
  updatePrFilterPreset,
} from "../../api";
import { formatRelativeTime, projectMonogram } from "../ProjectSidebar";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { cn } from "../../lib/utils";
import { useHorizontalScrollFade } from "../../hooks/useHorizontalScrollFade";
import PrFilterPresetsMenu from "./PrFilterPresetsMenu";
import {
  DEFAULT_PR_FILTER_STATE,
  INBOX_PR_VIEW_SCOPE,
  clearPrFilters,
  hasActivePrFilters,
  sanitizePrFilterState,
} from "./prFilterPresets";
import PullRequestDetailView, {
  providerDisplayLabel,
} from "./PullRequestDetailView";
import RateLimitIndicator from "./RateLimitIndicator";
import {
  CreatePullRequestModal,
  LinkRepositoryModal,
  PrChecksSummaryBadge,
  PrDiffStat,
  PrLabelPill,
  PrStateIcon,
  TRIAGE_BUCKET_META,
  TRIAGE_BUCKET_ORDER,
  actionCueClass,
  classifyPrTriage,
  comparePrSummaries,
  formatForkBranchLabel,
  getPrBlockers,
  isPrStale,
  matchesPrQueue,
  type PrQueueId,
  type PrSortMode,
} from "./prUi";

export interface OpenPullRequestTabTarget {
  projectId: string;
  projectName: string;
  repoPath?: string;
  pr: PullRequestSummary;
}

interface AllPullRequestsViewProps {
  projects: Project[];
  onOpenPullRequestTab?: (target: OpenPullRequestTabTarget) => void;
  onOpenProject?: (projectId: string) => void;
  onOpenSettings?: () => void;
  onSessionCreated?: (sessionId: string) => void;
  onReviewCountChange?: (count: number) => void;
}

type GroupMode = "triage" | "flat" | "project" | "author" | "provider";
type CiFilter = "all" | "failing" | "pending" | "passing";
type ReviewFilter = "all" | "approved" | "changes_requested" | "pending";
type DensityMode = "comfortable" | "compact";

function prItemKey(item: CrossProjectPullRequestItem): string {
  return `${item.projectId}:${item.pr.number}`;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

export default function AllPullRequestsView({
  projects,
  onOpenPullRequestTab,
  onOpenProject,
  onOpenSettings,
  onSessionCreated,
  onReviewCountChange,
}: AllPullRequestsViewProps) {
  const { t } = useTranslation("git");
  const [items, setItems] = useState<CrossProjectPullRequestItem[]>([]);
  const [errors, setErrors] = useState<CrossProjectPullRequestError[]>([]);
  const [linkedProjects, setLinkedProjects] = useState<CrossProjectLinkedProject[]>([]);
  const [unlinkedProjects, setUnlinkedProjects] = useState<CrossProjectUnlinkedProject[]>([]);
  const [configuredCount, setConfiguredCount] = useState<number>(0);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [pageByProject, setPageByProject] = useState<Record<string, number>>({});
  const [rateLimitTick, setRateLimitTick] = useState(0);

  // Queue & filter state
  const [queue, setQueue] = useState<PrQueueId>(DEFAULT_PR_FILTER_STATE.queue);
  const [queueStripRef, queueStripOverflow] =
    useHorizontalScrollFade<HTMLDivElement>();
  const [stateFilter, setStateFilter] = useState<"open" | "merged" | "closed" | "all">(
    DEFAULT_PR_FILTER_STATE.stateFilter,
  );
  const [providerFilter, setProviderFilter] = useState<"all" | SourceControlProviderKind>(
    DEFAULT_PR_FILTER_STATE.providerFilter,
  );
  const [projectFilter, setProjectFilter] = useState<string>(
    DEFAULT_PR_FILTER_STATE.projectFilter,
  );
  const [ciFilter, setCiFilter] = useState<CiFilter>(DEFAULT_PR_FILTER_STATE.ciFilter);
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>(
    DEFAULT_PR_FILTER_STATE.reviewFilter,
  );
  const [authorFilter, setAuthorFilter] = useState<string>(
    DEFAULT_PR_FILTER_STATE.authorFilter,
  );
  const [labelFilter, setLabelFilter] = useState<string>(
    DEFAULT_PR_FILTER_STATE.labelFilter,
  );
  const [sortMode, setSortMode] = useState<PrSortMode>(DEFAULT_PR_FILTER_STATE.sortMode);
  const [groupMode, setGroupMode] = useState<GroupMode>(DEFAULT_PR_FILTER_STATE.groupMode);
  const [density, setDensity] = useState<DensityMode>(DEFAULT_PR_FILTER_STATE.density);
  const [showMoreFilters, setShowMoreFilters] = useState(false);
  const [mobileToolbarOpen, setMobileToolbarOpen] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [search, setSearch] = useState(DEFAULT_PR_FILTER_STATE.search);

  // Persisted view state & saved presets
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [presets, setPresets] = useState<PrFilterPreset[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const lastSavedSnapshotRef = useRef<string | null>(null);
  const pendingSaveRef = useRef<{
    scopeKey: string;
    filters: PrFilterState;
    activePresetId: string | null;
  } | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const currentFilterState = useMemo<PrFilterState>(
    () => ({
      queue,
      stateFilter,
      projectFilter,
      providerFilter,
      ciFilter,
      reviewFilter,
      authorFilter,
      labelFilter,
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
      ciFilter,
      reviewFilter,
      authorFilter,
      labelFilter,
      search,
      sortMode,
      groupMode,
      density,
    ],
  );

  const flushPendingSave = useCallback(() => {
    if (saveTimerRef.current !== null) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    lastSavedSnapshotRef.current = JSON.stringify(pending);
    void savePrViewState(
      pending.scopeKey,
      pending.filters,
      pending.activePresetId,
    ).catch(() => {});
  }, []);

  const applyFilterState = useCallback((next: PrFilterState) => {
    setQueue(next.queue);
    setStateFilter(next.stateFilter);
    setProjectFilter(next.projectFilter);
    setProviderFilter(next.providerFilter);
    setCiFilter(next.ciFilter);
    setReviewFilter(next.reviewFilter);
    setAuthorFilter(next.authorFilter);
    setLabelFilter(next.labelFilter);
    setSearch(next.search);
    setSortMode(next.sortMode);
    setGroupMode(next.groupMode);
    setDensity(next.density);
  }, []);

  // Hydrate remembered view state & presets before initial PR fetch
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [viewState, loadedPresets] = await Promise.all([
        getPrViewState(INBOX_PR_VIEW_SCOPE).catch(() => null),
        listPrFilterPresets().catch(() => [] as PrFilterPreset[]),
      ]);
      if (cancelled) return;

      const validProjectIds = projectsRef.current.map((p) => p.id);
      const hydratedFilters = viewState
        ? sanitizePrFilterState(viewState.filters, validProjectIds)
        : { ...DEFAULT_PR_FILTER_STATE };
      const hydratedActivePresetId =
        viewState?.activePresetId &&
        loadedPresets.some((p) => p.id === viewState.activePresetId)
          ? viewState.activePresetId
          : null;

      setPresets(loadedPresets);
      applyFilterState(hydratedFilters);
      setActivePresetId(hydratedActivePresetId);
      lastSavedSnapshotRef.current = JSON.stringify({
        scopeKey: INBOX_PR_VIEW_SCOPE,
        filters: hydratedFilters,
        activePresetId: hydratedActivePresetId,
      });
      setPreferencesLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [applyFilterState]);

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
      scopeKey: INBOX_PR_VIEW_SCOPE,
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

  // Flush any pending debounced save on unmount
  useEffect(() => {
    return () => {
      flushPendingSave();
    };
  }, [flushPendingSave]);

  // Preview & modal state
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [linkMenuOpen, setLinkMenuOpen] = useState(false);
  const [linkMenuSearch, setLinkMenuSearch] = useState("");
  const linkMenuRef = useRef<HTMLDivElement | null>(null);
  const linkTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [linkingProject, setLinkingProject] = useState<Pick<
    Project,
    "id" | "name" | "working_dir"
  > | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const loadAll = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    setFatalError(null);
    try {
      const filter = {
        state: stateFilter,
        involvement: "all" as const,
        provider: providerFilter === "all" ? undefined : providerFilter,
        projectIds: projectFilter === "all" ? undefined : [projectFilter],
        limitPerProject: 30,
      };
      const page = forceRefresh
        ? await listAllPullRequests(filter, true)
        : await listAllPullRequests(filter);
      setItems(page.items);
      setErrors(page.errors);
      setConfiguredCount(page.configuredProjectCount);
      setLinkedProjects(page.linkedProjects ?? []);
      setUnlinkedProjects(page.unlinkedProjects ?? []);
      setPageByProject({});
    } catch (err) {
      setFatalError(String(err));
    } finally {
      setLoading(false);
      setRateLimitTick((t) => t + 1);
    }
  }, [stateFilter, providerFilter, projectFilter]);

  useEffect(() => {
    if (!linkMenuOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (
        linkMenuRef.current &&
        !linkMenuRef.current.contains(event.target as Node)
      ) {
        setLinkMenuOpen(false);
        setLinkMenuSearch("");
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setLinkMenuOpen(false);
        setLinkMenuSearch("");
        linkTriggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [linkMenuOpen]);

  const filteredUnlinkedProjects = useMemo(() => {
    const q = linkMenuSearch.trim().toLowerCase();
    if (!q) return unlinkedProjects;
    return unlinkedProjects.filter(
      (up) =>
        up.projectName.toLowerCase().includes(q) ||
        (up.workingDir ?? "").toLowerCase().includes(q),
    );
  }, [unlinkedProjects, linkMenuSearch]);

  useEffect(() => {
    if (!preferencesLoaded) return;
    void loadAll();
  }, [preferencesLoaded, loadAll]);

  useEffect(() => {
    if (!onReviewCountChange) return;
    if (stateFilter !== "open" && stateFilter !== "all") return;
    if (providerFilter !== "all" || projectFilter !== "all") return;
    const reviewCount = items.filter((item) =>
      matchesPrQueue(item.pr, "to_review"),
    ).length;
    onReviewCountChange(reviewCount);
  }, [items, stateFilter, providerFilter, projectFilter, onReviewCountChange]);

  // Dynamic author & label choices from loaded items (preserving restored filter values)
  const authorChoices = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      const a = item.pr.author;
      if (a?.login && !map.has(a.login)) {
        map.set(a.login, a.displayName ? `${a.displayName} (${a.login})` : a.login);
      }
    }
    if (authorFilter !== "all" && !map.has(authorFilter)) {
      map.set(authorFilter, authorFilter);
    }
    return [
      { value: "all", name: t("pullRequests.filters.allAuthors") },
      ...Array.from(map.entries())
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([value, name]) => ({ value, name })),
    ];
  }, [items, authorFilter, t]);

  const labelChoices = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      for (const l of item.pr.labels) {
        if (l.name) set.add(l.name);
      }
    }
    if (labelFilter !== "all") {
      set.add(labelFilter);
    }
    return [
      { value: "all", name: t("pullRequests.filters.allLabels") },
      ...Array.from(set)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ value: name, name })),
    ];
  }, [items, labelFilter, t]);

  // Base facet-filtered items (before queue pill filtering) so queue counts accurately reflect search & facets
  const facetFilteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      const pr = item.pr;
      if (ciFilter !== "all" && pr.checksState !== ciFilter) return false;
      if (reviewFilter !== "all") {
        if (reviewFilter === "pending") {
          if (pr.reviewDecision === "approved" || pr.reviewDecision === "changes_requested") {
            return false;
          }
        } else if (pr.reviewDecision !== reviewFilter) {
          return false;
        }
      }
      if (authorFilter !== "all" && pr.author?.login !== authorFilter) return false;
      if (
        labelFilter !== "all" &&
        !pr.labels.some((l) => l.name === labelFilter)
      ) {
        return false;
      }
      if (!q) return true;
      return (
        pr.title.toLowerCase().includes(q) ||
        `#${pr.number}`.includes(q) ||
        String(pr.number) === q ||
        pr.headBranch.toLowerCase().includes(q) ||
        pr.baseBranch.toLowerCase().includes(q) ||
        item.projectName.toLowerCase().includes(q) ||
        item.repoPath.toLowerCase().includes(q) ||
        (pr.author?.displayName?.toLowerCase().includes(q) ?? false) ||
        (pr.author?.login.toLowerCase().includes(q) ?? false) ||
        pr.labels.some((l) => l.name.toLowerCase().includes(q))
      );
    });
  }, [items, search, ciFilter, reviewFilter, authorFilter, labelFilter]);

  // Queue counts computed over facetFilteredItems
  const queueCounts = useMemo(() => {
    let needsAction = 0;
    let toReview = 0;
    let myPrs = 0;
    let readyToMerge = 0;
    let merged = 0;
    for (const item of facetFilteredItems) {
      if (matchesPrQueue(item.pr, "needs_action")) needsAction++;
      if (matchesPrQueue(item.pr, "to_review")) toReview++;
      if (matchesPrQueue(item.pr, "my_prs")) myPrs++;
      if (matchesPrQueue(item.pr, "ready_to_merge")) readyToMerge++;
      if (matchesPrQueue(item.pr, "merged")) merged++;
    }
    return {
      all: facetFilteredItems.length,
      needs_action: needsAction,
      to_review: toReview,
      my_prs: myPrs,
      ready_to_merge: readyToMerge,
      merged,
    };
  }, [facetFilteredItems]);

  // Apply queue filter + sort
  const filteredItems = useMemo(() => {
    const queued =
      queue === "all"
        ? facetFilteredItems
        : facetFilteredItems.filter((item) => matchesPrQueue(item.pr, queue));
    return [...queued].sort((a, b) => comparePrSummaries(a.pr, b.pr, sortMode));
  }, [facetFilteredItems, queue, sortMode]);

  const groupedSections = useMemo(() => {
    if (groupMode === "flat") {
      return [
        {
          key: "all",
          label: null as string | null,
          toneClass: "",
          items: filteredItems,
        },
      ];
    }

    if (groupMode === "triage") {
      const byBucket = new Map<string, CrossProjectPullRequestItem[]>();
      for (const item of filteredItems) {
        const bucket = classifyPrTriage(item.pr);
        const list = byBucket.get(bucket);
        if (list) list.push(item);
        else byBucket.set(bucket, [item]);
      }
      return TRIAGE_BUCKET_ORDER.filter((b) => (byBucket.get(b)?.length ?? 0) > 0).map(
        (bucket) => ({
          key: bucket,
          label: t(`pullRequests.triageBuckets.${bucket}`),
          toneClass: TRIAGE_BUCKET_META[bucket].toneClass,
          items: byBucket.get(bucket)!,
        }),
      );
    }

    const map = new Map<
      string,
      { key: string; label: string; toneClass: string; items: CrossProjectPullRequestItem[] }
    >();
    for (const item of filteredItems) {
      const key =
        groupMode === "project"
          ? item.projectId
          : groupMode === "author"
            ? item.pr.author?.login || "unknown"
            : String(item.pr.provider);
      const label =
        groupMode === "project"
          ? item.projectName
          : groupMode === "author"
            ? item.pr.author?.displayName ||
              item.pr.author?.login ||
              t("pullRequests.filters.unknownAuthor")
            : providerDisplayLabel(item.pr.provider);
      let group = map.get(key);
      if (!group) {
        group = { key, label, toneClass: "text-muted-foreground", items: [] };
        map.set(key, group);
      }
      group.items.push(item);
    }
    return Array.from(map.values()).sort((a, b) => a.label.localeCompare(b.label));
  }, [filteredItems, groupMode, t]);

  // Flat list of currently expanded items for keyboard navigation
  const visibleFlatItems = useMemo(() => {
    const out: CrossProjectPullRequestItem[] = [];
    for (const section of groupedSections) {
      if (section.label && collapsedSections[section.key]) continue;
      out.push(...section.items);
    }
    return out;
  }, [groupedSections, collapsedSections]);

  const selectedItem = useMemo(
    () => (selectedKey ? items.find((i) => prItemKey(i) === selectedKey) ?? null : null),
    [items, selectedKey],
  );

  // Projects with more pages to load
  const projectsWithMore = useMemo(
    () =>
      linkedProjects.filter(
        (lp) =>
          lp.hasMore &&
          (projectFilter === "all" || lp.projectId === projectFilter) &&
          (providerFilter === "all" || lp.provider === providerFilter),
      ),
    [linkedProjects, projectFilter, providerFilter],
  );

  const handleLoadMore = async () => {
    if (loadingMore || projectsWithMore.length === 0) return;
    setLoadingMore(true);
    try {
      const results = await Promise.all(
        projectsWithMore.map(async (lp) => {
          const nextPage = (pageByProject[lp.projectId] ?? 1) + 1;
          try {
            const page = await listPullRequests(lp.projectId, {
              state: stateFilter,
              involvement: "all",
              limit: 30,
              page: nextPage,
              cursor: lp.nextCursor ?? undefined,
            });
            return { lp, page, nextPage, error: null as string | null };
          } catch (err) {
            return { lp, page: null, nextPage, error: String(err) };
          }
        }),
      );

      setItems((prev) => {
        const seen = new Set(prev.map(prItemKey));
        const next = [...prev];
        for (const r of results) {
          if (!r.page) continue;
          for (const pr of r.page.items) {
            const candidate: CrossProjectPullRequestItem = {
              projectId: r.lp.projectId,
              projectName: r.lp.projectName,
              repoPath: r.lp.repoPath,
              host: r.lp.host,
              pr,
              linkedSessionCount: pr.linkedSessionCount ?? 0,
            };
            const k = prItemKey(candidate);
            if (!seen.has(k)) {
              seen.add(k);
              next.push(candidate);
            }
          }
        }
        return next;
      });

      setLinkedProjects((prev) =>
        prev.map((lp) => {
          const r = results.find((x) => x.lp.projectId === lp.projectId);
          if (!r || !r.page) return lp;
          return {
            ...lp,
            prCount: lp.prCount + r.page.items.length,
            hasMore: r.page.hasMore,
            nextCursor: r.page.nextCursor ?? null,
            totalCount: r.page.totalCount ?? lp.totalCount,
          };
        }),
      );

      setPageByProject((prev) => {
        const next = { ...prev };
        for (const r of results) {
          if (r.page) next[r.lp.projectId] = r.nextPage;
        }
        return next;
      });
    } finally {
      setLoadingMore(false);
    }
  };

  // Keyboard shortcuts (j/k/ArrowDown/ArrowUp, Enter, o/Shift+Enter, /, r, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (showCreateModal || linkingProject) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableElement(e.target)) {
        if (e.key === "Escape" && document.activeElement === searchInputRef.current) {
          searchInputRef.current?.blur();
        }
        return;
      }

      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }
      if (e.key === "r") {
        e.preventDefault();
        void loadAll(true);
        return;
      }
      if (e.key === "Escape") {
        if (selectedKey) {
          e.preventDefault();
          setSelectedKey(null);
        }
        return;
      }
      if (visibleFlatItems.length === 0) return;

      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault();
        const idx = selectedKey
          ? visibleFlatItems.findIndex((i) => prItemKey(i) === selectedKey)
          : -1;
        const nextIdx = Math.min(visibleFlatItems.length - 1, idx + 1);
        const nextKey = prItemKey(visibleFlatItems[nextIdx]);
        setSelectedKey(nextKey);
        rowRefs.current[nextKey]?.scrollIntoView?.({ block: "nearest" });
        return;
      }
      if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault();
        const idx = selectedKey
          ? visibleFlatItems.findIndex((i) => prItemKey(i) === selectedKey)
          : visibleFlatItems.length;
        const nextIdx = Math.max(0, idx - 1);
        const nextKey = prItemKey(visibleFlatItems[nextIdx]);
        setSelectedKey(nextKey);
        rowRefs.current[nextKey]?.scrollIntoView?.({ block: "nearest" });
        return;
      }
      if (e.key === "o" || (e.key === "Enter" && e.shiftKey)) {
        if (selectedItem) {
          e.preventDefault();
          onOpenPullRequestTab?.({
            projectId: selectedItem.projectId,
            projectName: selectedItem.projectName,
            repoPath: selectedItem.repoPath,
            pr: selectedItem.pr,
          });
        }
        return;
      }
      if (e.key === "Enter" && !selectedKey) {
        e.preventDefault();
        setSelectedKey(prItemKey(visibleFlatItems[0]));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    showCreateModal,
    linkingProject,
    selectedKey,
    selectedItem,
    visibleFlatItems,
    loadAll,
    onOpenPullRequestTab,
  ]);

  const handleSelectQueue = (nextQueue: PrQueueId) => {
    setQueue(nextQueue);
    if (nextQueue === "merged") {
      if (stateFilter !== "merged" && stateFilter !== "all") {
        setStateFilter("merged");
      }
    } else if (stateFilter === "merged" || stateFilter === "closed") {
      setStateFilter("open");
    }
  };

  const activeFacetCount =
    (stateFilter !== "open" ? 1 : 0) +
    (projectFilter !== "all" ? 1 : 0) +
    (providerFilter !== "all" ? 1 : 0) +
    (ciFilter !== "all" ? 1 : 0) +
    (reviewFilter !== "all" ? 1 : 0) +
    (authorFilter !== "all" ? 1 : 0) +
    (labelFilter !== "all" ? 1 : 0);

  const hasAnyFilter = hasActivePrFilters(currentFilterState, "inbox");

  const resetAllFilters = () => {
    const cleared = clearPrFilters(currentFilterState);
    applyFilterState(cleared);
    setActivePresetId(null);
  };

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const handleApplyPreset = (preset: PrFilterPreset) => {
    const sanitized = sanitizePrFilterState(
      preset.filters,
      projects.map((p) => p.id),
    );
    applyFilterState(sanitized);
    setActivePresetId(preset.id);
  };

  const handleCreatePreset = async (name: string, filters: PrFilterState) => {
    const created = await createPrFilterPreset(name, filters);
    setPresets((prev) =>
      [...prev.filter((p) => p.id !== created.id), created].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      ),
    );
    setActivePresetId(created.id);
    return created;
  };

  const handleUpdatePreset = async (
    id: string,
    name: string,
    filters: PrFilterState,
  ) => {
    const updated = await updatePrFilterPreset(id, name, filters);
    setPresets((prev) =>
      prev
        .map((p) => (p.id === updated.id ? updated : p))
        .sort((a, b) =>
          a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
        ),
    );
    return updated;
  };

  const handleDeletePreset = async (id: string) => {
    await deletePrFilterPreset(id);
    setPresets((prev) => prev.filter((p) => p.id !== id));
    setActivePresetId((cur) => (cur === id ? null : cur));
  };

  const projectChoices = useMemo(
    () => [
      { value: "all", name: t("pullRequests.filters.allProjects") },
      ...projects.map((p) => ({ value: p.id, name: p.name })),
    ],
    [projects, t],
  );

  const creatableProjects = useMemo(() => {
    if (linkedProjects.length > 0) {
      return linkedProjects.map((lp) => ({
        id: lp.projectId,
        name: lp.projectName,
        defaultBranch: lp.defaultBranch,
      }));
    }
    return projects.map((p) => ({ id: p.id, name: p.name }));
  }, [linkedProjects, projects]);

  const queueTabs: Array<{
    id: PrQueueId;
    label: string;
    count: number | null;
    badgeTone?: string;
  }> = [
    {
      id: "needs_action",
      label: t("pullRequests.queues.needsAction"),
      count: stateFilter === "merged" || stateFilter === "closed" ? null : queueCounts.needs_action,
      badgeTone:
        queueCounts.needs_action > 0
          ? "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30"
          : undefined,
    },
    {
      id: "to_review",
      label: t("pullRequests.queues.toReview"),
      count: stateFilter === "merged" || stateFilter === "closed" ? null : queueCounts.to_review,
    },
    {
      id: "my_prs",
      label: t("pullRequests.queues.myPrs"),
      count: stateFilter === "merged" || stateFilter === "closed" ? null : queueCounts.my_prs,
    },
    {
      id: "ready_to_merge",
      label: t("pullRequests.queues.readyToMerge"),
      count:
        stateFilter === "merged" || stateFilter === "closed"
          ? null
          : queueCounts.ready_to_merge,
      badgeTone:
        queueCounts.ready_to_merge > 0
          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"
          : undefined,
    },
    {
      id: "all",
      label:
        stateFilter === "open"
          ? t("pullRequests.queues.allOpen")
          : stateFilter === "closed"
            ? t("pullRequests.queues.closed")
            : t("pullRequests.queues.all"),
      count: queueCounts.all,
    },
    {
      id: "merged",
      label: t("pullRequests.queues.mergedDone"),
      count: stateFilter === "merged" || stateFilter === "all" ? queueCounts.merged : null,
      badgeTone:
        queue === "merged"
          ? "bg-violet-500/15 text-violet-700 dark:text-violet-400 border-violet-500/30"
          : undefined,
    },
  ];

  // Unlinked projects to surface in onboarding when configuredCount === 0
  const fallbackUnlinkedProjects = useMemo(() => {
    if (unlinkedProjects.length > 0) return unlinkedProjects;
    if (configuredCount === 0 && projects.length > 0) {
      return projects.map((p) => ({
        projectId: p.id,
        projectName: p.name,
        workingDir: p.working_dir,
      }));
    }
    return [];
  }, [unlinkedProjects, configuredCount, projects]);

  return (
    <div className="h-full flex min-h-0 overflow-hidden bg-background">
      {/* Left column: combined PR triage inbox */}
      <div
        className={cn(
          "flex flex-col min-h-0 min-w-0",
          selectedItem
            ? "hidden lg:flex lg:w-[440px] xl:w-[500px] shrink-0 border-r border-border"
            : "flex-1",
        )}
      >
        {/* Header + Queues + Toolbar */}
        <div className="px-2.5 md:px-4 py-2 md:py-3 border-b border-border/80 space-y-1.5 md:space-y-2.5 shrink-0 bg-card/30">
          {/* Title row */}
          <div className="flex flex-nowrap md:flex-wrap items-center justify-between gap-1.5 md:gap-2">
            <div className="flex items-center gap-1.5 md:gap-2 min-w-0">
              <GitPullRequest className="h-4 w-4 text-primary shrink-0" />
              <h1 className="text-sm font-semibold text-foreground truncate">
                {t("pullRequests.header.title")}
              </h1>
              <Badge variant="secondary" className="text-[10px] tabular-nums shrink-0">
                {filteredItems.length}
                {items.length !== filteredItems.length ? ` / ${items.length}` : ""}
              </Badge>
            </div>
            <div className="flex items-center gap-1 md:gap-1.5 shrink-0">
              {creatableProjects.length > 0 && configuredCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => setShowCreateModal(true)}
                  aria-label={t("pullRequests.header.newPr")}
                  className="h-7 text-xs px-2 md:px-2.5"
                >
                  <Plus className="h-3.5 w-3.5 md:mr-1" />
                  <span className="hidden md:inline">
                    {t("pullRequests.header.newPr")}
                  </span>
                </Button>
              )}
              <Button
                type="button"
                variant={mobileToolbarOpen || hasAnyFilter ? "secondary" : "outline"}
                size="icon"
                data-testid="pr-mobile-filters-toggle"
                aria-label={t("pullRequests.header.toggleFiltersAriaLabel")}
                aria-expanded={mobileToolbarOpen}
                onClick={() => setMobileToolbarOpen((v) => !v)}
                className="md:hidden h-7 w-7 relative"
              >
                <Filter className="h-3.5 w-3.5" />
                {hasAnyFilter && (
                  <span
                    aria-hidden="true"
                    className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-primary"
                  />
                )}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() =>
                  setDensity((d) => (d === "comfortable" ? "compact" : "comfortable"))
                }
                aria-label={
                  density === "comfortable"
                    ? t("pullRequests.header.switchToCompactAriaLabel")
                    : t("pullRequests.header.switchToComfortableAriaLabel")
                }
                title={
                  density === "comfortable"
                    ? t("pullRequests.header.compactDensityTitle")
                    : t("pullRequests.header.comfortableDensityTitle")
                }
                className="hidden md:inline-flex h-7 w-7 text-muted-foreground hover:text-foreground"
              >
                {density === "comfortable" ? (
                  <List className="h-3.5 w-3.5" />
                ) : (
                  <Rows2 className="h-3.5 w-3.5" />
                )}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={() => void loadAll(true)}
                disabled={loading}
                aria-label={t("pullRequests.header.refreshAriaLabel")}
                title={t("pullRequests.header.refreshTitle")}
                className="h-7 w-7"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              </Button>
              <span
                role="img"
                aria-label={t("pullRequests.header.keyboardShortcutsAriaLabel")}
                title={t("pullRequests.header.keyboardShortcutsTitle")}
                className="hidden sm:inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground/80 hover:text-foreground hover:bg-accent/50 transition-colors cursor-help"
              >
                <HelpCircle className="h-3.5 w-3.5" />
              </span>
              {onOpenSettings && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={onOpenSettings}
                  aria-label={t("pullRequests.header.settingsAriaLabel")}
                  title={t("pullRequests.header.settingsAriaLabel")}
                  className="h-7 w-7 text-muted-foreground hover:text-foreground"
                >
                  <Settings className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </div>

          {/* Connected Repositories Filter Strip (single-row horizontal scroll + contextual + Link pill) */}
          <RateLimitIndicator
            provider={providerFilter === "all" ? null : providerFilter}
            refreshKey={rateLimitTick}
            onOpenSettings={onOpenSettings}
          />
          {(linkedProjects.length > 0 || unlinkedProjects.length > 0) && (
            <div
              aria-label={t("pullRequests.connectedRepos.ariaLabel")}
              data-testid="pr-connected-repos-strip"
              className={cn(
                mobileToolbarOpen ? "flex" : "hidden md:flex",
                "items-center gap-1.5 text-[11px] min-w-0",
              )}
            >
              {linkedProjects.length > 0 && (
                <div className="flex items-center gap-1.5 overflow-x-auto min-w-0 flex-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  {linkedProjects.map((lp) => {
                    const isActive = projectFilter === lp.projectId;
                    const mono = projectMonogram(lp.projectName);
                    return (
                      <button
                        key={lp.projectId}
                        type="button"
                        onClick={() =>
                          setProjectFilter((cur) =>
                            cur === lp.projectId ? "all" : lp.projectId,
                          )
                        }
                        title={`${lp.projectName} · ${lp.repoPath} (${providerDisplayLabel(lp.provider)})`}
                        className={cn(
                          "shrink-0 inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 transition-colors max-w-[200px]",
                          isActive
                            ? "border-primary bg-primary/12 text-foreground font-medium"
                            : "border-border/80 bg-background/60 text-muted-foreground hover:text-foreground hover:border-border",
                        )}
                      >
                        <span
                          className={cn(
                            "h-3.5 w-3.5 rounded-sm border inline-flex items-center justify-center text-[8px] font-bold shrink-0",
                            mono.colorClass,
                          )}
                        >
                          {mono.initials}
                        </span>
                        <span className="truncate">{lp.projectName}</span>
                        <span className="font-mono text-[10px] opacity-75 tabular-nums">
                          {lp.totalCount ?? lp.prCount}
                          {lp.hasMore && lp.totalCount == null ? "+" : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {unlinkedProjects.length > 0 && (
                <div ref={linkMenuRef} className="relative shrink-0">
                  <button
                    ref={linkTriggerRef}
                    type="button"
                    aria-label={t("pullRequests.connectedRepos.linkRepoAriaLabel")}
                    aria-haspopup="menu"
                    aria-expanded={linkMenuOpen}
                    title={t("pullRequests.connectedRepos.linkRepoTitle", {
                      count: unlinkedProjects.length,
                    })}
                    onClick={() => {
                      setLinkMenuOpen((open) => !open);
                      setLinkMenuSearch("");
                    }}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border border-dashed px-2 py-0.5 text-[11px] transition-colors cursor-pointer",
                      linkMenuOpen
                        ? "border-primary bg-primary/10 text-foreground"
                        : "border-border/80 bg-muted/30 text-muted-foreground hover:text-foreground hover:border-primary/50 hover:bg-primary/5",
                    )}
                  >
                    <Plus className="h-3 w-3 text-primary shrink-0" />
                    <span>{t("pullRequests.connectedRepos.link")}</span>
                    {unlinkedProjects.length > 1 && (
                      <span className="font-mono text-[10px] opacity-75 tabular-nums">
                        {unlinkedProjects.length}
                      </span>
                    )}
                  </button>
                  {linkMenuOpen && (
                    <div
                      role="menu"
                      aria-label={t(
                        "pullRequests.connectedRepos.unlinkedProjectsAriaLabel",
                      )}
                      className="absolute right-0 top-full mt-1.5 z-50 w-64 max-w-[calc(100vw-1.5rem)] rounded-lg border border-border bg-popover p-1.5 shadow-xl text-popover-foreground text-xs"
                    >
                      <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        {t("pullRequests.connectedRepos.linkProjectTitle")}
                      </div>
                      {unlinkedProjects.length > 5 && (
                        <div className="px-1 pb-1.5">
                          <Input
                            value={linkMenuSearch}
                            onChange={(e) => setLinkMenuSearch(e.target.value)}
                            placeholder={t(
                              "pullRequests.connectedRepos.filterProjectsPlaceholder",
                            )}
                            aria-label={t(
                              "pullRequests.connectedRepos.filterUnlinkedAriaLabel",
                            )}
                            className="h-7 text-xs"
                            autoFocus
                          />
                        </div>
                      )}
                      <div className="max-h-60 overflow-y-auto space-y-0.5">
                        {filteredUnlinkedProjects.length === 0 ? (
                          <div className="px-2 py-3 text-center text-[11px] text-muted-foreground">
                            {t("pullRequests.connectedRepos.noMatchingProjects")}
                          </div>
                        ) : (
                          filteredUnlinkedProjects.map((up) => {
                            const mono = projectMonogram(up.projectName);
                            return (
                              <button
                                key={up.projectId}
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  setLinkMenuOpen(false);
                                  setLinkMenuSearch("");
                                  setLinkingProject({
                                    id: up.projectId,
                                    name: up.projectName,
                                    working_dir: up.workingDir,
                                  });
                                }}
                                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                              >
                                <span
                                  className={cn(
                                    "h-4 w-4 rounded-sm border inline-flex items-center justify-center text-[8px] font-bold shrink-0",
                                    mono.colorClass,
                                  )}
                                >
                                  {mono.initials}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="truncate font-medium text-foreground">
                                    {up.projectName}
                                  </div>
                                  {up.workingDir && (
                                    <div className="truncate text-[10px] text-muted-foreground font-mono">
                                      {up.workingDir}
                                    </div>
                                  )}
                                </div>
                                <Link2 className="h-3 w-3 shrink-0 text-primary" />
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Smart Triage Queue Tabs */}
          <div
            role="tablist"
            aria-label={t("pullRequests.queues.ariaLabel")}
            data-testid="pr-queue-tab-strip"
            ref={queueStripRef}
            className={cn(
              "flex items-center gap-1 flex-nowrap overflow-x-auto no-scrollbar md:flex-wrap",
              queueStripOverflow && "helix-scroll-mask-fade-right",
            )}
          >
            {queueTabs.map((tab) => {
              const active = queue === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => handleSelectQueue(tab.id)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border px-2 md:px-2.5 py-1 text-xs transition-colors whitespace-nowrap shrink-0",
                    active
                      ? "border-primary/50 bg-primary/12 text-foreground font-medium shadow-2xs"
                      : "border-transparent bg-muted/40 text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                  )}
                >
                  <span>{tab.label}</span>
                  {tab.count !== null && (
                    <span
                      className={cn(
                        "rounded-full border px-1.5 py-0 text-[10px] font-mono tabular-nums leading-4",
                        tab.badgeTone
                          ? tab.badgeTone
                          : active
                            ? "border-primary/30 bg-primary/10 text-primary"
                            : "border-border/70 bg-background/60 text-muted-foreground",
                      )}
                    >
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Primary Search / Sort / Group / Filter Row */}
          <div
            data-testid="pr-primary-filter-row"
            className={cn(
              mobileToolbarOpen ? "flex" : "hidden md:flex",
              "flex-wrap items-center gap-1.5",
            )}
          >
            <div className="relative flex-1 min-w-[160px]">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-2" />
              <Input
                ref={searchInputRef}
                aria-label={t("pullRequests.filters.searchAriaLabel")}
                placeholder={t("pullRequests.filters.searchPlaceholder")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="h-8 pl-8 pr-7 text-xs"
              />
              {search && (
                <button
                  type="button"
                  aria-label={t("pullRequests.filters.clearSearchAriaLabel")}
                  onClick={() => setSearch("")}
                  className="absolute right-2 top-2 text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="w-36">
              <SearchableConfigSelect
                ariaLabel={t("pullRequests.filters.sortAriaLabel")}
                optionName={t("pullRequests.filters.sortOptionName")}
                value={sortMode}
                onChange={(val) => setSortMode(val as PrSortMode)}
                variant="compact"
                triggerClassName="h-8 text-xs"
                choices={[
                  { value: "triage", name: t("pullRequests.filters.sort.triage") },
                  { value: "updated", name: t("pullRequests.filters.sort.updated") },
                  { value: "newest", name: t("pullRequests.filters.sort.newest") },
                  { value: "oldest", name: t("pullRequests.filters.sort.oldest") },
                  {
                    value: "smallest_diff",
                    name: t("pullRequests.filters.sort.smallestDiff"),
                  },
                  {
                    value: "most_discussed",
                    name: t("pullRequests.filters.sort.mostDiscussed"),
                  },
                ]}
              />
            </div>

            <div className="w-36">
              <SearchableConfigSelect
                ariaLabel={t("pullRequests.filters.groupAriaLabel")}
                optionName={t("pullRequests.filters.groupOptionName")}
                value={groupMode}
                onChange={(val) => setGroupMode(val as GroupMode)}
                variant="compact"
                triggerClassName="h-8 text-xs"
                choices={[
                  { value: "triage", name: t("pullRequests.filters.group.triage") },
                  { value: "flat", name: t("pullRequests.filters.group.flat") },
                  { value: "project", name: t("pullRequests.filters.group.project") },
                  { value: "author", name: t("pullRequests.filters.group.author") },
                  { value: "provider", name: t("pullRequests.filters.group.provider") },
                ]}
              />
            </div>

            <PrFilterPresetsMenu
              mode="inbox"
              presets={presets}
              activePresetId={activePresetId}
              currentFilters={currentFilterState}
              projectNameById={projectNameById}
              disabled={!preferencesLoaded}
              onApplyPreset={handleApplyPreset}
              onCreatePreset={handleCreatePreset}
              onUpdatePreset={handleUpdatePreset}
              onDeletePreset={handleDeletePreset}
            />

            <Button
              type="button"
              variant={showMoreFilters || activeFacetCount > 0 ? "secondary" : "outline"}
              size="sm"
              onClick={() => setShowMoreFilters((v) => !v)}
              aria-expanded={showMoreFilters}
              className="h-8 text-xs px-2.5 gap-1"
            >
              <Filter className="h-3 w-3" />
              <span>{t("pullRequests.filters.filtersButton")}</span>
              {activeFacetCount > 0 && (
                <Badge variant="default" className="text-[10px] px-1 py-0 h-4 min-w-4 justify-center">
                  {activeFacetCount}
                </Badge>
              )}
            </Button>

            <Button
              type="button"
              variant={hasAnyFilter ? "outline" : "ghost"}
              size="sm"
              disabled={!hasAnyFilter}
              onClick={resetAllFilters}
              className={cn(
                "h-8 text-xs px-2.5 gap-1.5",
                hasAnyFilter
                  ? "border-amber-500/40 bg-amber-500/10 text-foreground hover:bg-amber-500/20"
                  : "text-muted-foreground",
              )}
            >
              <FilterX className="h-3.5 w-3.5" />
              <span>{t("pullRequests.filters.clearFilters")}</span>
            </Button>
          </div>

          {/* Expandable Multi-Facet Filter Bar */}
          {showMoreFilters && (
            <div
              className={cn(
                mobileToolbarOpen ? "flex" : "hidden md:flex",
                "flex-wrap items-center gap-1.5 pt-1 border-t border-border/60",
              )}
            >
              <div className="w-28">
                <SearchableConfigSelect
                  ariaLabel={t("pullRequests.filters.stateAriaLabel")}
                  optionName={t("pullRequests.filters.stateOptionName")}
                  value={stateFilter}
                  onChange={(val) => {
                    const next = val as "open" | "merged" | "closed" | "all";
                    setStateFilter(next);
                    if (next === "merged") setQueue("merged");
                    else if (queue === "merged") setQueue("all");
                  }}
                  variant="compact"
                  triggerClassName="h-7 text-xs"
                  choices={[
                    { value: "open", name: t("pullRequests.filters.states.open") },
                    { value: "merged", name: t("pullRequests.filters.states.merged") },
                    { value: "closed", name: t("pullRequests.filters.states.closed") },
                    { value: "all", name: t("pullRequests.filters.states.all") },
                  ]}
                />
              </div>
              <div className="w-36">
                <SearchableConfigSelect
                  ariaLabel={t("pullRequests.filters.projectAriaLabel")}
                  optionName={t("pullRequests.filters.projectOptionName")}
                  value={projectFilter}
                  onChange={(val) => setProjectFilter(val)}
                  variant="compact"
                  triggerClassName="h-7 text-xs"
                  choices={projectChoices}
                />
              </div>
              <div className="w-32">
                <SearchableConfigSelect
                  ariaLabel={t("pullRequests.filters.providerAriaLabel")}
                  optionName={t("pullRequests.filters.providerOptionName")}
                  value={providerFilter}
                  onChange={(val) =>
                    setProviderFilter(val as "all" | SourceControlProviderKind)
                  }
                  variant="compact"
                  triggerClassName="h-7 text-xs"
                  choices={[
                    { value: "all", name: t("pullRequests.filters.allProviders") },
                    { value: "github", name: "GitHub" },
                    { value: "gitlab", name: "GitLab" },
                    { value: "azure_devops", name: "Azure DevOps" },
                  ]}
                />
              </div>
              <div className="w-28">
                <SearchableConfigSelect
                  ariaLabel={t("pullRequests.filters.ciAriaLabel")}
                  optionName={t("pullRequests.filters.ciOptionName")}
                  value={ciFilter}
                  onChange={(val) => setCiFilter(val as CiFilter)}
                  variant="compact"
                  triggerClassName="h-7 text-xs"
                  choices={[
                    { value: "all", name: t("pullRequests.filters.ci.all") },
                    { value: "failing", name: t("pullRequests.filters.ci.failing") },
                    { value: "pending", name: t("pullRequests.filters.ci.pending") },
                    { value: "passing", name: t("pullRequests.filters.ci.passing") },
                  ]}
                />
              </div>
              <div className="w-36">
                <SearchableConfigSelect
                  ariaLabel={t("pullRequests.filters.reviewAriaLabel")}
                  optionName={t("pullRequests.filters.reviewOptionName")}
                  value={reviewFilter}
                  onChange={(val) => setReviewFilter(val as ReviewFilter)}
                  variant="compact"
                  triggerClassName="h-7 text-xs"
                  choices={[
                    { value: "all", name: t("pullRequests.filters.review.all") },
                    {
                      value: "approved",
                      name: t("pullRequests.filters.review.approved"),
                    },
                    {
                      value: "changes_requested",
                      name: t("pullRequests.filters.review.changesRequested"),
                    },
                    {
                      value: "pending",
                      name: t("pullRequests.filters.review.pending"),
                    },
                  ]}
                />
              </div>
              {authorChoices.length > 1 && (
                <div className="w-36">
                  <SearchableConfigSelect
                    ariaLabel={t("pullRequests.filters.authorAriaLabel")}
                    optionName={t("pullRequests.filters.authorOptionName")}
                    value={authorFilter}
                    onChange={setAuthorFilter}
                    variant="compact"
                    triggerClassName="h-7 text-xs"
                    choices={authorChoices}
                  />
                </div>
              )}
              {labelChoices.length > 1 && (
                <div className="w-32">
                  <SearchableConfigSelect
                    ariaLabel={t("pullRequests.filters.labelAriaLabel")}
                    optionName={t("pullRequests.filters.labelOptionName")}
                    value={labelFilter}
                    onChange={setLabelFilter}
                    variant="compact"
                    triggerClassName="h-7 text-xs"
                    choices={labelChoices}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* PR List Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-2.5 md:p-4 space-y-2.5 md:space-y-3">
          {fatalError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
              {fatalError}
            </div>
          )}

          {errors.length > 0 && (
            <div
              role="status"
              className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-foreground space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  {t("pullRequests.states.someProjectsFailed", {
                    count: errors.length,
                  })}
                </span>
                {onOpenSettings && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onOpenSettings}
                    className="h-6 text-[11px] px-2"
                  >
                    {t("pullRequests.states.settingsButton")}
                  </Button>
                )}
              </div>
              <ul className="space-y-0.5 text-[11px] text-muted-foreground pl-5 list-disc">
                {errors.map((err) => (
                  <li key={err.projectId}>
                    <span className="font-medium text-foreground">{err.projectName}</span> (
                    {providerDisplayLabel(err.provider)}): {err.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(!preferencesLoaded || loading) && items.length === 0 ? (
            <div className="flex items-center gap-2 py-12 justify-center text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t("pullRequests.states.loading")}
            </div>
          ) : configuredCount === 0 && !fatalError ? (
            <div className="rounded-xl border border-dashed border-border bg-card/30 p-6 text-center text-xs text-muted-foreground space-y-4 max-w-lg mx-auto">
              <div className="space-y-1.5">
                <GitPullRequest className="h-7 w-7 mx-auto text-primary/70" />
                <div className="text-sm font-medium text-foreground">
                  {t("pullRequests.states.emptyUnconfiguredTitle")}
                </div>
                <p className="text-xs text-muted-foreground">
                  {t("pullRequests.states.emptyUnconfiguredDescription")}
                </p>
              </div>
              {fallbackUnlinkedProjects.length > 0 && (
                <div className="space-y-1.5 text-left">
                  <div className="text-[11px] font-medium text-foreground">
                    {t("pullRequests.states.yourProjects")}
                  </div>
                  <div className="divide-y divide-border/60 rounded-lg border border-border bg-background/80 overflow-hidden">
                    {fallbackUnlinkedProjects.slice(0, 6).map((up) => (
                      <div
                        key={up.projectId}
                        className="flex items-center justify-between gap-2 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium text-foreground truncate">
                            {up.projectName}
                          </div>
                          {up.workingDir && (
                            <div className="text-[10px] font-mono text-muted-foreground truncate">
                              {up.workingDir}
                            </div>
                          )}
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() =>
                            setLinkingProject({
                              id: up.projectId,
                              name: up.projectName,
                              working_dir: up.workingDir,
                            })
                          }
                          className="h-7 text-xs shrink-0"
                        >
                          <Link2 className="h-3 w-3 mr-1" />
                          {t("pullRequests.states.linkRepo")}
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {onOpenSettings && (
                <Button type="button" variant="outline" size="sm" onClick={onOpenSettings}>
                  {t("pullRequests.states.configureSourceControl")}
                </Button>
              )}
            </div>
          ) : filteredItems.length === 0 && !fatalError ? (
            <div className="rounded-xl border border-dashed border-border bg-card/20 p-8 text-center text-xs text-muted-foreground space-y-2.5">
              <GitPullRequest className="h-6 w-6 mx-auto opacity-50" />
              <div className="text-foreground font-medium">
                {queue === "needs_action"
                  ? t("pullRequests.states.emptyNeedsAction")
                  : queue === "ready_to_merge"
                    ? t("pullRequests.states.emptyReadyToMerge")
                    : t("pullRequests.states.emptyFiltered")}
              </div>
              {hasAnyFilter && (
                <Button type="button" variant="outline" size="sm" onClick={resetAllFilters}>
                  <FilterX className="h-3.5 w-3.5 mr-1" />
                  {t("pullRequests.filters.clearFilters")}
                </Button>
              )}
            </div>
          ) : (
            <div className="space-y-3.5">
              {groupedSections.map((section) => {
                const isCollapsed = Boolean(section.label && collapsedSections[section.key]);
                return (
                  <div key={section.key} className="space-y-1.5">
                    {section.label && (
                      <button
                        type="button"
                        onClick={() =>
                          setCollapsedSections((prev) => ({
                            ...prev,
                            [section.key]: !prev[section.key],
                          }))
                        }
                        className="w-full flex items-center justify-between gap-2 px-1 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground transition-colors"
                      >
                        <span className="inline-flex items-center gap-1.5">
                          {isCollapsed ? (
                            <ChevronRight className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" />
                          )}
                          <span className={section.toneClass}>{section.label}</span>
                        </span>
                        <Badge variant="secondary" className="text-[10px] py-0 tabular-nums">
                          {section.items.length}
                        </Badge>
                      </button>
                    )}

                    {!isCollapsed && (
                      <div className="divide-y divide-border/60 rounded-xl border border-border bg-card/40 overflow-hidden">
                        {section.items.map((item) => {
                          const key = prItemKey(item);
                          const isSelected = selectedKey === key;
                          const pr = item.pr;
                          const mono = projectMonogram(item.projectName);
                          const updated = formatRelativeTime(pr.updatedAt);
                          const blockers = getPrBlockers(pr).filter(
                            (cue) =>
                              cue.key !== "checks_failing" &&
                              cue.key !== "checks_pending",
                          );
                          const stale = isPrStale(pr);
                          const sessionCount =
                            item.linkedSessionCount ?? pr.linkedSessionCount ?? 0;
                          const isCompact = density === "compact";

                          return (
                            <div
                              key={key}
                              ref={(el) => {
                                rowRefs.current[key] = el;
                              }}
                              onClick={() => setSelectedKey(key)}
                              onDoubleClick={() =>
                                onOpenPullRequestTab?.({
                                  projectId: item.projectId,
                                  projectName: item.projectName,
                                  repoPath: item.repoPath,
                                  pr,
                                })
                              }
                              role="button"
                              tabIndex={0}
                              aria-current={isSelected ? "true" : undefined}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  setSelectedKey(key);
                                }
                              }}
                              className={cn(
                                "group w-full text-left transition-colors flex items-start justify-between gap-2.5 cursor-pointer",
                                isCompact ? "px-3 py-2" : "px-3.5 py-3",
                                isSelected
                                  ? "bg-primary/10 border-l-2 border-l-primary"
                                  : "hover:bg-muted/40",
                              )}
                            >
                              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                                <PrStateIcon
                                  state={pr.state}
                                  isDraft={pr.isDraft}
                                  className="h-4 w-4 mt-0.5"
                                />
                                <div className="min-w-0 flex-1 space-y-1">
                                  {/* Top context row */}
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span
                                      className={cn(
                                        "h-4 w-4 rounded border inline-flex items-center justify-center text-[8px] font-bold shrink-0",
                                        mono.colorClass,
                                      )}
                                      title={`${item.projectName} (${item.repoPath})`}
                                    >
                                      {mono.initials}
                                    </span>
                                    <span className="text-[11px] font-medium text-muted-foreground truncate max-w-[140px]">
                                      {item.projectName}
                                    </span>
                                    <span className="font-mono text-[11px] text-muted-foreground">
                                      #{pr.number}
                                    </span>
                                    {!isCompact && (
                                      <Badge
                                        variant="secondary"
                                        className="text-[9px] px-1.5 py-0 font-normal"
                                      >
                                        {providerDisplayLabel(pr.provider)}
                                      </Badge>
                                    )}
                                    {pr.isAuthoredByViewer && (
                                      <Badge
                                        variant="outline"
                                        className="text-[9px] px-1.5 py-0 border-primary/30 text-primary"
                                      >
                                        {t("pullRequests.row.yours")}
                                      </Badge>
                                    )}
                                  </div>

                                  {/* PR Title */}
                                  <div
                                    className={cn(
                                      "font-medium text-foreground truncate",
                                      isCompact ? "text-xs" : "text-sm",
                                    )}
                                  >
                                    {pr.title}
                                  </div>

                                  {/* Multi-signal Done / To-Do status pills */}
                                  {(blockers.length > 0 || stale || sessionCount > 0) && (
                                    <div className="flex items-center gap-1 flex-wrap">
                                      {blockers.slice(0, 4).map((cue) => (
                                        <span
                                          key={cue.key ?? cue.label}
                                          title={cue.title}
                                          className={cn(
                                            "inline-flex items-center rounded-full border px-1.5 py-0 text-[10px] font-medium leading-4",
                                            actionCueClass(cue.tone),
                                          )}
                                        >
                                          {cue.label}
                                        </span>
                                      ))}
                                      {stale && (
                                        <span
                                          title={t("pullRequests.row.staleTitle")}
                                          className="inline-flex items-center gap-0.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-1.5 py-0 text-[10px] font-medium text-amber-700 dark:text-amber-400 leading-4"
                                        >
                                          <Clock className="h-2.5 w-2.5" />
                                          {t("pullRequests.row.stale")}
                                        </span>
                                      )}
                                      {sessionCount > 0 && (
                                        <span
                                          title={t(
                                            "pullRequests.row.linkedSessionsTitle",
                                            { count: sessionCount },
                                          )}
                                          className="inline-flex items-center gap-1 rounded-full border border-primary/35 bg-primary/10 px-1.5 py-0 text-[10px] font-medium text-primary leading-4"
                                        >
                                          <Sparkles className="h-2.5 w-2.5" />
                                          {t("pullRequests.row.linkedSessions", {
                                            count: sessionCount,
                                          })}
                                        </span>
                                      )}
                                    </div>
                                  )}

                                  {/* Branch & author */}
                                  <div className="text-[11px] text-muted-foreground flex items-center gap-2 min-w-0">
                                    <span
                                      title={`${formatForkBranchLabel(
                                        pr.headBranch,
                                        pr.headRepoFullName,
                                        item.repoPath,
                                      )} → ${pr.baseBranch}`}
                                      className={cn(
                                        "font-mono break-words",
                                        selectedItem
                                          ? "max-w-[240px]"
                                          : "max-w-[380px] md:max-w-[480px] xl:max-w-[600px]",
                                      )}
                                    >
                                      {formatForkBranchLabel(
                                        pr.headBranch,
                                        pr.headRepoFullName,
                                        item.repoPath,
                                      )}{" "}
                                      → {pr.baseBranch}
                                    </span>
                                    {pr.author && (
                                      <span className="truncate max-w-[140px] shrink-0">
                                        • {pr.author.displayName || pr.author.login}
                                      </span>
                                    )}
                                    {/* Inline metrics on narrow screens or split preview */}
                                    <span
                                      className={cn(
                                        "items-center gap-2 shrink-0",
                                        selectedItem ? "inline-flex" : "inline-flex sm:hidden",
                                      )}
                                    >
                                      {updated && <span className="tabular-nums">• {updated}</span>}
                                      <PrChecksSummaryBadge pr={pr} />
                                      <PrDiffStat
                                        additions={pr.additions}
                                        deletions={pr.deletions}
                                        changedFiles={pr.changedFiles}
                                      />
                                      {(pr.commentCount ?? 0) > 0 && (
                                        <span
                                          title={t("pullRequests.row.commentsTitle", {
                                            count: pr.commentCount,
                                          })}
                                          className="inline-flex items-center gap-0.5 text-[10px] tabular-nums"
                                        >
                                          <MessageSquare className="h-2.5 w-2.5" />
                                          {pr.commentCount}
                                        </span>
                                      )}
                                    </span>
                                  </div>

                                  {!isCompact && pr.labels.length > 0 && (
                                    <div className="flex items-center gap-1 flex-wrap pt-0.5">
                                      {pr.labels.slice(0, 4).map((l) => (
                                        <PrLabelPill key={l.name} label={l} />
                                      ))}
                                      {pr.labels.length > 4 && (
                                        <span className="text-[10px] text-muted-foreground">
                                          +{pr.labels.length - 4}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0 self-center">
                                {!selectedItem && (
                                  <div className="hidden sm:flex items-center gap-2.5 text-[11px] text-muted-foreground tabular-nums">
                                    <span className="min-w-[5.5rem] inline-flex justify-end">
                                      <PrDiffStat
                                        additions={pr.additions}
                                        deletions={pr.deletions}
                                        changedFiles={pr.changedFiles}
                                      />
                                    </span>
                                    <span className="min-w-[3.25rem] inline-flex justify-end">
                                      <PrChecksSummaryBadge pr={pr} />
                                    </span>
                                    <span className="min-w-[2rem] inline-flex justify-end">
                                      {(pr.commentCount ?? 0) > 0 && (
                                        <span
                                          title={t("pullRequests.row.commentsTitle", {
                                            count: pr.commentCount,
                                          })}
                                          className="inline-flex items-center gap-0.5 text-[10px] tabular-nums"
                                        >
                                          <MessageSquare className="h-2.5 w-2.5" />
                                          {pr.commentCount}
                                        </span>
                                      )}
                                    </span>
                                    <span className="tabular-nums min-w-[2.25rem] text-right">
                                      {updated}
                                    </span>
                                  </div>
                                )}
                                {onOpenPullRequestTab && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    aria-label={t(
                                      "pullRequests.row.openInTabAriaLabel",
                                      { number: pr.number },
                                    )}
                                    title={t("pullRequests.row.openInTabTitle")}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onOpenPullRequestTab({
                                        projectId: item.projectId,
                                        projectName: item.projectName,
                                        repoPath: item.repoPath,
                                        pr,
                                      });
                                    }}
                                    className="h-6 w-6 text-muted-foreground hover:text-foreground opacity-75 group-hover:opacity-100"
                                  >
                                    <ArrowUpRight className="h-3.5 w-3.5" />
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

              {/* Pagination Load More Footer */}
              {projectsWithMore.length > 0 && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-card/30 px-3.5 py-2.5 text-xs">
                  <span className="text-muted-foreground">
                    {t("pullRequests.pagination.moreAvailablePrefix")}{" "}
                    <strong className="font-medium text-foreground">
                      {t("pullRequests.pagination.repositoryCount", {
                        count: projectsWithMore.length,
                      })}
                    </strong>
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={loadingMore}
                    onClick={() => void handleLoadMore()}
                    className="h-7 text-xs"
                  >
                    {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />}
                    {t("pullRequests.pagination.loadMore")}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right pane: master-detail split preview */}
      {selectedItem && (
        <div className="flex-1 min-w-0 min-h-0 overflow-hidden bg-background">
          <PullRequestDetailView
            fullHeight
            projectId={selectedItem.projectId}
            projectName={selectedItem.projectName}
            repoPath={selectedItem.repoPath}
            prNumber={selectedItem.pr.number}
            onBack={() => setSelectedKey(null)}
            backLabel={t("pullRequests.preview.closePreview")}
            onOpenInTab={
              onOpenPullRequestTab
                ? (summary) =>
                    onOpenPullRequestTab({
                      projectId: selectedItem.projectId,
                      projectName: selectedItem.projectName,
                      repoPath: selectedItem.repoPath,
                      pr: summary,
                    })
                : undefined
            }
            onOpenProject={onOpenProject}
            onSessionCreated={onSessionCreated}
            onPrUpdated={() => void loadAll()}
          />
        </div>
      )}

      {/* Modals (portaled z-[60] < z-[100]) */}
      {showCreateModal && creatableProjects.length > 0 && (
        <CreatePullRequestModal
          projects={creatableProjects}
          initialProjectId={projectFilter !== "all" ? projectFilter : undefined}
          onClose={() => setShowCreateModal(false)}
          onCreated={(pid, created) => {
            setShowCreateModal(false);
            void loadAll();
            const proj =
              linkedProjects.find((lp) => lp.projectId === pid) ??
              projects.find((p) => p.id === pid);
            onOpenPullRequestTab?.({
              projectId: pid,
              projectName:
                proj && "projectName" in proj
                  ? proj.projectName
                  : proj && "name" in proj
                    ? proj.name
                    : t("pullRequests.preview.fallbackProjectName"),
              repoPath: proj && "repoPath" in proj ? proj.repoPath : undefined,
              pr: created,
            });
          }}
        />
      )}

      {linkingProject && (
        <LinkRepositoryModal
          project={linkingProject}
          onClose={() => setLinkingProject(null)}
          onSaved={() => {
            setLinkingProject(null);
            void loadAll();
          }}
        />
      )}
    </div>
  );
}
