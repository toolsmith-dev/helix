import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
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
  X,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  IssueFilterDensity,
  IssueFilterPreset,
  IssueFilterQueue,
  IssueFilterSortMode,
  IssueFilterState,
  IssueFilterStateValue,
  IssueLinkedPullRequest,
  IssueSummary,
  ProjectSourceControl,
} from "../../types";
import {
  createIssueFilterPreset,
  deleteIssueFilterPreset,
  getIssueViewState,
  listIssueFilterPresets,
  listIssues,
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
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { cn } from "../../lib/utils";
import IssueDetailView from "./IssueDetailView";
import IssueFilterPresetsMenu from "./IssueFilterPresetsMenu";
import QueueIssueTaskModal, {
  type QueueIssueTaskTarget,
} from "./QueueIssueTaskModal";
import RateLimitIndicator from "./RateLimitIndicator";
import { notifySessionSourceControlLinksChanged } from "./SessionSourceControlChips";
import {
  DEFAULT_ISSUE_FILTER_STATE,
  clearIssueFilters,
  hasActiveIssueFilters,
  projectIssueViewScope,
  sanitizeIssueFilterState,
} from "./issueFilterPresets";
import {
  CreateIssueModal,
  ISSUE_SMART_QUEUES,
  IssueLabelPill,
  IssueStateIcon,
  compareIssueSummaries,
  formatIssueDraftPrompt,
  issueStateBadgeClass,
  matchesIssueFacets,
  matchesIssueQueue,
  type IssueSmartQueueId,
} from "./issueUi";

export interface IssuesPanelProps {
  projectId: string;
  projectName?: string;
  binding: ProjectSourceControl | null;
  onOpenSettings?: () => void;
  onSessionCreated?: (sessionId: string) => void;
  onSendToPlanner?: (prefill: CaptainPlanPrefill) => void | Promise<void>;
  onTaskQueued?: (taskId: string) => void;
  onOpenIssueTab?: (issue: IssueSummary) => void;
  onOpenLinkedPr?: (pr: IssueLinkedPullRequest, issue: IssueSummary) => void;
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

export default function IssuesPanel({
  projectId,
  projectName,
  binding,
  onOpenSettings,
  onSessionCreated,
  onSendToPlanner,
  onTaskQueued,
  onOpenIssueTab,
  onOpenLinkedPr,
}: IssuesPanelProps) {
  const scopeKey = projectIssueViewScope(projectId);
  const isAdo = binding?.provider === "azure_devops";

  const [items, setItems] = useState<IssueSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rateLimitTick, setRateLimitTick] = useState(0);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // Shared filter/preset state
  const [queue, setQueue] = useState<IssueFilterQueue>(
    DEFAULT_ISSUE_FILTER_STATE.queue,
  );
  const [stateFilter, setStateFilter] = useState<IssueFilterStateValue>(
    DEFAULT_ISSUE_FILTER_STATE.stateFilter,
  );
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
  const [density, setDensity] = useState<IssueFilterDensity>(
    DEFAULT_ISSUE_FILTER_STATE.density,
  );
  const [showMoreFilters, setShowMoreFilters] = useState(false);

  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [presets, setPresets] = useState<IssueFilterPreset[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [openDetailKey, setOpenDetailKey] = useState<string | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [queueTaskTarget, setQueueTaskTarget] =
    useState<QueueIssueTaskTarget | null>(null);
  const [busyRowKey, setBusyRowKey] = useState<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const lastSavedSnapshotRef = useRef<string | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const currentFilterState = useMemo<IssueFilterState>(
    () => ({
      queue,
      stateFilter,
      projectFilter: projectId,
      providerFilter: "all",
      assigneeFilter,
      authorFilter,
      labelFilter,
      typeFilter,
      search,
      sortMode,
      groupMode: "flat",
      density,
    }),
    [
      queue,
      stateFilter,
      projectId,
      assigneeFilter,
      authorFilter,
      labelFilter,
      typeFilter,
      search,
      sortMode,
      density,
    ],
  );

  const applyFilterState = useCallback((next: IssueFilterState) => {
    setQueue(next.queue);
    setStateFilter(next.stateFilter);
    setAssigneeFilter(next.assigneeFilter);
    setAuthorFilter(next.authorFilter);
    setLabelFilter(next.labelFilter);
    setTypeFilter(next.typeFilter);
    setSearch(next.search);
    setSortMode(next.sortMode);
    setDensity(next.density);
  }, []);

  // Hydrate remembered view state & presets for this project scope
  useEffect(() => {
    let cancelled = false;
    setPreferencesLoaded(false);
    void (async () => {
      const [viewState, loadedPresets] = await Promise.all([
        typeof getIssueViewState === "function"
          ? getIssueViewState(scopeKey).catch(() => null)
          : Promise.resolve(null),
        typeof listIssueFilterPresets === "function"
          ? listIssueFilterPresets().catch(() => [] as IssueFilterPreset[])
          : Promise.resolve([] as IssueFilterPreset[]),
      ]);
      if (cancelled) return;

      const hydratedFilters = viewState
        ? sanitizeIssueFilterState(viewState.filters)
        : { ...DEFAULT_ISSUE_FILTER_STATE };
      const hydratedActivePresetId =
        viewState?.activePresetId &&
        loadedPresets.some((p) => p.id === viewState.activePresetId)
          ? viewState.activePresetId
          : null;

      setPresets(loadedPresets);
      applyFilterState(hydratedFilters);
      setActivePresetId(hydratedActivePresetId);
      lastSavedSnapshotRef.current = JSON.stringify({
        scopeKey,
        filters: hydratedFilters,
        activePresetId: hydratedActivePresetId,
      });
      setPreferencesLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [scopeKey, applyFilterState]);

  // Debounced auto-save
  useEffect(() => {
    if (!preferencesLoaded || typeof saveIssueViewState !== "function") return;
    const payload = {
      scopeKey,
      filters: currentFilterState,
      activePresetId,
    };
    const serialized = JSON.stringify(payload);
    if (serialized === lastSavedSnapshotRef.current) return;

    if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      lastSavedSnapshotRef.current = serialized;
      void Promise.resolve(
        saveIssueViewState(scopeKey, currentFilterState, activePresetId),
      ).catch(() => {});
    }, 300);

    return () => {
      if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
    };
  }, [preferencesLoaded, scopeKey, currentFilterState, activePresetId]);

  const backendStateParam = useMemo<"open" | "closed" | "all">(() => {
    if (queue === "closed" || stateFilter === "closed") return "closed";
    if (queue === "all" || stateFilter === "all") return "all";
    return "open";
  }, [queue, stateFilter]);

  const loadList = useCallback(
    async (forceRefresh = false) => {
      setLoading(true);
      setError(null);
      try {
        const filter = {
          state: backendStateParam,
          involvement: "all" as const,
          limit: 40,
        };
        const page = forceRefresh
          ? await listIssues(projectId, filter, true)
          : await listIssues(projectId, filter);
        setItems(page.items);
      } catch (err) {
        setError(String(err));
      } finally {
        setLoading(false);
        setRateLimitTick((t) => t + 1);
      }
    },
    [projectId, backendStateParam],
  );

  useEffect(() => {
    if (!preferencesLoaded) return;
    void loadList();
  }, [preferencesLoaded, loadList]);

  const assigneeChoices = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of items) {
      for (const a of issue.assignees) {
        if (a.login && !map.has(a.login)) {
          map.set(a.login, a.displayName ? `${a.displayName} (${a.login})` : a.login);
        }
      }
    }
    return [
      { value: "all", name: "All assignees" },
      { value: "me", name: "Assigned to me" },
      { value: "unassigned", name: "Unassigned" },
      ...Array.from(map.entries())
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([value, name]) => ({ value, name })),
    ];
  }, [items]);

  const authorChoices = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of items) {
      const a = issue.author;
      if (a?.login && !map.has(a.login)) {
        map.set(a.login, a.displayName ? `${a.displayName} (${a.login})` : a.login);
      }
    }
    return [
      { value: "all", name: "All authors" },
      ...Array.from(map.entries())
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([value, name]) => ({ value, name })),
    ];
  }, [items]);

  const labelChoices = useMemo(() => {
    const set = new Set<string>();
    for (const issue of items) {
      for (const l of issue.labels) {
        if (l.name) set.add(l.name);
      }
    }
    return [
      { value: "all", name: "All labels" },
      ...Array.from(set)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ value: name, name })),
    ];
  }, [items]);

  const typeChoices = useMemo(() => {
    const set = new Set<string>();
    for (const issue of items) {
      if (issue.workItemType) set.add(issue.workItemType);
    }
    return [
      { value: "all", name: "All types" },
      ...Array.from(set)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ value: name, name })),
    ];
  }, [items]);

  const queueCounts = useMemo(() => {
    const counts: Record<IssueSmartQueueId, number> = {
      assigned_to_me: 0,
      unassigned: 0,
      in_progress: 0,
      all_open: 0,
      closed: 0,
    };
    for (const issue of items) {
      for (const q of ISSUE_SMART_QUEUES) {
        if (matchesIssueQueue(issue, q.id)) counts[q.id] += 1;
      }
    }
    return counts;
  }, [items]);

  const filteredItems = useMemo(() => {
    return items
      .filter((issue) => matchesIssueFacets(issue, currentFilterState))
      .sort((a, b) => compareIssueSummaries(a, b, sortMode));
  }, [items, currentFilterState, sortMode]);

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

  const handleRowStartChat = async (issue: IssueSummary) => {
    setBusyRowKey(issue.key);
    try {
      const session = await startSessionFromIssue(projectId, issue.key, false);
      setSessionDraft(session.id, formatIssueDraftPrompt(issue));
      notifySessionSourceControlLinksChanged(session.id);
      onSessionCreated?.(session.id);
    } catch (err) {
      setToastMessage(`Failed to start chat: ${String(err)}`);
    } finally {
      setBusyRowKey(null);
    }
  };

  const handleRowQueueTask = (issue: IssueSummary) => {
    setQueueTaskTarget({
      projectId,
      projectName,
      issueKey: issue.key,
      displayKey: issue.displayKey,
      title: issue.title,
    });
  };

  const handleRowSendToPlanner = (issue: IssueSummary) => {
    if (!onSendToPlanner) return;
    void onSendToPlanner(
      buildIssuePlanPrefill({
        projectId,
        issue,
        repository: binding?.issueScope || binding?.repoPath || undefined,
        projectName,
      }),
    );
  };

  // Keyboard shortcuts when viewing the list
  useEffect(() => {
    if (openDetailKey !== null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector('[role="dialog"]')) return;

      if (e.key === "Escape") {
        if (document.activeElement === searchInputRef.current) {
          searchInputRef.current?.blur();
          return;
        }
        if (selectedKey) setSelectedKey(null);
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
        void loadList(true);
        return;
      }
      if (e.key === "j" || e.key === "k") {
        if (filteredItems.length === 0) return;
        e.preventDefault();
        const curIdx = selectedKey
          ? filteredItems.findIndex((i) => i.key === selectedKey)
          : -1;
        const nextIdx =
          e.key === "j"
            ? Math.min(filteredItems.length - 1, curIdx + 1)
            : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
        const next = filteredItems[nextIdx];
        if (next) setSelectedKey(next.key);
        return;
      }
      if (e.key === "Enter" && selectedKey) {
        e.preventDefault();
        setOpenDetailKey(selectedKey);
        return;
      }
      if (e.key === "o" && selectedKey) {
        const issue = filteredItems.find((i) => i.key === selectedKey);
        if (issue?.url) {
          e.preventDefault();
          if (isLocalBackend()) {
            void openUrl(issue.url).catch(() => {
              window.open(issue.url, "_blank", "noopener,noreferrer");
            });
          } else {
            window.open(issue.url, "_blank", "noopener,noreferrer");
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openDetailKey, filteredItems, selectedKey, loadList]);

  if (openDetailKey !== null) {
    return (
      <IssueDetailView
        projectId={projectId}
        projectName={projectName}
        issueScope={binding?.issueScope}
        issueKey={openDetailKey}
        onBack={() => setOpenDetailKey(null)}
        backLabel={`All ${isAdo ? "Work Items" : "Issues"}`}
        onOpenInTab={onOpenIssueTab}
        onOpenSettings={onOpenSettings}
        onSendToPlanner={onSendToPlanner}
        onSessionCreated={onSessionCreated}
        onTaskQueued={onTaskQueued}
        onOpenLinkedPr={onOpenLinkedPr}
        onIssueUpdated={(detail) => {
          setItems((prev) =>
            prev.map((it) =>
              it.key === detail.summary.key ? detail.summary : it,
            ),
          );
        }}
      />
    );
  }

  const filtersActive = hasActiveIssueFilters(currentFilterState, "project");

  return (
    <div className="space-y-3">
      {/* 5 Smart Triage Queues */}
      <div
        role="tablist"
        aria-label="Project issue triage queues"
        className="flex items-center gap-1.5 flex-wrap"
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
              title={q.description}
              onClick={() => handleSelectQueue(q.id)}
              className={cn(
                "inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md text-xs font-medium transition-colors cursor-pointer",
                active
                  ? "bg-primary/15 text-primary border border-primary/35"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/70 border border-transparent",
              )}
            >
              <span>{q.label}</span>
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

      {/* Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-2.5" />
            <Input
              ref={searchInputRef}
              placeholder={isAdo ? "Search work items… (/)" : "Filter issues… (/)"}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-8 pl-8 text-xs w-48"
            />
          </div>

          <div className="w-36">
            <SearchableConfigSelect
              ariaLabel="Sort issues"
              optionName="Sort"
              value={sortMode}
              onChange={(val) => setSortMode(val as IssueFilterSortMode)}
              variant="compact"
              triggerClassName="h-8 text-xs"
              choices={[
                { value: "triage", name: "Sort: Triage" },
                { value: "updated", name: "Recently updated" },
                { value: "newest", name: "Newest" },
                { value: "oldest", name: "Oldest" },
                { value: "most_discussed", name: "Most discussed" },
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
            Filters
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={
              density === "compact"
                ? "Switch to comfortable density"
                : "Switch to compact density"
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
              Clear
            </Button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <IssueFilterPresetsMenu
            mode="project"
            presets={presets}
            activePresetId={activePresetId}
            currentFilters={currentFilterState}
            onApplyPreset={(preset) => {
              applyFilterState(sanitizeIssueFilterState(preset.filters));
              setActivePresetId(preset.id);
            }}
            onCreatePreset={async (name, filters) => {
              const created = await createIssueFilterPreset(name, filters);
              setPresets((prev) =>
                [...prev, created].sort((a, b) => a.name.localeCompare(b.name)),
              );
              setActivePresetId(created.id);
              return created;
            }}
            onUpdatePreset={async (id, name, filters) => {
              const updated = await updateIssueFilterPreset(id, name, filters);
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

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadList(true)}
            disabled={loading}
            aria-label="Refresh issues"
            title="Refresh issues (r)"
            className="h-8 px-2.5"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", loading && "animate-spin")}
            />
          </Button>

          <Button
            type="button"
            size="sm"
            onClick={() => setShowCreateModal(true)}
            className="h-8 px-2.5 text-xs"
          >
            <Plus className="h-3.5 w-3.5 mr-1" />
            New {isAdo ? "Work Item" : "Issue"}
          </Button>
        </div>
      </div>

      {/* Multi-facet Secondary Filters */}
      {showMoreFilters && (
        <div className="flex items-center gap-2 flex-wrap pt-1 border-t border-border/50">
          <div className="w-32">
            <SearchableConfigSelect
              ariaLabel="Issue state filter"
              optionName="State"
              value={stateFilter}
              onChange={(val) => setStateFilter(val as IssueFilterStateValue)}
              variant="compact"
              triggerClassName="h-8 text-xs"
              choices={[
                { value: "open", name: "Open" },
                { value: "in_progress", name: "In Progress" },
                { value: "closed", name: "Closed" },
                { value: "all", name: "All states" },
              ]}
            />
          </div>
          <div className="w-36">
            <SearchableConfigSelect
              ariaLabel="Assignee filter"
              optionName="Assignee"
              value={assigneeFilter}
              onChange={(val) => setAssigneeFilter(val)}
              variant="compact"
              triggerClassName="h-8 text-xs"
              choices={assigneeChoices}
            />
          </div>
          <div className="w-36">
            <SearchableConfigSelect
              ariaLabel="Author filter"
              optionName="Author"
              value={authorFilter}
              onChange={(val) => setAuthorFilter(val)}
              variant="compact"
              triggerClassName="h-8 text-xs"
              choices={authorChoices}
            />
          </div>
          <div className="w-32">
            <SearchableConfigSelect
              ariaLabel="Label filter"
              optionName="Label"
              value={labelFilter}
              onChange={(val) => setLabelFilter(val)}
              variant="compact"
              triggerClassName="h-8 text-xs"
              choices={labelChoices}
            />
          </div>
          {typeChoices.length > 1 && (
            <div className="w-32">
              <SearchableConfigSelect
                ariaLabel="Work item type filter"
                optionName="Type"
                value={typeFilter}
                onChange={(val) => setTypeFilter(val)}
                variant="compact"
                triggerClassName="h-8 text-xs"
                choices={typeChoices}
              />
            </div>
          )}
        </div>
      )}

      <RateLimitIndicator
        provider={binding?.provider}
        host={binding?.host}
        refreshKey={rateLimitTick}
        onOpenSettings={onOpenSettings}
      />

      {toastMessage && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-foreground">
          <span>{toastMessage}</span>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => setToastMessage(null)}
            className="text-muted-foreground hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive space-y-2">
          <div>{error}</div>
          {onOpenSettings && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onOpenSettings}
            >
              Open Source Control Settings
            </Button>
          )}
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="flex items-center gap-2 py-8 text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading {isAdo ? "work items" : "issues"}…
        </div>
      ) : filteredItems.length === 0 && !error ? (
        <div className="rounded-lg border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
          <CircleDot className="h-6 w-6 mx-auto mb-2 opacity-50" />
          No {isAdo ? "work items" : "issues"} match the current filter.
        </div>
      ) : (
        <div className="divide-y divide-border/60 rounded-lg border border-border bg-card/40 overflow-hidden">
          {filteredItems.map((issue) => {
            const isSelected = selectedKey === issue.key;
            const isBusy = busyRowKey === issue.key;
            return (
              <div
                key={issue.key}
                onClick={() => {
                  setSelectedKey(issue.key);
                  setOpenDetailKey(issue.key);
                }}
                className={cn(
                  "group w-full text-left cursor-pointer transition-colors flex items-start justify-between gap-3",
                  density === "compact" ? "px-3 py-1.5" : "px-3.5 py-2.5",
                  isSelected ? "bg-primary/10" : "hover:bg-muted/40",
                )}
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <IssueStateIcon
                      category={issue.stateCategory}
                      className="h-3.5 w-3.5 shrink-0"
                    />
                    <Badge
                      variant="outline"
                      className={cn(
                        "text-[10px]",
                        issueStateBadgeClass(issue.stateCategory),
                      )}
                    >
                      {issue.state}
                    </Badge>
                    {issue.workItemType && (
                      <Badge variant="secondary" className="text-[10px]">
                        {issue.workItemType}
                      </Badge>
                    )}
                    <span className="font-mono text-xs text-muted-foreground">
                      {issue.displayKey}
                    </span>
                    <span className="text-sm font-medium text-foreground truncate">
                      {issue.title}
                    </span>
                  </div>
                  {density === "comfortable" && (
                    <div className="text-[11px] text-muted-foreground flex items-center gap-2 flex-wrap">
                      {issue.author && (
                        <span>
                          {issue.author.displayName || issue.author.login}
                        </span>
                      )}
                      {issue.assignees.length > 0 && (
                        <span>
                          • Assigned:{" "}
                          {issue.assignees
                            .map((a) => a.displayName || a.login)
                            .join(", ")}
                        </span>
                      )}
                      {issue.updatedAt && (
                        <span>• {formatRelativeTime(issue.updatedAt)}</span>
                      )}
                      {issue.commentCount > 0 && (
                        <span className="inline-flex items-center gap-0.5">
                          <MessageSquare className="h-3 w-3" />
                          {issue.commentCount}
                        </span>
                      )}
                      {issue.labels.slice(0, 3).map((l) => (
                        <IssueLabelPill key={l.name} label={l} />
                      ))}
                    </div>
                  )}
                </div>

                <div
                  className="flex items-center gap-1 shrink-0"
                  onClick={(e) => e.stopPropagation()}
                >
                  {onSendToPlanner && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={isBusy}
                      data-testid={`project-issue-send-to-planner-${issue.key}`}
                      aria-label="Send to Planner"
                      title="Send to Planner"
                      onClick={() => handleRowSendToPlanner(issue)}
                      className="h-6 px-1.5 text-[11px]"
                    >
                      <Compass className="h-3 w-3 shrink-0" />
                      <span className="hidden sm:inline ml-1">Plan</span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={isBusy}
                    aria-label={`Start chat for ${issue.displayKey}`}
                    title="Start Chat"
                    onClick={() => void handleRowStartChat(issue)}
                    className="h-6 px-1.5"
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
                    aria-label={`Queue task for ${issue.displayKey}`}
                    title="Queue Task"
                    onClick={() => void handleRowQueueTask(issue)}
                    className="h-6 px-1.5"
                  >
                    <ListTodo className="h-3 w-3" />
                  </Button>
                  {onOpenIssueTab && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Open ${issue.displayKey} in tab`}
                      title="Open in Tab"
                      onClick={() => onOpenIssueTab(issue)}
                      className="h-6 px-1.5"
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

      <CreateIssueModal
        open={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        fixedProject={{
          projectId,
          projectName: projectName ?? projectId,
          provider: binding?.provider ?? null,
        }}
        onCreated={(_pid, created) => {
          setItems((prev) => [created, ...prev]);
          setOpenDetailKey(created.key);
        }}
      />
      <QueueIssueTaskModal
        target={queueTaskTarget}
        onClose={() => setQueueTaskTarget(null)}
        onQueued={(task) => {
          setToastMessage(`Queued task "${task.title}"`);
          onTaskQueued?.(task.id);
        }}
      />
    </div>
  );
}
