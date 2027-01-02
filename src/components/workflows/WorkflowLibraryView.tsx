import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useHorizontalScrollFade } from "../../hooks/useHorizontalScrollFade";
import {
  AlertTriangle,
  Bug,
  Check,
  Copy,
  FileCode2,
  FolderGit2,
  FolderPlus,
  GitFork,
  Layers,
  Loader2,
  MoreHorizontal,
  Palette,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Workflow,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import {
  deleteWorkflow,
  forkWorkflow,
  getWorkflow,
  listWorkflows,
} from "../../api";
import type {
  Project,
  WorkflowRecord,
  WorkflowSourceKind,
  WorkflowSummary,
  WorkflowTargetScope,
} from "../../types";
import { cn } from "../../lib/utils";
import { useHistoryOverlay } from "../../hooks/useBrowserNavigationHistory";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";
import { resolveWorkflowProjectName } from "../../utils/workflowComposer";
import { WorkflowMiniPipelineStrip } from "./WorkflowMiniPipelineStrip";
import { isNonPortableDiagnostic } from "./workflowAgentBinding";

export type WorkflowLibrarySourceFilter = "all" | WorkflowSourceKind;

export type WorkflowLibraryCategoryKey =
  | "all"
  | "shipping"
  | "review"
  | "debugging"
  | "qa"
  | "release"
  | "ops"
  | "general";

export interface WorkflowLibraryViewProps {
  /** Active project ID used for repo workflow discovery and repo-scoped mutations. */
  projectId?: string | null;
  /** Active project display name shown in the header context badge/title. */
  projectName?: string | null;
  /** Optional list of projects for switching active repo context inside the library. */
  projects?: Project[];
  /** Whether the active project has a writable repo directory for `.helix/workflows/`. */
  hasGitProject?: boolean;
  /** Optional externally managed workflows list. When omitted, the view loads via `listWorkflows`. */
  workflows?: WorkflowSummary[];
  /** Optional external loading state when `workflows` is controlled by parent. */
  loading?: boolean;
  /** Optional external error message when `workflows` is controlled by parent. */
  error?: string | null;
  /** Optional refresh callback invoked on retry and after fork/delete mutations. */
  onRefresh?: () => void | Promise<void>;
  /** Optional refresh trigger incremented by parent when workflows change externally (e.g. saved in editor). */
  refreshKey?: number;
  /** Open the workflow editor to author a new workflow. */
  onNewWorkflow: () => void;
  /** Open the workflow editor with the inline AI Workflow Builder expanded and focused. */
  onGenerateWithAi?: () => void;
  /** Open the workflow editor for an existing workflow (or read-only blueprint preview). */
  onEditWorkflow: (workflow: WorkflowSummary) => void;
  /** Launch a workflow (wires into active session composer or `startWorkflowRun`). */
  onRunWorkflow: (workflow: WorkflowSummary) => void | Promise<void>;
  /** Open imported YAML / Markdown content in the workflow editor. */
  onImportYaml: (rawContent: string, suggestedSlug?: string) => void;
  /** Optional callback invoked after a workflow is successfully forked or promoted. */
  onWorkflowForked?: (
    record: WorkflowRecord,
    targetScope: WorkflowTargetScope,
  ) => void;
  /** Optional callback invoked after a workflow is successfully deleted. */
  onWorkflowDeleted?: (workflow: WorkflowSummary) => void;
  /** Optional callback when the user switches active project context. */
  onSelectProject?: (projectId: string | null) => void;
  /** Optional workflowId currently being launched (displays loading indicator on Run button). */
  runningWorkflowId?: string | null;
  /** Optional additional className on the root container. */
  className?: string;
}

const ORDERED_CATEGORY_KEYS: WorkflowLibraryCategoryKey[] = [
  "all",
  "shipping",
  "review",
  "debugging",
  "qa",
  "release",
  "ops",
  "general",
];

// The library always renders the seven top-level category pills so filtering
// stays predictable across loading, empty, and error states. `general` is a
// fallback bucket that only surfaces under `all`.
const FIXED_CATEGORY_KEYS: WorkflowLibraryCategoryKey[] =
  ORDERED_CATEGORY_KEYS.filter((key) => key !== "general");

function normalizeCategoryKey(raw?: string | null): WorkflowLibraryCategoryKey {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return "general";
  if (value === "shipping" || value === "ship" || value === "feature") {
    return "shipping";
  }
  if (
    value === "review" ||
    value === "pr" ||
    value === "pr-review" ||
    value === "pr_review" ||
    value === "code-review"
  ) {
    return "review";
  }
  if (
    value === "debugging" ||
    value === "debug" ||
    value === "bug" ||
    value === "bugfix"
  ) {
    return "debugging";
  }
  if (
    value === "qa" ||
    value === "quality" ||
    value === "testing" ||
    value === "test" ||
    value === "design"
  ) {
    return "qa";
  }
  if (value === "release" || value === "deploy") {
    return "release";
  }
  if (
    value === "ops" ||
    value === "ci" ||
    value === "devops" ||
    value === "infra" ||
    value === "maintenance"
  ) {
    return "ops";
  }
  return "general";
}

function getCategoryIcon(category?: string | null): ReactNode {
  const key = normalizeCategoryKey(category);
  switch (key) {
    case "shipping":
      return (
        <Zap
          className="h-4 w-4 shrink-0 text-success"
          aria-hidden="true"
        />
      );
    case "review":
      return (
        <RefreshCw
          className="h-4 w-4 shrink-0 text-loop"
          aria-hidden="true"
        />
      );
    case "debugging":
      return (
        <Bug
          className="h-4 w-4 shrink-0 text-info"
          aria-hidden="true"
        />
      );
    case "release":
      return (
        <Rocket
          className="h-4 w-4 shrink-0 text-warning"
          aria-hidden="true"
        />
      );
    case "ops":
      return (
        <Wrench
          className="h-4 w-4 shrink-0 text-agent"
          aria-hidden="true"
        />
      );
    case "qa":
      return (
        <Palette
          className="h-4 w-4 shrink-0 text-loop"
          aria-hidden="true"
        />
      );
    default:
      return (
        <Workflow
          className="h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      );
  }
}

function deriveSlugFromFileName(fileName: string): string | undefined {
  const base = fileName
    .replace(/^.*[\\/]/, "")
    .replace(/\.(yaml|yml|md)$/i, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || undefined;
}

function extractSlugFromYaml(rawContent: string): string | undefined {
  const match = rawContent.match(/^\s*id\s*:\s*["']?([a-zA-Z0-9_-]+)["']?/m);
  if (!match?.[1]) return undefined;
  return match[1].trim().toLowerCase() || undefined;
}

async function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === "function") {
    return file.text();
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () =>
      reject(reader.error ?? new Error("Failed to read file."));
    reader.readAsText(file);
  });
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    await navigator.clipboard.writeText(text);
    return;
  }
  if (typeof document !== "undefined") {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "true");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    document.body.removeChild(textarea);
  }
}

function matchesSearchQuery(
  workflow: WorkflowSummary,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  const tokens: string[] = [
    workflow.name,
    workflow.slug,
    workflow.workflowId,
    workflow.description,
    workflow.category,
    workflow.sourceKind,
    workflow.mode,
    workflow.relativePath ?? "",
    workflow.filePath ?? "",
    "manual",
    "/wf",
  ];
  if (workflow.sourceKind === "builtin") {
    tokens.push("blueprint", "captain", "auto-match");
  }
  if (workflow.sourceKind === "repo") {
    tokens.push("repo", "git", ".helix/workflows");
  }
  if (workflow.stages) {
    for (const stage of workflow.stages) {
      tokens.push(stage.id, stage.name, ...stage.stepKinds);
    }
  }
  if (workflow.inputs) {
    for (const [key, spec] of Object.entries(workflow.inputs)) {
      tokens.push(key, spec.label ?? "", spec.description ?? "");
    }
  }
  const haystack = tokens.join(" ").toLowerCase();
  return normalizedQuery
    .split(/\s+/)
    .filter(Boolean)
    .every((part) => haystack.includes(part));
}

function formatProvenancePath(
  workflow: WorkflowSummary,
  tWf: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (workflow.relativePath) {
    return workflow.relativePath;
  }
  if (workflow.sourceKind === "repo") {
    const ext = workflow.format === "markdown" ? "md" : "yaml";
    return `.helix/workflows/${workflow.slug}.${ext}`;
  }
  if (workflow.sourceKind === "workspace") {
    return tWf("library.provenance.workspaceShared");
  }
  return tWf("library.provenance.builtinReadOnly");
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim()) return err;
  return "Unknown error";
}

const COMPACT_HEADER_MEDIA_QUERY = "(max-width: 639px)";

/**
 * Tailwind's `sm` breakpoint is 640px. Below it the library header switches to
 * a stacked two-row layout: title + New on row 1, then the project selector
 * paired with compact labeled AI/Import actions on row 2.
 */
function useIsCompactHeaderViewport(): boolean {
  const [isCompact, setIsCompact] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia(COMPACT_HEADER_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia(COMPACT_HEADER_MEDIA_QUERY);
    const update = () => setIsCompact(media.matches);
    update();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    return undefined;
  }, []);

  return isCompact;
}

interface CardMenuState {
  workflowId: string;
  left: number;
  width: number;
  top?: number;
  bottom?: number;
}

const CARD_INTERACTIVE_SELECTOR =
  'a, button, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"]';

/**
 * True when a click/keyboard event originated inside an interactive control
 * nested within the card (button, link, input, etc.) rather than on the card
 * surface itself. The card container is non-interactive; its dedicated overlay
 * opener button handles keyboard focus/activation, while clicks on card content
 * fall through to this guard.
 */
function isInteractiveCardDescendant(
  target: EventTarget | null,
  card: EventTarget | null,
): boolean {
  if (!(target instanceof Element)) return false;
  const interactive = target.closest(CARD_INTERACTIVE_SELECTOR);
  return interactive !== null && interactive !== card;
}

interface FeedbackState {
  tone: "success" | "error";
  message: string;
}

export function WorkflowLibraryView({
  projectId = null,
  projectName = null,
  projects,
  hasGitProject,
  workflows: controlledWorkflows,
  loading: controlledLoading,
  error: controlledError,
  onRefresh,
  refreshKey = 0,
  onNewWorkflow,
  onGenerateWithAi,
  onEditWorkflow,
  onRunWorkflow,
  onImportYaml,
  onWorkflowForked,
  onWorkflowDeleted,
  onSelectProject,
  runningWorkflowId = null,
  className,
}: WorkflowLibraryViewProps) {
  const { t } = useTranslation(["workflows", "common"]);
  const tWf = useCallback(
    (key: string, options?: Record<string, unknown>) =>
      String(t(`workflows:${key}` as never, options as never)),
    [t],
  );
  const isCompactHeader = useIsCompactHeaderViewport();

  const isControlled = controlledWorkflows !== undefined;
  const normalizedProjectId = projectId?.trim() || null;
  const [internalWorkflows, setInternalWorkflows] = useState<WorkflowSummary[]>(
    [],
  );
  const [internalLoading, setInternalLoading] = useState<boolean>(!isControlled);
  const [internalError, setInternalError] = useState<string | null>(null);

  const [sourceFilter, setSourceFilter] =
    useState<WorkflowLibrarySourceFilter>("all");
  const [categoryFilter, setCategoryFilter] =
    useState<WorkflowLibraryCategoryKey>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");

  const [copiedWorkflowId, setCopiedWorkflowId] = useState<string | null>(null);
  const [copyingWorkflowId, setCopyingWorkflowId] = useState<string | null>(
    null,
  );
  const [forkingKey, setForkingKey] = useState<string | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [deletingWorkflowId, setDeletingWorkflowId] = useState<string | null>(
    null,
  );
  const [localRunningId, setLocalRunningId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<FeedbackState | null>(null);

  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importDraft, setImportDraft] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [cardMenu, setCardMenu] = useState<CardMenuState | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cardMenuRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const closeImportModal = useCallback(() => {
    setImportModalOpen(false);
    setImportError(null);
  }, []);

  useHistoryOverlay(
    "workflow-library-import-modal",
    importModalOpen,
    closeImportModal,
  );

  const loadWorkflows = useCallback(async () => {
    if (isControlled) return;
    const seq = ++loadSeqRef.current;
    setInternalLoading(true);
    setInternalError(null);
    try {
      const items = await listWorkflows(normalizedProjectId, {
        allProjects: normalizedProjectId == null,
      });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setInternalWorkflows(Array.isArray(items) ? items : []);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setInternalError(formatErrorMessage(err));
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setInternalLoading(false);
      }
    }
  }, [isControlled, normalizedProjectId]);

  useEffect(() => {
    setPendingDeleteId(null);
    setFeedback(null);
    setCopiedWorkflowId(null);
    setCardMenu(null);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [projectId]);

  useEffect(() => {
    if (!isControlled) {
      void loadWorkflows();
    }
  }, [isControlled, loadWorkflows, refreshKey]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Success feedback floats above the list and auto-dismisses so it never
  // permanently covers content.
  useEffect(() => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    if (!feedback || feedback.tone !== "success") return;
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      if (mountedRef.current) setFeedback(null);
    }, 4000);
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, [feedback]);

  useEffect(() => {
    if (!importModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeImportModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [importModalOpen, closeImportModal]);

  useEffect(() => {
    if (!cardMenu) return;
    const closeMenu = () => setCardMenu(null);
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (cardMenuRef.current?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest('[data-card-menu-trigger="true"]')
      ) {
        return;
      }
      setCardMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setCardMenu(null);
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", closeMenu);
    window.addEventListener("scroll", closeMenu, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", closeMenu);
      window.removeEventListener("scroll", closeMenu, true);
    };
  }, [cardMenu]);

  const effectiveWorkflows = isControlled
    ? controlledWorkflows
    : internalWorkflows;
  const effectiveLoading = isControlled
    ? Boolean(controlledLoading)
    : internalLoading;
  const effectiveError = isControlled ? (controlledError ?? null) : internalError;
  const showLoadingCounts =
    effectiveLoading && effectiveWorkflows.length === 0;
  const filtersDisabled = showLoadingCounts;

  const activeProject = useMemo(() => {
    if (!normalizedProjectId || !projects?.length) return null;
    return projects.find((p) => p.id === normalizedProjectId) ?? null;
  }, [normalizedProjectId, projects]);

  const resolvedProjectName = normalizedProjectId
    ? (projectName ?? activeProject?.name ?? null)
    : null;
  const canWriteRepo =
    hasGitProject !== undefined
      ? hasGitProject
      : Boolean(
          normalizedProjectId &&
            (activeProject ? activeProject.working_dir : true),
        );

  const projectChoices = useMemo<SelectChoice[]>(() => {
    if (!projects || projects.length === 0) return [];
    const mapped: SelectChoice[] = projects
      .filter((proj) => proj.lifecycle_status !== "archived")
      .map((proj) => ({
        value: proj.id,
        name: proj.name,
        description: proj.working_dir || undefined,
      }));
    return [
      {
        value: "",
        name: tWf("library.projectFilter.all"),
      },
      ...mapped,
    ];
  }, [projects, tWf]);

  const categoryChoices = useMemo<SelectChoice[]>(
    () =>
      FIXED_CATEGORY_KEYS.map((key) => ({
        value: key,
        name: tWf(`library.categories.${key}`),
      })),
    [tWf],
  );

  const sourceCounts = useMemo(() => {
    let repo = 0;
    let workspace = 0;
    let builtin = 0;
    for (const wf of effectiveWorkflows) {
      if (wf.sourceKind === "repo") repo += 1;
      else if (wf.sourceKind === "workspace") workspace += 1;
      else if (wf.sourceKind === "builtin") builtin += 1;
    }
    return {
      all: effectiveWorkflows.length,
      repo,
      workspace,
      builtin,
    };
  }, [effectiveWorkflows]);

  const cardDisplayNames = useMemo(() => {
    const kindsByName = new Map<string, Set<WorkflowSourceKind>>();
    for (const wf of effectiveWorkflows) {
      const key = wf.name.trim();
      const set = kindsByName.get(key) ?? new Set<WorkflowSourceKind>();
      set.add(wf.sourceKind);
      kindsByName.set(key, set);
    }
    // Whenever workflows from different sources share a title, suffix every
    // colliding card with its source so forked copies (e.g. Blueprint -> Repo)
    // and delete confirmation/feedback copy stay unambiguous.
    const sourceLabels: Record<WorkflowSourceKind, string> = {
      repo: tWf("library.tabs.repoShort"),
      workspace: tWf("library.badges.workspace"),
      builtin: tWf("library.badges.blueprint"),
    };
    const names = new Map<string, string>();
    for (const wf of effectiveWorkflows) {
      const kinds = kindsByName.get(wf.name.trim());
      if (kinds && kinds.size > 1) {
        names.set(
          wf.workflowId,
          `${wf.name} (${sourceLabels[wf.sourceKind]})`,
        );
      }
    }
    return names;
  }, [effectiveWorkflows, tWf]);

  const filteredWorkflows = useMemo(() => {
    const normalizedQuery = searchQuery.trim().toLowerCase();
    return effectiveWorkflows.filter((wf) => {
      if (sourceFilter !== "all" && wf.sourceKind !== sourceFilter) {
        return false;
      }
      if (
        categoryFilter !== "all" &&
        normalizeCategoryKey(wf.category) !== categoryFilter
      ) {
        return false;
      }
      return matchesSearchQuery(wf, normalizedQuery);
    });
  }, [effectiveWorkflows, sourceFilter, categoryFilter, searchQuery]);

  const hasActiveLibraryFilter =
    sourceFilter !== "all" ||
    categoryFilter !== "all" ||
    searchQuery.trim().length > 0;
  const showFilteredIndicator =
    hasActiveLibraryFilter &&
    !showLoadingCounts &&
    effectiveWorkflows.length > 0;

  const featuredWorkflowId = useMemo(() => {
    if (sourceFilter !== "all" && sourceFilter !== "repo") return null;
    const firstValidRepo = filteredWorkflows.find(
      (wf) =>
        wf.sourceKind === "repo" &&
        wf.valid &&
        !(wf.diagnostics ?? []).some(isNonPortableDiagnostic),
    );
    return firstValidRepo?.workflowId ?? null;
  }, [filteredWorkflows, sourceFilter]);

  const refreshLibrary = useCallback(async () => {
    if (onRefresh) {
      await onRefresh();
    }
    if (!isControlled) {
      await loadWorkflows();
    }
  }, [isControlled, loadWorkflows, onRefresh]);

  const handleClearFilters = useCallback(() => {
    setSourceFilter("all");
    setCategoryFilter("all");
    setSearchQuery("");
  }, []);

  const toggleCardMenu = useCallback(
    (trigger: HTMLElement, workflowId: string) => {
      setCardMenu((prev) => {
        if (prev?.workflowId === workflowId) return null;
        const rect = trigger.getBoundingClientRect();
        const viewportWidth = window.innerWidth || 1024;
        const viewportHeight = window.innerHeight || 768;
        const width = 220;
        const left = Math.max(
          8,
          Math.min(rect.right - width, viewportWidth - width - 8),
        );
        const spaceBelow = viewportHeight - rect.bottom;
        const openAbove = spaceBelow < 280 && rect.top > spaceBelow;
        return openAbove
          ? {
              workflowId,
              left,
              width,
              bottom: viewportHeight - rect.top + 4,
            }
          : {
              workflowId,
              left,
              width,
              top: rect.bottom + 4,
            };
      });
    },
    [],
  );

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      try {
        const rawContent = await readFileAsText(file);
        if (!rawContent.trim()) {
          setImportError(tWf("library.importModal.emptyError"));
          return;
        }
        const suggestedSlug =
          deriveSlugFromFileName(file.name) ?? extractSlugFromYaml(rawContent);
        setImportModalOpen(false);
        setImportDraft("");
        setImportError(null);
        onImportYaml(rawContent, suggestedSlug);
      } catch (err) {
        setFeedback({
          tone: "error",
          message: tWf("library.feedback.actionFailed", {
            error: formatErrorMessage(err),
          }),
        });
      }
    },
    [onImportYaml, tWf],
  );

  const handleContinueImportModal = useCallback(() => {
    const trimmed = importDraft.trim();
    if (!trimmed) {
      setImportError(tWf("library.importModal.emptyError"));
      return;
    }
    const suggestedSlug = extractSlugFromYaml(importDraft);
    setImportModalOpen(false);
    setImportDraft("");
    setImportError(null);
    onImportYaml(importDraft, suggestedSlug);
  }, [importDraft, onImportYaml, tWf]);

  const handleCopyYaml = useCallback(
    async (workflow: WorkflowSummary) => {
      setCopyingWorkflowId(workflow.workflowId);
      setFeedback(null);
      try {
        const record = await getWorkflow(
          workflow.workflowId,
          workflow.projectId ?? projectId,
        );
        const content = record?.rawContent ?? "";
        if (!content) {
          throw new Error("Empty workflow YAML");
        }
        await copyTextToClipboard(content);
        setCopiedWorkflowId(workflow.workflowId);
        setFeedback({
          tone: "success",
          message: `${tWf("library.actions.copiedYaml")} · ${workflow.name}`,
        });
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedWorkflowId((prev) =>
            prev === workflow.workflowId ? null : prev,
          );
        }, 2200);
      } catch (err) {
        setFeedback({
          tone: "error",
          message: tWf("library.feedback.actionFailed", {
            error: formatErrorMessage(err),
          }),
        });
      } finally {
        setCopyingWorkflowId(null);
      }
    },
    [projectId, tWf],
  );

  const handleFork = useCallback(
    async (workflow: WorkflowSummary, targetScope: WorkflowTargetScope) => {
      const key = `${workflow.workflowId}:${targetScope}`;
      setForkingKey(key);
      setFeedback(null);
      try {
        const effectiveProjectId = workflow.projectId ?? projectId ?? null;
        const record = await forkWorkflow({
          sourceWorkflowId: workflow.workflowId,
          targetScope,
          projectId: effectiveProjectId,
        });
        onWorkflowForked?.(record, targetScope);
        if (!isControlled && record?.summary) {
          setInternalWorkflows((prev) => {
            const exists = prev.some(
              (item) => item.workflowId === record.summary.workflowId,
            );
            return exists
              ? prev.map((item) =>
                  item.workflowId === record.summary.workflowId
                    ? record.summary
                    : item,
                )
              : [record.summary, ...prev];
          });
        }
        setFeedback({
          tone: "success",
          message:
            targetScope === "repo"
              ? tWf("library.feedback.forkedToRepo", { name: workflow.name })
              : tWf("library.feedback.forkedToWorkspace", {
                  name: workflow.name,
                }),
        });
        await refreshLibrary();
      } catch (err) {
        setFeedback({
          tone: "error",
          message: tWf("library.feedback.actionFailed", {
            error: formatErrorMessage(err),
          }),
        });
      } finally {
        setForkingKey(null);
      }
    },
    [isControlled, onWorkflowForked, projectId, refreshLibrary, tWf],
  );

  const handleConfirmDelete = useCallback(
    async (workflow: WorkflowSummary) => {
      // Capture the disambiguated title before mutating the list: once the
      // copy is removed, surviving collisions disappear and the remaining card
      // loses its suffix, which would make the toast ambiguous again.
      const displayName =
        cardDisplayNames.get(workflow.workflowId) ?? workflow.name;
      setDeletingWorkflowId(workflow.workflowId);
      setFeedback(null);
      try {
        await deleteWorkflow(
          workflow.workflowId,
          workflow.projectId ?? projectId,
        );
        setPendingDeleteId(null);
        onWorkflowDeleted?.(workflow);
        if (!isControlled) {
          setInternalWorkflows((prev) =>
            prev.filter((item) => item.workflowId !== workflow.workflowId),
          );
        }
        setFeedback({
          tone: "success",
          message: tWf("library.feedback.deleted", { name: displayName }),
        });
        await refreshLibrary();
      } catch (err) {
        setFeedback({
          tone: "error",
          message: tWf("library.feedback.actionFailed", {
            error: formatErrorMessage(err),
          }),
        });
      } finally {
        setDeletingWorkflowId(null);
      }
    },
    [
      cardDisplayNames,
      isControlled,
      onWorkflowDeleted,
      projectId,
      refreshLibrary,
      tWf,
    ],
  );

  const handleRun = useCallback(
    async (workflow: WorkflowSummary) => {
      setLocalRunningId(workflow.workflowId);
      try {
        await onRunWorkflow(workflow);
      } catch (err) {
        setFeedback({
          tone: "error",
          message: tWf("library.feedback.actionFailed", {
            error: formatErrorMessage(err),
          }),
        });
      } finally {
        setLocalRunningId(null);
      }
    },
    [onRunWorkflow, tWf],
  );

  const subtitleParts = useMemo(() => {
    const raw = tWf("library.subtitle");
    const marker = ".helix/workflows/";
    const idx = raw.indexOf(marker);
    if (idx === -1) {
      return { before: raw, marker: "", after: "" };
    }
    return {
      before: raw.slice(0, idx),
      marker,
      after: raw.slice(idx + marker.length),
    };
  }, [tWf]);

  const sourceTabs: Array<{
    key: WorkflowLibrarySourceFilter;
    label: string;
    shortLabel: string;
    count: number;
    accentDot?: boolean;
  }> = [
    {
      key: "all",
      label: tWf("library.tabs.all"),
      shortLabel: tWf("library.tabs.allShort"),
      count: sourceCounts.all,
    },
    {
      key: "repo",
      label: tWf("library.tabs.repo"),
      shortLabel: tWf("library.tabs.repoShort"),
      count: sourceCounts.repo,
      accentDot: true,
    },
    {
      key: "workspace",
      label: tWf("library.tabs.workspace"),
      shortLabel: tWf("library.tabs.workspaceShort"),
      count: sourceCounts.workspace,
    },
    {
      key: "builtin",
      label: tWf("library.tabs.blueprints"),
      shortLabel: tWf("library.tabs.blueprintsShort"),
      count: sourceCounts.builtin,
    },
  ];

  const [categoryStripRef, categoryStripOverflow] =
    useHorizontalScrollFade<HTMLDivElement>();
  const [tabStripRef, tabStripOverflow] =
    useHorizontalScrollFade<HTMLDivElement>();

  return (
    <div
      data-testid="workflow-library-view"
      className={cn(
        "relative h-full flex-1 flex flex-col min-h-0 min-w-0 max-w-full overflow-hidden max-md:overflow-y-auto bg-background text-foreground",
        className,
      )}
    >
      {/* Hidden file picker for .yaml / .yml / .md imports */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".yaml,.yml,.md"
        data-testid="workflow-import-file-input"
        aria-label={tWf("library.actions.importYaml")}
        onChange={handleFileChange}
        className="hidden"
      />

      {/* Top Header Bar */}
      {isCompactHeader ? (
        <header
          data-testid="workflow-library-header"
          className="shrink-0 px-4 py-2.5 border-b border-border/80 bg-card/85 flex flex-col gap-2 min-w-0"
        >
          {/* Row 1: title + primary New action */}
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-primary/12 border border-primary/30 flex items-center justify-center text-primary shrink-0">
              <Zap className="h-[17px] w-[17px]" aria-hidden="true" />
            </div>
            <h1 className="min-w-0 flex-1 text-[15px] font-bold tracking-tight text-foreground truncate">
              {tWf("library.title")}
            </h1>
            <button
              type="button"
              data-testid="workflow-library-new-btn"
              aria-label={tWf("library.actions.newWorkflow")}
              onClick={onNewWorkflow}
              className="inline-flex items-center justify-center gap-1 h-8 px-3 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Plus
                className="h-3.5 w-3.5 shrink-0 stroke-[2.5]"
                aria-hidden="true"
              />
              <span>{tWf("library.actions.newShort")}</span>
            </button>
          </div>

          {/* Row 2: project scope on the left, labeled AI/Import actions on the right */}
          <div className="flex items-center gap-2 min-w-0">
            {projects && projects.length > 0 && onSelectProject ? (
              <div className="flex-1 min-w-0">
                <SearchableConfigSelect
                  dataTestId="workflow-library-project-select"
                  ariaLabel={tWf("library.projectFilter.ariaLabel")}
                  optionName={tWf("library.projectFilter.optionName")}
                  hideOptionHeader
                  choices={projectChoices}
                  value={normalizedProjectId ?? ""}
                  onChange={(nextId) => onSelectProject(nextId || null)}
                  variant="compact"
                  triggerClassName="h-8 px-2.5 rounded-lg text-xs"
                />
              </div>
            ) : resolvedProjectName ? (
              <span
                data-testid="workflow-library-project-badge"
                className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg border border-success/35 bg-success/10 text-success text-[11px] font-medium min-w-0 truncate"
              >
                <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{resolvedProjectName}</span>
              </span>
            ) : null}
            <div className="ml-auto flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="workflow-library-generate-ai-btn"
                aria-label={tWf("library.actions.generateWithAi")}
                onClick={() =>
                  onGenerateWithAi ? onGenerateWithAi() : onNewWorkflow()
                }
                className="inline-flex items-center justify-center gap-1 h-8 px-2.5 rounded-lg border border-border bg-secondary/70 hover:bg-secondary text-foreground text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
              >
                <Sparkles
                  className="h-3.5 w-3.5 shrink-0 text-loop"
                  aria-hidden="true"
                />
                <span>{tWf("library.actions.generateWithAiShort")}</span>
              </button>
              <button
                type="button"
                data-testid="workflow-library-import-btn"
                aria-label={tWf("library.actions.importYaml")}
                onClick={() => {
                  setImportError(null);
                  setImportModalOpen(true);
                }}
                className="inline-flex items-center justify-center gap-1 h-8 px-2.5 rounded-lg border border-border bg-secondary/70 hover:bg-secondary text-foreground text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
              >
                <Upload
                  className="h-3.5 w-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{tWf("library.actions.importYamlShort")}</span>
              </button>
            </div>
          </div>
        </header>
      ) : (
        <header
          data-testid="workflow-library-header"
          className="shrink-0 px-4 sm:px-5 py-2.5 sm:py-3 border-b border-border/80 bg-card/85 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-3 min-w-0"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-primary/12 border border-primary/30 flex items-center justify-center text-primary shrink-0">
              <Zap className="h-[17px] w-[17px]" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="text-[15px] sm:text-base font-bold tracking-tight text-foreground truncate">
                  {tWf("library.title")}
                </h1>
                {resolvedProjectName &&
                  !(projects && projects.length > 0 && onSelectProject) && (
                  <span
                    data-testid="workflow-library-project-badge"
                    className="inline-flex items-center gap-1 h-5 px-2 rounded-full border border-success/35 bg-success/10 text-success text-[10.5px] font-medium max-w-full truncate"
                  >
                    <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{resolvedProjectName}</span>
                  </span>
                )}
                {projects && projects.length > 0 && onSelectProject && (
                  <div className="w-36 sm:w-40 max-w-full shrink-0">
                    <SearchableConfigSelect
                      dataTestId="workflow-library-project-select"
                      ariaLabel={tWf("library.projectFilter.ariaLabel")}
                      optionName={tWf("library.projectFilter.optionName")}
                      hideOptionHeader
                      choices={projectChoices}
                      value={normalizedProjectId ?? ""}
                      onChange={(nextId) => onSelectProject(nextId || null)}
                      variant="compact"
                    />
                  </div>
                )}
              </div>
              <p className="hidden sm:block text-xs text-muted-foreground mt-0.5 leading-snug truncate">
                {subtitleParts.before}
                {subtitleParts.marker && (
                  <code className="font-mono text-[11px] font-semibold text-success">
                    {subtitleParts.marker}
                  </code>
                )}
                {subtitleParts.after}
              </p>
            </div>
          </div>

          <div className="flex items-center justify-end sm:justify-start gap-1.5 shrink-0 min-w-0 max-w-full">
            <button
              type="button"
              data-testid="workflow-library-generate-ai-btn"
              aria-label={tWf("library.actions.generateWithAi")}
              onClick={() =>
                onGenerateWithAi ? onGenerateWithAi() : onNewWorkflow()
              }
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg border border-border bg-secondary/70 hover:bg-secondary text-foreground text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-loop" aria-hidden="true" />
              <span>{tWf("library.actions.generateWithAi")}</span>
            </button>
            <button
              type="button"
              data-testid="workflow-library-import-btn"
              aria-label={tWf("library.actions.importYaml")}
              onClick={() => {
                setImportError(null);
                setImportModalOpen(true);
              }}
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg border border-border bg-secondary/70 hover:bg-secondary text-foreground text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              <Upload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{tWf("library.actions.importYaml")}</span>
            </button>
            <button
              type="button"
              data-testid="workflow-library-new-btn"
              aria-label={tWf("library.actions.newWorkflow")}
              onClick={onNewWorkflow}
              className="inline-flex items-center justify-center gap-1.5 h-8 px-3.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5 shrink-0 stroke-[2.5]" aria-hidden="true" />
              <span>{tWf("library.actions.newWorkflow")}</span>
            </button>
          </div>
        </header>
      )}

      {/* Filter Tabs, Search & Category Pills Subbar */}
      <div className="shrink-0 px-4 sm:px-5 py-2 border-b border-border/80 bg-muted/35 flex flex-col gap-2 min-w-0">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-2 min-w-0">
          {/* Source Filter Tabs */}
          <div
            role="tablist"
            aria-label={tWf("library.tabs.ariaLabel")}
            ref={tabStripRef}
            className={cn(
              "flex items-center flex-nowrap gap-1 sm:gap-1.5 min-w-0 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              tabStripOverflow && "helix-scroll-mask-fade-right",
            )}
          >
            {sourceTabs.map((tab) => {
              const isActive = sourceFilter === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-testid={`workflow-tab-${tab.key}`}
                  disabled={filtersDisabled}
                  onClick={() => setSourceFilter(tab.key)}
                  className={cn(
                    "inline-flex items-center gap-1 sm:gap-1.5 h-8 px-2 sm:px-2.5 rounded-lg border text-[11px] sm:text-xs font-semibold transition-all cursor-pointer max-w-full min-w-0 shrink-0 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed",
                    isActive
                      ? "bg-primary/12 border-primary/50 text-primary"
                      : "border-border/80 bg-background/70 text-muted-foreground hover:text-foreground hover:border-border",
                  )}
                >
                  {tab.accentDot && (
                    <span
                      className="text-success text-[10px] leading-none"
                      aria-hidden="true"
                    >
                      ●
                    </span>
                  )}
                  <span className="sm:hidden">{tab.shortLabel}</span>
                  <span className="hidden sm:inline truncate">{tab.label}</span>
                  <span
                    data-testid={`workflow-tab-count-${tab.key}`}
                    className={cn(
                      "font-mono text-[10.5px] px-1.5 py-0.5 rounded-full leading-none",
                      isActive ? "bg-primary/15" : "bg-muted",
                      showLoadingCounts && "animate-pulse",
                    )}
                  >
                    {showLoadingCounts ? "–" : tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Search Input (+ compact category select on mobile) */}
          <div className="flex items-center gap-2 w-full md:w-auto shrink-0 min-w-0">
            <div className="relative flex items-center flex-1 md:w-64 md:flex-none min-w-0">
              <Search
                className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                disabled={filtersDisabled}
                data-testid="workflow-library-search"
                placeholder={tWf("library.search.placeholder")}
                aria-label={tWf("library.search.ariaLabel")}
                className="w-full h-8 pl-8 pr-7 rounded-lg border border-input bg-background text-xs text-foreground placeholder:text-muted-foreground/75 focus:outline-none focus:ring-2 focus:ring-ring transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
              />
              {searchQuery && (
                <button
                  type="button"
                  disabled={filtersDisabled}
                  aria-label={tWf("library.search.clearAria")}
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2 text-muted-foreground hover:text-foreground cursor-pointer p-0.5 rounded disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="w-28 shrink-0 md:hidden">
              <SearchableConfigSelect
                dataTestId="workflow-library-category-select"
                ariaLabel={tWf("library.categories.ariaLabel")}
                optionName={tWf("library.categories.label")}
                hideOptionHeader
                choices={categoryChoices}
                value={categoryFilter}
                onChange={(next) =>
                  setCategoryFilter(next as WorkflowLibraryCategoryKey)
                }
                variant="compact"
                disabled={filtersDisabled}
              />
            </div>
          </div>
        </div>

        {/* Category Filter Pills (desktop) */}
        <div
          role="group"
          aria-label={tWf("library.categories.ariaLabel")}
          data-testid="workflow-library-category-strip"
          ref={categoryStripRef}
          className={cn(
            "hidden md:flex items-center flex-nowrap gap-1.5 min-w-0 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            categoryStripOverflow && "helix-scroll-mask-fade-right",
          )}
        >
          {FIXED_CATEGORY_KEYS.map((catKey) => {
            const active = categoryFilter === catKey;
            return (
              <button
                key={catKey}
                type="button"
                aria-pressed={active}
                data-testid={`workflow-category-${catKey}`}
                disabled={filtersDisabled}
                onClick={() => setCategoryFilter(catKey)}
                className={cn(
                  "inline-flex items-center shrink-0 h-6 px-2.5 rounded-full border text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed",
                  active
                    ? "bg-primary/14 border-primary/45 text-primary font-semibold"
                    : "border-border/75 bg-background/60 text-muted-foreground hover:text-foreground hover:border-border",
                )}
              >
                {tWf(`library.categories.${catKey}`)}
              </button>
            );
          })}
        </div>

        {showFilteredIndicator && (
          <div
            data-testid="workflow-library-filtered-indicator"
            className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground min-w-0"
          >
            <span className="truncate">
              {tWf("library.filtered.showing", {
                shown: filteredWorkflows.length,
                total: effectiveWorkflows.length,
              })}
            </span>
            <button
              type="button"
              onClick={handleClearFilters}
              className="shrink-0 text-[11px] font-semibold text-primary hover:underline cursor-pointer"
            >
              {tWf("library.empty.clearFilters")}
            </button>
          </div>
        )}
      </div>

      {/* Floating Feedback Toast & Inline Error Banner */}
      {feedback && (
        <div
          role="status"
          data-testid="workflow-library-feedback"
          className={cn(
            "fixed z-[85] bottom-16 right-3 left-3 sm:left-auto sm:bottom-6 sm:right-6 sm:max-w-md px-3 py-2 rounded-lg border text-xs font-medium flex items-center justify-between gap-2 shadow-lg",
            feedback.tone === "success"
              ? "border-success/40 bg-card text-success"
              : "border-danger/40 bg-card text-danger",
          )}
        >
          <span className="min-w-0 break-words">{feedback.message}</span>
          <button
            type="button"
            aria-label={t("common:actions.close")}
            onClick={() => setFeedback(null)}
            className="shrink-0 opacity-75 hover:opacity-100 cursor-pointer p-0.5 rounded"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {effectiveError && effectiveWorkflows.length > 0 && (
        <div
          role="alert"
          data-testid="workflow-library-error"
          className="shrink-0 mx-4 sm:mx-5 mt-2 px-3.5 py-2 rounded-xl border border-danger/40 bg-danger/10 text-danger text-xs flex items-center justify-between gap-3 flex-wrap"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="break-words">{effectiveError}</span>
          </div>
          <button
            type="button"
            data-testid="workflow-library-retry-btn"
            onClick={() => void refreshLibrary()}
            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-danger/40 bg-background/80 hover:bg-background text-danger font-semibold cursor-pointer shrink-0"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            <span>{t("common:actions.retry")}</span>
          </button>
        </div>
      )}

      {/* Scrollable Main Content (mobile: whole view scrolls with the list) */}
      <div
        data-testid="workflow-library-scroll"
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 pt-4 pb-24 sm:p-5 max-md:flex-none max-md:overflow-visible"
      >
        {effectiveError && effectiveWorkflows.length === 0 ? (
          <div
            role="alert"
            data-testid="workflow-library-error"
            className="max-w-lg mx-auto my-8 sm:my-12 rounded-2xl border border-danger/35 bg-card/80 px-6 py-10 text-center flex flex-col items-center gap-3"
          >
            <div className="w-11 h-11 rounded-xl bg-danger/12 border border-danger/30 flex items-center justify-center text-danger">
              <AlertTriangle className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-foreground">
                {tWf("library.empty.errorTitle")}
              </h2>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {tWf("library.empty.errorDescription")}
              </p>
            </div>
            <div className="w-full rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 font-mono text-[11px] text-danger break-words text-left">
              {effectiveError}
            </div>
            <button
              type="button"
              data-testid="workflow-library-retry-btn"
              onClick={() => void refreshLibrary()}
              className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("common:actions.retry")}</span>
            </button>
          </div>
        ) : effectiveLoading &&
          effectiveWorkflows.length === 0 ? (
          <div
            data-testid="workflow-library-loading"
            className="grid grid-cols-1 lg:grid-cols-2 gap-3.5"
          >
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="rounded-xl border border-border/75 bg-card p-4 flex flex-col gap-3 animate-pulse"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 space-y-2">
                    <div className="h-4 w-44 rounded bg-muted" />
                    <div className="h-3 w-full max-w-[320px] rounded bg-muted/80" />
                  </div>
                  <div className="h-5 w-24 rounded-full bg-muted" />
                </div>
                <div className="h-9 w-full rounded-lg bg-muted/70" />
                <div className="flex items-center justify-between gap-2 pt-2 border-t border-border/50">
                  <div className="h-3 w-36 rounded bg-muted/70" />
                  <div className="flex gap-1.5">
                    <div className="h-6 w-12 rounded bg-muted" />
                    <div className="h-6 w-20 rounded bg-muted" />
                    <div className="h-6 w-14 rounded bg-muted" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : effectiveWorkflows.length === 0 ? (
          <div
            data-testid="workflow-library-empty"
            className="max-w-lg mx-auto my-8 rounded-2xl border border-dashed border-border bg-card/70 px-6 py-10 text-center flex flex-col items-center gap-3"
          >
            <div className="w-11 h-11 rounded-xl bg-primary/12 border border-primary/30 flex items-center justify-center text-primary">
              <Layers className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-foreground">
                {tWf("library.empty.noWorkflowsTitle")}
              </h2>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {tWf("library.empty.noWorkflowsDescription")}
              </p>
            </div>
            <button
              type="button"
              data-testid="workflow-library-empty-new-btn"
              onClick={onNewWorkflow}
              className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tWf("library.actions.newWorkflow")}</span>
            </button>
          </div>
        ) : filteredWorkflows.length === 0 ? (
          <div
            data-testid="workflow-library-no-matches"
            className="max-w-lg mx-auto my-8 rounded-2xl border border-dashed border-border bg-card/70 px-6 py-10 text-center flex flex-col items-center gap-3"
          >
            <div className="w-10 h-10 rounded-xl bg-muted border border-border flex items-center justify-center text-muted-foreground">
              <Search className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-foreground">
                {tWf("library.empty.noMatchesTitle")}
              </h2>
              <p className="text-xs text-muted-foreground">
                {tWf("library.empty.noMatchesDescription")}
              </p>
            </div>
            <button
              type="button"
              data-testid="workflow-library-clear-filters-btn"
              onClick={handleClearFilters}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-border bg-secondary/80 hover:bg-secondary text-foreground text-xs font-semibold cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{tWf("library.empty.clearFilters")}</span>
            </button>
          </div>
        ) : (
          <div
            data-testid="workflow-library-grid"
            className="grid grid-cols-1 lg:grid-cols-2 gap-3.5"
          >
            {filteredWorkflows.map((workflow) => {
              const isFeatured = workflow.workflowId === featuredWorkflowId;
              const isCopied = copiedWorkflowId === workflow.workflowId;
              const isCopying = copyingWorkflowId === workflow.workflowId;
              const isForkingRepo =
                forkingKey === `${workflow.workflowId}:repo`;
              const isForkingWorkspace =
                forkingKey === `${workflow.workflowId}:workspace`;
              const isConfirmingDelete =
                pendingDeleteId === workflow.workflowId;
              const isDeleting = deletingWorkflowId === workflow.workflowId;
              const isRunning =
                runningWorkflowId === workflow.workflowId ||
                localRunningId === workflow.workflowId;
              const cardTitle =
                cardDisplayNames.get(workflow.workflowId) ?? workflow.name;
              const isMenuOpen = cardMenu?.workflowId === workflow.workflowId;
              const pathText = formatProvenancePath(workflow, tWf);
              const cardProjectName =
                normalizedProjectId == null
                  ? resolveWorkflowProjectName(workflow, projects)
                  : null;

              const sourceBadgeClass =
                workflow.sourceKind === "repo"
                  ? "border-success/40 bg-success/12 text-success"
                  : workflow.sourceKind === "workspace"
                    ? "border-agent/40 bg-agent/12 text-agent"
                    : "border-loop/40 bg-loop/12 text-loop";

              const sourceBadgeLabel =
                workflow.sourceKind === "repo"
                  ? tWf("library.badges.repoGitTracked")
                  : workflow.sourceKind === "workspace"
                    ? tWf("library.badges.workspace")
                    : tWf("library.badges.blueprint");

              const primaryForkScope: WorkflowTargetScope =
                workflow.sourceKind === "repo"
                  ? "workspace"
                  : canWriteRepo
                    ? "repo"
                    : "workspace";
              const primaryForkLabel =
                primaryForkScope === "repo"
                  ? workflow.sourceKind === "workspace"
                    ? tWf("library.actions.promoteToRepo")
                    : tWf("library.actions.forkToRepo")
                  : tWf("library.actions.forkToWorkspace");
              const primaryForkBusy =
                primaryForkScope === "repo"
                  ? isForkingRepo
                  : isForkingWorkspace;
              const showSecondaryWorkspaceFork =
                canWriteRepo && workflow.sourceKind === "builtin";
              const showSecondaryRepoDuplicate =
                canWriteRepo && workflow.sourceKind === "repo";

              const firstDiagnostic = workflow.diagnostics?.[0];
              const nonPortableDiagnostics = (workflow.diagnostics ?? []).filter(
                isNonPortableDiagnostic,
              );
              const needsReview =
                workflow.sourceKind === "repo" &&
                nonPortableDiagnostics.length > 0;
              const firstNonPortableDiagnostic = nonPortableDiagnostics[0];
              const bindingPolicy =
                workflow.bindingPolicy === "fallback" ? "fallback" : "strict";

              return (
                <article
                  key={workflow.workflowId}
                  data-testid={`workflow-card-${workflow.slug}`}
                  data-workflow-id={workflow.workflowId}
                  data-source-kind={workflow.sourceKind}
                  onClick={(event) => {
                    if (
                      isInteractiveCardDescendant(
                        event.target,
                        event.currentTarget,
                      )
                    ) {
                      return;
                    }
                    onEditWorkflow(workflow);
                  }}
                  className={cn(
                    "group/card relative rounded-xl border p-3.5 sm:p-4 flex flex-col gap-3 min-w-0 transition-all cursor-pointer hover:shadow-md",
                    !workflow.valid
                      ? "border-danger/45 bg-card hover:border-danger/70"
                      : needsReview
                        ? "border-warning/45 bg-card hover:border-warning/70"
                        : isFeatured
                        ? "border-success/40 bg-card hover:border-success/65"
                        : "border-border/80 bg-card hover:border-border hover:shadow-md",
                  )}
                >
                  <div className="flex flex-1 flex-col gap-3 min-w-0">
                  {/* Card Header */}
                  <div className="flex flex-col gap-2 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        {getCategoryIcon(workflow.category)}
                        <h2
                          title={cardTitle}
                          className="text-sm font-bold tracking-tight text-foreground leading-snug break-words line-clamp-2 min-w-0"
                        >
                          {cardTitle}
                        </h2>
                      </div>
                      {workflow.description && (
                        <p className="mt-1 text-xs text-muted-foreground leading-relaxed line-clamp-2">
                          {workflow.description.replace(/\s*->\s*/g, " → ")}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                      {cardProjectName && workflow.projectId && (
                        <span
                          data-testid={`workflow-card-project-${workflow.slug}`}
                          data-project-id={workflow.projectId}
                          className="inline-flex items-center gap-1 h-[22px] px-2 rounded-full border border-success/35 bg-success/10 text-success text-[10.5px] font-semibold whitespace-nowrap"
                        >
                          <FolderGit2
                            className="h-3 w-3 shrink-0"
                            aria-hidden="true"
                          />
                          <span>{cardProjectName}</span>
                        </span>
                      )}
                      <span
                        data-testid={`workflow-source-badge-${workflow.slug}`}
                        className={cn(
                          "inline-flex items-center h-[22px] px-2 rounded-full border text-[11px] font-semibold whitespace-nowrap",
                          sourceBadgeClass,
                        )}
                      >
                        {sourceBadgeLabel}
                      </span>
                      <span
                        data-testid={`workflow-policy-badge-${workflow.slug}`}
                        data-policy={bindingPolicy}
                        className={cn(
                          "inline-flex items-center h-[22px] px-2 rounded-full border text-[10.5px] font-semibold whitespace-nowrap",
                          bindingPolicy === "fallback"
                            ? "border-warning/45 bg-warning/12 text-warning"
                            : "border-success/40 bg-success/10 text-success",
                        )}
                      >
                        {bindingPolicy === "fallback"
                          ? tWf("library.badges.bindingPolicyFallback")
                          : tWf("library.badges.bindingPolicyStrict")}
                      </span>
                      {workflow.sourceKind === "builtin" && (
                        <span
                          data-testid={`workflow-auto-match-badge-${workflow.slug}`}
                          className="inline-flex items-center h-[22px] px-2 rounded-full border border-border/80 bg-muted/65 text-[10.5px] font-semibold text-foreground/80 whitespace-nowrap"
                        >
                          {tWf("library.triggers.captainAutoMatch")}
                        </span>
                      )}
                      {needsReview && (
                        <span
                          data-testid={`workflow-needs-review-badge-${workflow.slug}`}
                          title={firstNonPortableDiagnostic?.message}
                          className="inline-flex items-center gap-1 h-[22px] px-2 rounded-full border border-warning/50 bg-warning/15 text-warning text-[10.5px] font-semibold whitespace-nowrap"
                        >
                          <AlertTriangle
                            className="h-3 w-3 shrink-0"
                            aria-hidden="true"
                          />
                          <span>{tWf("library.badges.needsReview")}</span>
                        </span>
                      )}
                      {workflow.hasUncommittedChanges && (
                        <span className="inline-flex items-center h-[22px] px-2 rounded-full border border-warning/40 bg-warning/12 text-warning text-[10.5px] font-semibold whitespace-nowrap">
                          {tWf("library.badges.uncommitted")}
                        </span>
                      )}
                      {workflow.shadowedBy && (
                        <span
                          data-testid={`workflow-shadowed-badge-${workflow.slug}`}
                          className="inline-flex items-center h-[22px] px-2 rounded-full border border-warning/40 bg-warning/12 text-warning text-[10.5px] font-semibold whitespace-nowrap"
                        >
                          {tWf("library.badges.shadowedBy", {
                            source: workflow.shadowedBy,
                          })}
                        </span>
                      )}
                      {!workflow.valid && (
                        <span
                          data-testid={`workflow-invalid-badge-${workflow.slug}`}
                          title={firstDiagnostic?.message}
                          className="inline-flex items-center gap-1 h-[22px] px-2 rounded-full border border-danger/45 bg-danger/12 text-danger text-[10.5px] font-semibold whitespace-nowrap"
                        >
                          <AlertTriangle
                            className="h-3 w-3 shrink-0"
                            aria-hidden="true"
                          />
                          <span>{tWf("library.badges.invalid")}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Inline Mini-Pipeline Strip */}
                  <WorkflowMiniPipelineStrip workflow={workflow} size="md" />

                  {/* Inline Diagnostic Warning when invalid */}
                  {!workflow.valid && firstDiagnostic && (
                    <div className="rounded-lg border border-danger/30 bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger flex items-start gap-1.5 min-w-0">
                      <AlertTriangle
                        className="h-3.5 w-3.5 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                      <span className="break-words min-w-0">
                        {firstDiagnostic.line
                          ? `L${firstDiagnostic.line}: `
                          : ""}
                        {firstDiagnostic.message}
                      </span>
                    </div>
                  )}

                  {/* Repo workflow portable-binding review notice */}
                  {needsReview && firstNonPortableDiagnostic && (
                    <div
                      data-testid={`workflow-needs-review-warning-${workflow.slug}`}
                      className="rounded-lg border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning flex items-start gap-1.5 min-w-0"
                    >
                      <AlertTriangle
                        className="h-3.5 w-3.5 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                      <span className="break-words min-w-0">
                        {firstNonPortableDiagnostic.line
                          ? `L${firstNonPortableDiagnostic.line}: `
                          : ""}
                        {firstNonPortableDiagnostic.message}{" — "}
                        <span className="font-semibold">
                          {tWf("library.needsReviewHint")}
                        </span>
                      </span>
                    </div>
                  )}

                  {/* Metadata & Triggers Strip */}
                  <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="inline-flex items-center gap-1 h-[21px] px-2 rounded-md border border-border/80 bg-muted/65 text-[10.5px] font-medium text-foreground/85 whitespace-nowrap">
                        {(() => {
                          const manualLabel = tWf("library.triggers.manual");
                          const idx = manualLabel.indexOf("/wf");
                          if (idx === -1) return <span>{manualLabel}</span>;
                          return (
                            <>
                              <span>{manualLabel.slice(0, idx).trimEnd()}</span>
                              <code className="font-mono text-[10px] font-semibold text-primary">
                                /wf
                              </code>
                            </>
                          );
                        })()}
                      </span>
                      {workflow.mode === "guided" && (
                        <span className="inline-flex items-center h-[21px] px-2 rounded-md border border-border/80 bg-muted/65 text-[10.5px] font-medium text-foreground/80 whitespace-nowrap">
                          {tWf("library.badges.guidedMode")}
                        </span>
                      )}
                    </div>

                    <div className="inline-flex items-center flex-wrap gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-muted-foreground">
                      <span>
                        {tWf("picker.meta.stages", {
                          count: workflow.stageCount,
                        })}
                      </span>
                      {workflow.checkCount > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-success font-semibold">
                            {tWf("picker.meta.checks", {
                              count: workflow.checkCount,
                            })}
                          </span>
                        </>
                      )}
                      {workflow.gateCount > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-warning font-semibold">
                            {tWf("picker.meta.gates", {
                              count: workflow.gateCount,
                            })}
                          </span>
                        </>
                      )}
                      {workflow.loopCount > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-loop font-semibold">
                            {tWf("picker.meta.loops", {
                              count: workflow.loopCount,
                            })}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>v{workflow.version}</span>
                    </div>
                  </div>

                  {/* Card Footer: Provenance Path & Actions */}
                  <div className="mt-auto pt-2.5 border-t border-border/75 flex flex-col gap-2 min-w-0">
                    {isConfirmingDelete ? (
                      <div
                        data-testid={`workflow-delete-confirm-${workflow.slug}`}
                        onClick={(event) => event.stopPropagation()}
                        className="flex items-center justify-between gap-2 flex-wrap rounded-lg border border-danger/35 bg-danger/10 px-2.5 py-1.5"
                      >
                        <span className="text-[11px] font-medium text-danger min-w-0 break-words">
                          {tWf("library.feedback.deleteConfirmMessage", {
                            name: cardTitle,
                          })}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => setPendingDeleteId(null)}
                            className="h-6 px-2 rounded-md border border-border bg-background/90 hover:bg-background text-[11px] font-semibold text-foreground cursor-pointer disabled:opacity-50"
                          >
                            {tWf("library.actions.cancel")}
                          </button>
                          <button
                            type="button"
                            data-testid={`workflow-delete-confirm-btn-${workflow.slug}`}
                            disabled={isDeleting}
                            onClick={() => void handleConfirmDelete(workflow)}
                            className="inline-flex items-center gap-1 h-6 px-2.5 rounded-md bg-destructive hover:bg-destructive/90 text-destructive-foreground text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                          >
                            {isDeleting ? (
                              <Loader2
                                className="h-3 w-3 animate-spin"
                                aria-hidden="true"
                              />
                            ) : (
                              <Trash2
                                className="h-3 w-3"
                                aria-hidden="true"
                              />
                            )}
                            <span>
                              {isDeleting
                                ? tWf("library.actions.deleting")
                                : tWf("library.actions.confirmDelete")}
                            </span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-x-3 gap-y-2 min-w-0">
                        <span
                          data-testid={`workflow-path-${workflow.slug}`}
                          title={pathText}
                          className="font-mono text-[10.5px] text-muted-foreground/85 truncate w-full sm:flex-1 min-w-0"
                        >
                          {pathText}
                        </span>

                        <div className="flex items-center gap-1.5 w-full min-w-0 sm:w-auto">
                          <button
                            type="button"
                            data-testid={`workflow-edit-btn-${workflow.slug}`}
                            aria-label={
                              workflow.isReadOnly
                                ? tWf("library.card.openInEditorAria", {
                                    name: cardTitle,
                                  })
                                : tWf("library.card.editWorkflowAria", {
                                    name: cardTitle,
                                  })
                            }
                            onClick={() => onEditWorkflow(workflow)}
                            className="inline-flex items-center justify-center gap-1 h-[26px] px-2.5 rounded-lg border border-border bg-secondary/70 hover:bg-secondary text-foreground text-[11.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70 focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                          >
                            <Pencil
                              className="h-3 w-3 shrink-0"
                              aria-hidden="true"
                            />
                            <span>
                              {workflow.isReadOnly
                                ? tWf("library.actions.openInEditor")
                                : tWf("library.actions.editWorkflow")}
                            </span>
                          </button>

                          <button
                            type="button"
                            data-testid={`workflow-card-menu-btn-${workflow.slug}`}
                            data-card-menu-trigger="true"
                            aria-haspopup="menu"
                            aria-expanded={isMenuOpen}
                            aria-label={tWf("library.card.moreActionsAria", {
                              name: cardTitle,
                            })}
                            onClick={(event) => {
                              event.stopPropagation();
                              toggleCardMenu(
                                event.currentTarget,
                                workflow.workflowId,
                              );
                            }}
                            className={cn(
                              "inline-flex items-center justify-center h-[26px] w-[26px] rounded-lg border transition-colors cursor-pointer",
                              isMenuOpen
                                ? "border-primary/50 bg-primary/12 text-primary"
                                : "border-border bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground",
                            )}
                          >
                            <MoreHorizontal
                              className="h-3.5 w-3.5"
                              aria-hidden="true"
                            />
                          </button>

                          <button
                            type="button"
                            data-testid={`workflow-run-btn-${workflow.slug}`}
                            disabled={!workflow.valid || isRunning}
                            title={
                              !workflow.valid
                                ? firstDiagnostic?.message
                                : tWf("library.actions.run")
                            }
                            onClick={() => void handleRun(workflow)}
                            className="ml-auto sm:ml-0 inline-flex items-center justify-center gap-1 h-[26px] px-2.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm text-[11.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
                          >
                            {isRunning ? (
                              <Loader2
                                className="h-3 w-3 animate-spin"
                                aria-hidden="true"
                              />
                            ) : (
                              <Play
                                className="h-2.5 w-2.5 fill-current shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <span>
                              {isRunning
                                ? tWf("library.actions.running")
                                : tWf("library.actions.run")}
                            </span>
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                  {isMenuOpen &&
                    typeof document !== "undefined" &&
                    createPortal(
                      <div
                        ref={cardMenuRef}
                        data-testid={`workflow-card-menu-${workflow.slug}`}
                        role="menu"
                        aria-label={tWf("library.card.moreActionsAria", {
                          name: cardTitle,
                        })}
                        style={{
                          position: "fixed",
                          left: cardMenu.left,
                          width: cardMenu.width,
                          ...(cardMenu.top !== undefined
                            ? { top: cardMenu.top }
                            : { bottom: cardMenu.bottom }),
                        }}
                        className="z-[80] rounded-xl border border-border bg-card text-card-foreground shadow-xl p-1 flex flex-col min-w-0"
                      >
                        <button
                          type="button"
                          role="menuitem"
                          data-testid={`workflow-copy-btn-${workflow.slug}`}
                          disabled={isCopying}
                          onClick={() => {
                            setCardMenu(null);
                            void handleCopyYaml(workflow);
                          }}
                          className={cn(
                            "flex w-full items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                            isCopied
                              ? "text-success"
                              : "text-foreground hover:bg-accent",
                          )}
                        >
                          {isCopying ? (
                            <Loader2
                              className="h-3.5 w-3.5 animate-spin shrink-0"
                              aria-hidden="true"
                            />
                          ) : isCopied ? (
                            <Check
                              className="h-3.5 w-3.5 shrink-0"
                              aria-hidden="true"
                            />
                          ) : (
                            <Copy
                              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                          <span className="truncate">
                            {isCopied
                              ? tWf("library.actions.copiedYaml")
                              : tWf("library.actions.copyYaml")}
                          </span>
                        </button>

                        <button
                          type="button"
                          role="menuitem"
                          data-testid={`workflow-fork-primary-btn-${workflow.slug}`}
                          disabled={primaryForkBusy}
                          onClick={() => {
                            setCardMenu(null);
                            void handleFork(workflow, primaryForkScope);
                          }}
                          className="flex w-full items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-xs font-medium text-foreground transition-colors cursor-pointer hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {primaryForkBusy ? (
                            <Loader2
                              className="h-3.5 w-3.5 animate-spin shrink-0"
                              aria-hidden="true"
                            />
                          ) : (
                            <GitFork
                              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                          <span className="truncate">
                            {primaryForkBusy
                              ? tWf("library.actions.forking")
                              : primaryForkLabel}
                          </span>
                        </button>

                        {showSecondaryRepoDuplicate && (
                          <button
                            type="button"
                            role="menuitem"
                            data-testid={`workflow-duplicate-repo-btn-${workflow.slug}`}
                            disabled={isForkingRepo}
                            onClick={() => {
                              setCardMenu(null);
                              void handleFork(workflow, "repo");
                            }}
                            className="flex w-full items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-xs font-medium text-foreground transition-colors cursor-pointer hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            {isForkingRepo ? (
                              <Loader2
                                className="h-3.5 w-3.5 animate-spin shrink-0"
                                aria-hidden="true"
                              />
                            ) : (
                              <FolderPlus
                                className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                            )}
                            <span className="truncate">
                              {tWf("library.actions.duplicateInRepo")}
                            </span>
                          </button>
                        )}

                        {showSecondaryWorkspaceFork && (
                          <button
                            type="button"
                            role="menuitem"
                            data-testid={`workflow-fork-workspace-btn-${workflow.slug}`}
                            disabled={isForkingWorkspace}
                            onClick={() => {
                              setCardMenu(null);
                              void handleFork(workflow, "workspace");
                            }}
                            className="flex w-full items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-xs font-medium text-foreground transition-colors cursor-pointer hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            {isForkingWorkspace ? (
                              <Loader2
                                className="h-3.5 w-3.5 animate-spin shrink-0"
                                aria-hidden="true"
                              />
                            ) : (
                              <FolderPlus
                                className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                                aria-hidden="true"
                              />
                            )}
                            <span className="truncate">
                              {tWf("library.actions.forkToWorkspace")}
                            </span>
                          </button>
                        )}

                        {!workflow.isReadOnly && (
                          <>
                            <div
                              className="my-1 h-px bg-border/70"
                              aria-hidden="true"
                            />
                            <button
                              type="button"
                              role="menuitem"
                              data-testid={`workflow-delete-btn-${workflow.slug}`}
                              onClick={() => {
                                setCardMenu(null);
                                setPendingDeleteId(workflow.workflowId);
                              }}
                              className="flex w-full items-center gap-2 px-2.5 py-1.5 rounded-md text-left text-xs font-medium text-danger transition-colors cursor-pointer hover:bg-danger/10"
                            >
                              <Trash2
                                className="h-3.5 w-3.5 shrink-0"
                                aria-hidden="true"
                              />
                              <span className="truncate">
                                {tWf("library.actions.delete")}
                              </span>
                            </button>
                          </>
                        )}
                      </div>,
                      document.body,
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* Portaled Import YAML Modal (z-[60], registered with useHistoryOverlay) */}
      {importModalOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            data-testid="workflow-import-modal-backdrop"
            className="fixed inset-0 z-[60] bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-4"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                closeImportModal();
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="workflow-import-modal-title"
              data-testid="workflow-import-modal"
              className="w-full max-w-xl rounded-2xl border border-border bg-card shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
            >
              <div className="px-4 py-3 border-b border-border/80 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <FileCode2
                    className="h-4 w-4 text-primary shrink-0"
                    aria-hidden="true"
                  />
                  <h2
                    id="workflow-import-modal-title"
                    className="text-sm font-bold text-foreground truncate"
                  >
                    {tWf("library.importModal.title")}
                  </h2>
                </div>
                <button
                  type="button"
                  aria-label={t("common:actions.close")}
                  onClick={closeImportModal}
                  className="p-1 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              <div className="p-4 flex flex-col gap-3 overflow-y-auto">
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {tWf("library.importModal.description")}
                </p>

                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label
                    htmlFor="workflow-import-textarea"
                    className="text-xs font-semibold text-foreground"
                  >
                    {tWf("library.importModal.pasteLabel")}
                  </label>
                  <button
                    type="button"
                    data-testid="workflow-import-load-file-btn"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-border bg-secondary/75 hover:bg-secondary text-foreground text-xs font-semibold cursor-pointer"
                  >
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{tWf("library.importModal.loadFile")}</span>
                  </button>
                </div>

                <textarea
                  id="workflow-import-textarea"
                  data-testid="workflow-import-textarea"
                  rows={10}
                  value={importDraft}
                  onChange={(e) => {
                    setImportDraft(e.target.value);
                    if (importError) setImportError(null);
                  }}
                  placeholder={tWf("library.importModal.pastePlaceholder")}
                  className="w-full rounded-lg border border-input bg-background p-3 font-mono text-xs text-foreground placeholder:text-muted-foreground/65 focus:outline-none focus:ring-2 focus:ring-ring resize-y"
                />

                {importError && (
                  <p
                    role="alert"
                    className="text-xs text-danger font-medium"
                  >
                    {importError}
                  </p>
                )}
              </div>

              <div className="px-4 py-3 border-t border-border/80 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeImportModal}
                  className="h-8 px-3 rounded-lg border border-border bg-secondary/70 hover:bg-secondary text-foreground text-xs font-semibold cursor-pointer"
                >
                  {tWf("library.importModal.cancel")}
                </button>
                <button
                  type="button"
                  data-testid="workflow-import-submit-btn"
                  disabled={!importDraft.trim()}
                  onClick={handleContinueImportModal}
                  className="h-8 px-3.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold cursor-pointer disabled:border disabled:border-border/80 disabled:bg-secondary/60 disabled:text-muted-foreground disabled:hover:bg-secondary/60 disabled:cursor-not-allowed"
                >
                  {tWf("library.importModal.continueToEditor")}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

export default WorkflowLibraryView;
