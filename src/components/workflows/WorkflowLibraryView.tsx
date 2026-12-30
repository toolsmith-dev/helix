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

const CORE_CATEGORY_KEYS: WorkflowLibraryCategoryKey[] = [
  "all",
  "shipping",
  "review",
  "qa",
  "ops",
];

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
          className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-300"
          aria-hidden="true"
        />
      );
    case "review":
      return (
        <RefreshCw
          className="h-4 w-4 shrink-0 text-violet-600 dark:text-violet-300"
          aria-hidden="true"
        />
      );
    case "debugging":
      return (
        <Bug
          className="h-4 w-4 shrink-0 text-cyan-600 dark:text-cyan-300"
          aria-hidden="true"
        />
      );
    case "release":
      return (
        <Rocket
          className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-300"
          aria-hidden="true"
        />
      );
    case "ops":
      return (
        <Wrench
          className="h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-300"
          aria-hidden="true"
        />
      );
    case "qa":
      return (
        <Palette
          className="h-4 w-4 shrink-0 text-fuchsia-600 dark:text-violet-300"
          aria-hidden="true"
        />
      );
    default:
      return (
        <Workflow
          className="h-4 w-4 shrink-0 text-slate-600 dark:text-slate-300"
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

const CARD_INTERACTIVE_SELECTOR =
  'a, button, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"]';

/**
 * True when a click/keyboard event originated inside an interactive control
 * nested within the card (button, link, input, etc.) rather than on the card
 * surface itself. The card itself carries `role="button"`, so it is excluded.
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

  const isControlled = controlledWorkflows !== undefined;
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

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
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
      const items = await listWorkflows(projectId);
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
  }, [isControlled, projectId]);

  useEffect(() => {
    setPendingDeleteId(null);
    setFeedback(null);
    setCopiedWorkflowId(null);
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

  const effectiveWorkflows = isControlled
    ? controlledWorkflows
    : internalWorkflows;
  const effectiveLoading = isControlled
    ? Boolean(controlledLoading)
    : internalLoading;
  const effectiveError = isControlled ? (controlledError ?? null) : internalError;

  const activeProject = useMemo(() => {
    if (!projectId || !projects?.length) return null;
    return projects.find((p) => p.id === projectId) ?? null;
  }, [projectId, projects]);

  const resolvedProjectName = projectName ?? activeProject?.name ?? null;
  const canWriteRepo =
    hasGitProject !== undefined
      ? hasGitProject
      : Boolean(projectId && (activeProject ? activeProject.working_dir : true));

  const projectChoices = useMemo<SelectChoice[]>(() => {
    if (!projects || projects.length === 0) return [];
    const mapped: SelectChoice[] = projects.map((proj) => ({
      value: proj.id,
      name: proj.name,
      description: proj.working_dir || undefined,
    }));
    if (!projectId) {
      return [
        {
          value: "",
          name: tWf("library.tabs.all"),
        },
        ...mapped,
      ];
    }
    return mapped;
  }, [projects, projectId, tWf]);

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

  const visibleCategoryKeys = useMemo<WorkflowLibraryCategoryKey[]>(() => {
    const present = new Set<WorkflowLibraryCategoryKey>(CORE_CATEGORY_KEYS);
    for (const wf of effectiveWorkflows) {
      present.add(normalizeCategoryKey(wf.category));
    }
    return ORDERED_CATEGORY_KEYS.filter((key) => present.has(key));
  }, [effectiveWorkflows]);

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
        const record = await getWorkflow(workflow.workflowId, projectId);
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
        const effectiveProjectId =
          targetScope === "repo" || workflow.sourceKind === "repo"
            ? (workflow.projectId ?? projectId ?? null)
            : null;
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
      setDeletingWorkflowId(workflow.workflowId);
      setFeedback(null);
      try {
        await deleteWorkflow(workflow.workflowId, projectId);
        setPendingDeleteId(null);
        onWorkflowDeleted?.(workflow);
        if (!isControlled) {
          setInternalWorkflows((prev) =>
            prev.filter((item) => item.workflowId !== workflow.workflowId),
          );
        }
        setFeedback({
          tone: "success",
          message: tWf("library.feedback.deleted", { name: workflow.name }),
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
    [isControlled, onWorkflowDeleted, projectId, refreshLibrary, tWf],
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
    count: number;
    accentDot?: boolean;
    repoPath?: string;
  }> = [
    {
      key: "all",
      label: tWf("library.tabs.all"),
      count: sourceCounts.all,
    },
    {
      key: "repo",
      label: tWf("library.tabs.repo"),
      repoPath: tWf("library.tabs.repoPath"),
      count: sourceCounts.repo,
      accentDot: true,
    },
    {
      key: "workspace",
      label: tWf("library.tabs.workspace"),
      count: sourceCounts.workspace,
    },
    {
      key: "builtin",
      label: tWf("library.tabs.blueprints"),
      count: sourceCounts.builtin,
    },
  ];

  return (
    <div
      data-testid="workflow-library-view"
      className={cn(
        "flex-1 flex flex-col min-h-0 min-w-0 max-w-full overflow-hidden bg-background text-foreground",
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
      <header className="shrink-0 px-4 sm:px-5 py-3.5 border-b border-border/80 bg-card/85 dark:bg-[#0c1425] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 min-w-0">
        <div className="flex items-start sm:items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-[10px] bg-gradient-to-br from-emerald-500/20 to-indigo-500/25 border border-indigo-500/35 dark:border-indigo-400/40 flex items-center justify-center text-indigo-700 dark:text-indigo-300 shrink-0">
            <Zap className="h-[17px] w-[17px]" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center flex-wrap gap-2 min-w-0">
              <h1 className="text-[15px] sm:text-base font-bold tracking-tight text-foreground truncate">
                {resolvedProjectName
                  ? tWf("library.titleWithProject", {
                      project: resolvedProjectName,
                    })
                  : tWf("library.title")}
              </h1>
              {resolvedProjectName &&
                !(projects && projects.length > 1 && onSelectProject) && (
                <span
                  data-testid="workflow-library-project-badge"
                  className="inline-flex items-center gap-1 h-5 px-2 rounded-full border border-emerald-500/35 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/35 dark:bg-emerald-500/14 dark:text-emerald-300 text-[10.5px] font-medium max-w-full truncate"
                >
                  <FolderGit2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{resolvedProjectName}</span>
                </span>
              )}
              {projects && projects.length > 1 && onSelectProject && (
                <div className="w-40 max-w-full">
                  <SearchableConfigSelect
                    dataTestId="workflow-library-project-select"
                    ariaLabel={tWf("library.title")}
                    optionName={tWf("library.title")}
                    choices={projectChoices}
                    value={projectId ?? ""}
                    onChange={(nextId) => onSelectProject(nextId || null)}
                    variant="compact"
                  />
                </div>
              )}
            </div>
            <p className="text-xs text-muted-foreground mt-0.5 leading-snug">
              {subtitleParts.before}
              {subtitleParts.marker && (
                <code className="font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  {subtitleParts.marker}
                </code>
              )}
              {subtitleParts.after}
            </p>
          </div>
        </div>

        <div className="flex items-center flex-wrap gap-2 shrink-0 min-w-0 max-w-full">
          <button
            type="button"
            data-testid="workflow-library-generate-ai-btn"
            onClick={() =>
              onGenerateWithAi ? onGenerateWithAi() : onNewWorkflow()
            }
            className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg border border-violet-500/45 bg-violet-500/12 hover:bg-violet-500/20 text-violet-800 dark:border-violet-400/45 dark:bg-violet-500/16 dark:hover:bg-violet-500/24 dark:text-violet-200 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{tWf("library.actions.generateWithAi")}</span>
          </button>
          <button
            type="button"
            data-testid="workflow-library-import-btn"
            onClick={() => {
              setImportError(null);
              setImportModalOpen(true);
            }}
            className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg border border-border bg-secondary/70 hover:bg-secondary text-foreground dark:border-[#2b4268] dark:bg-[#131d33] dark:hover:bg-[#192642] text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
          >
            <Upload className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{tWf("library.actions.importYaml")}</span>
          </button>
          <button
            type="button"
            data-testid="workflow-library-new-btn"
            onClick={onNewWorkflow}
            className="inline-flex items-center justify-center gap-1.5 h-8 px-3.5 rounded-lg border border-cyan-600/80 bg-cyan-500 hover:bg-cyan-400 text-slate-950 dark:border-[#22d3ee] dark:bg-[#22d3ee] dark:hover:bg-[#38e0f7] dark:text-[#04151f] shadow-[0_2px_12px_-2px_rgba(34,211,238,0.45)] text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
          >
            <Plus className="h-3.5 w-3.5 shrink-0 stroke-[2.5]" aria-hidden="true" />
            <span>{tWf("library.actions.newWorkflow")}</span>
          </button>
        </div>
      </header>

      {/* Filter Tabs, Search & Category Pills Subbar */}
      <div className="shrink-0 px-4 sm:px-5 py-2.5 border-b border-border/80 bg-muted/35 dark:bg-[#0b1222]/90 flex flex-col gap-2.5 min-w-0">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-2.5 min-w-0">
          {/* Source Filter Tabs */}
          <div
            role="tablist"
            aria-label={tWf("library.tabs.ariaLabel")}
            className="flex items-center flex-wrap gap-1.5 min-w-0"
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
                  onClick={() => setSourceFilter(tab.key)}
                  className={cn(
                    "inline-flex items-center gap-1.5 h-8 px-2.5 rounded-[9px] border text-xs font-semibold transition-all cursor-pointer max-w-full min-w-0",
                    isActive
                      ? "bg-cyan-500/12 border-cyan-500/45 text-cyan-800 dark:bg-[#22d3ee]/14 dark:border-[#22d3ee]/45 dark:text-[#67e8f9]"
                      : "border-border/80 bg-background/70 text-muted-foreground hover:text-foreground hover:border-border dark:border-[#1e2e4a] dark:bg-[#0f172a]/80 dark:hover:border-[#2b4268]",
                  )}
                >
                  {tab.accentDot && (
                    <span
                      className="text-emerald-600 dark:text-emerald-400 text-[10px] leading-none"
                      aria-hidden="true"
                    >
                      ●
                    </span>
                  )}
                  <span className="truncate">{tab.label}</span>
                  {tab.repoPath && (
                    <code className="hidden sm:inline font-mono text-[10.5px] opacity-80">
                      ({tab.repoPath})
                    </code>
                  )}
                  <span
                    data-testid={`workflow-tab-count-${tab.key}`}
                    className={cn(
                      "font-mono text-[10.5px] px-1.5 py-0.5 rounded-full leading-none",
                      isActive
                        ? "bg-cyan-500/15 dark:bg-[#090e1a]/70"
                        : "bg-muted dark:bg-[#090e1a]/65",
                    )}
                  >
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Search Input */}
          <div className="relative flex items-center w-full md:w-64 shrink-0 min-w-0">
            <Search
              className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              data-testid="workflow-library-search"
              placeholder={tWf("library.search.placeholder")}
              aria-label={tWf("library.search.ariaLabel")}
              className="w-full h-8 pl-8 pr-7 rounded-[9px] border border-input dark:border-[#2b4268] bg-background dark:bg-[#09101f] text-xs text-foreground placeholder:text-muted-foreground/75 focus:outline-none focus:ring-2 focus:ring-cyan-500/40 transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label={tWf("library.search.clearAria")}
                onClick={() => setSearchQuery("")}
                className="absolute right-2 text-muted-foreground hover:text-foreground cursor-pointer p-0.5 rounded"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* Category Filter Pills */}
        <div
          role="group"
          aria-label={tWf("library.categories.ariaLabel")}
          className="flex items-center flex-wrap gap-1.5 min-w-0"
        >
          {visibleCategoryKeys.map((catKey) => {
            const active = categoryFilter === catKey;
            return (
              <button
                key={catKey}
                type="button"
                aria-pressed={active}
                data-testid={`workflow-category-${catKey}`}
                onClick={() => setCategoryFilter(catKey)}
                className={cn(
                  "inline-flex items-center h-6 px-2.5 rounded-full border text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap",
                  active
                    ? "bg-indigo-500/14 border-indigo-500/45 text-indigo-800 dark:bg-indigo-500/20 dark:border-indigo-400/50 dark:text-indigo-200 font-semibold"
                    : "border-border/75 bg-background/60 text-muted-foreground hover:text-foreground hover:border-border dark:border-[#1e2e4a] dark:bg-[#0f172a]/55 dark:hover:border-[#2b4268]",
                )}
              >
                {tWf(`library.categories.${catKey}`)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Inline Feedback & Error Banners */}
      {feedback && (
        <div
          role="status"
          data-testid="workflow-library-feedback"
          className={cn(
            "shrink-0 mx-4 sm:mx-5 mt-3 px-3 py-2 rounded-lg border text-xs font-medium flex items-center justify-between gap-2",
            feedback.tone === "success"
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/40 dark:bg-emerald-500/14 dark:text-emerald-200"
              : "border-rose-500/40 bg-rose-500/10 text-rose-800 dark:border-rose-400/40 dark:bg-rose-500/14 dark:text-rose-200",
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

      {effectiveError && (
        <div
          role="alert"
          data-testid="workflow-library-error"
          className="shrink-0 mx-4 sm:mx-5 mt-3 px-3.5 py-2.5 rounded-xl border border-rose-500/40 bg-rose-500/10 text-rose-800 dark:border-rose-400/40 dark:bg-rose-500/14 dark:text-rose-200 text-xs flex items-center justify-between gap-3 flex-wrap"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="break-words">{effectiveError}</span>
          </div>
          <button
            type="button"
            data-testid="workflow-library-retry-btn"
            onClick={() => void refreshLibrary()}
            className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-rose-500/40 bg-background/80 hover:bg-background text-rose-800 dark:text-rose-200 font-semibold cursor-pointer shrink-0"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            <span>{t("common:actions.retry")}</span>
          </button>
        </div>
      )}

      {/* Scrollable Main Content */}
      <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden p-4 sm:p-5 dark:bg-[radial-gradient(700px_280px_at_50%_0%,rgba(34,211,238,0.05),transparent_70%)]">
        {effectiveLoading && effectiveWorkflows.length === 0 ? (
          <div
            data-testid="workflow-library-loading"
            className="grid grid-cols-1 lg:grid-cols-2 gap-3.5"
          >
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="rounded-[14px] border border-border/75 dark:border-[#1e2e4a] bg-card dark:bg-[#0f182b] p-4 flex flex-col gap-3 animate-pulse"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 space-y-2">
                    <div className="h-4 w-44 rounded bg-muted" />
                    <div className="h-3 w-full max-w-[320px] rounded bg-muted/80" />
                  </div>
                  <div className="h-5 w-24 rounded-full bg-muted" />
                </div>
                <div className="h-9 w-full rounded-[10px] bg-muted/70" />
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
            className="max-w-lg mx-auto my-8 rounded-2xl border border-dashed border-border dark:border-[#2b4268] bg-card/70 dark:bg-[#0f182b]/80 px-6 py-10 text-center flex flex-col items-center gap-3"
          >
            <div className="w-11 h-11 rounded-xl bg-indigo-500/12 border border-indigo-500/30 flex items-center justify-center text-indigo-600 dark:text-indigo-300">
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
            <div className="flex items-center flex-wrap justify-center gap-2 pt-1">
              <button
                type="button"
                data-testid="workflow-library-empty-generate-ai-btn"
                onClick={() =>
                  onGenerateWithAi ? onGenerateWithAi() : onNewWorkflow()
                }
                className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-violet-500/45 bg-violet-500/12 hover:bg-violet-500/20 text-violet-800 dark:border-violet-400/45 dark:bg-violet-500/16 dark:hover:bg-violet-500/24 dark:text-violet-200 text-xs font-semibold cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{tWf("library.actions.generateWithAi")}</span>
              </button>
              <button
                type="button"
                onClick={onNewWorkflow}
                className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 dark:bg-[#22d3ee] dark:hover:bg-[#38e0f7] dark:text-[#04151f] text-xs font-semibold cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{tWf("library.empty.createFirst")}</span>
              </button>
              <button
                type="button"
                onClick={() => setImportModalOpen(true)}
                className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-border bg-secondary/70 hover:bg-secondary text-foreground text-xs font-semibold cursor-pointer"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{tWf("library.actions.importYaml")}</span>
              </button>
            </div>
          </div>
        ) : filteredWorkflows.length === 0 ? (
          <div
            data-testid="workflow-library-no-matches"
            className="max-w-lg mx-auto my-8 rounded-2xl border border-dashed border-border dark:border-[#2b4268] bg-card/70 dark:bg-[#0f182b]/80 px-6 py-10 text-center flex flex-col items-center gap-3"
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

              const sourceBadgeClass =
                workflow.sourceKind === "repo"
                  ? "border-emerald-500/40 bg-emerald-500/12 text-emerald-800 dark:border-emerald-400/40 dark:bg-emerald-500/14 dark:text-emerald-300"
                  : workflow.sourceKind === "workspace"
                    ? "border-indigo-500/40 bg-indigo-500/12 text-indigo-800 dark:border-indigo-400/42 dark:bg-indigo-500/16 dark:text-indigo-300"
                    : "border-violet-500/40 bg-violet-500/12 text-violet-800 dark:border-violet-400/44 dark:bg-violet-500/16 dark:text-violet-300";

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
              const highlightIndigoFork =
                workflow.sourceKind === "workspace" ||
                workflow.sourceKind === "builtin";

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
                  role="button"
                  tabIndex={0}
                  aria-label={
                    workflow.isReadOnly
                      ? tWf("library.card.openInEditorAria", {
                          name: workflow.name,
                        })
                      : tWf("library.card.editWorkflowAria", {
                          name: workflow.name,
                        })
                  }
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
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    onEditWorkflow(workflow);
                  }}
                  className={cn(
                    "group/card rounded-[14px] border p-3.5 sm:p-4 flex flex-col gap-3 min-w-0 transition-all cursor-pointer hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                    !workflow.valid
                      ? "border-rose-500/45 bg-card hover:border-rose-500/70 dark:border-rose-400/45 dark:hover:border-rose-400/70 dark:bg-[#0f182b]"
                      : needsReview
                        ? "border-amber-500/45 bg-card hover:border-amber-500/70 dark:border-amber-400/45 dark:hover:border-amber-400/65 dark:bg-[#0f182b]"
                        : isFeatured
                        ? "border-emerald-500/40 bg-gradient-to-br from-emerald-500/[0.06] via-card to-card hover:border-emerald-500/65 dark:border-emerald-400/38 dark:from-emerald-500/[0.07] dark:via-[#0f182b] dark:to-[#0f182b] dark:hover:border-emerald-400/55"
                        : "border-border/80 bg-card hover:border-border dark:border-[#1e2e4a] dark:bg-[#0f182b] dark:hover:border-[#2b4268] hover:shadow-md dark:hover:shadow-[0_10px_28px_-16px_rgba(0,0,0,0.8)]",
                  )}
                >
                  {/* Card Header */}
                  <div className="flex items-start justify-between gap-2.5 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        {getCategoryIcon(workflow.category)}
                        <h2
                          title={workflow.name}
                          className="text-sm font-bold tracking-tight text-foreground truncate"
                        >
                          {workflow.name}
                        </h2>
                      </div>
                      {workflow.description && (
                        <p className="mt-1 text-xs text-muted-foreground leading-relaxed line-clamp-2">
                          {workflow.description}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center flex-wrap justify-end gap-1.5 shrink-0">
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
                            ? "border-amber-500/45 bg-amber-500/12 text-amber-800 dark:border-amber-400/45 dark:bg-amber-500/15 dark:text-amber-200"
                            : "border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:border-emerald-400/40 dark:bg-emerald-500/12 dark:text-emerald-300",
                        )}
                      >
                        {bindingPolicy === "fallback"
                          ? tWf("library.badges.bindingPolicyFallback")
                          : tWf("library.badges.bindingPolicyStrict")}
                      </span>
                      {needsReview && (
                        <span
                          data-testid={`workflow-needs-review-badge-${workflow.slug}`}
                          title={firstNonPortableDiagnostic?.message}
                          className="inline-flex items-center gap-1 h-[22px] px-2 rounded-full border border-amber-500/50 bg-amber-500/15 text-amber-900 dark:border-amber-400/50 dark:bg-amber-500/18 dark:text-amber-100 text-[10.5px] font-semibold whitespace-nowrap"
                        >
                          <AlertTriangle
                            className="h-3 w-3 shrink-0"
                            aria-hidden="true"
                          />
                          <span>{tWf("library.badges.needsReview")}</span>
                        </span>
                      )}
                      {workflow.hasUncommittedChanges && (
                        <span className="inline-flex items-center h-[22px] px-2 rounded-full border border-amber-500/40 bg-amber-500/12 text-amber-800 dark:border-amber-400/40 dark:bg-amber-500/15 dark:text-amber-200 text-[10.5px] font-semibold whitespace-nowrap">
                          {tWf("library.badges.uncommitted")}
                        </span>
                      )}
                      {workflow.shadowedBy && (
                        <span
                          data-testid={`workflow-shadowed-badge-${workflow.slug}`}
                          className="inline-flex items-center h-[22px] px-2 rounded-full border border-amber-500/40 bg-amber-500/12 text-amber-800 dark:border-amber-400/40 dark:bg-amber-500/15 dark:text-amber-200 text-[10.5px] font-semibold whitespace-nowrap"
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
                          className="inline-flex items-center gap-1 h-[22px] px-2 rounded-full border border-rose-500/45 bg-rose-500/12 text-rose-800 dark:border-rose-400/45 dark:bg-rose-500/15 dark:text-rose-200 text-[10.5px] font-semibold whitespace-nowrap"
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
                    <div className="rounded-lg border border-rose-500/30 bg-rose-500/8 px-2.5 py-1.5 text-[11px] text-rose-800 dark:text-rose-200 flex items-start gap-1.5 min-w-0">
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
                      className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-900 dark:text-amber-200 flex items-start gap-1.5 min-w-0"
                    >
                      <AlertTriangle
                        className="h-3.5 w-3.5 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                      <span className="break-words min-w-0">
                        {firstNonPortableDiagnostic.line
                          ? `L${firstNonPortableDiagnostic.line}: `
                          : ""}
                        {firstNonPortableDiagnostic.message}{" "}
                        <span className="font-semibold">
                          {tWf("library.needsReviewHint")}
                        </span>
                      </span>
                    </div>
                  )}

                  {/* Metadata & Triggers Strip */}
                  <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
                    <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                      <span className="inline-flex items-center gap-1 h-[21px] px-2 rounded-[6px] border border-border/80 bg-muted/65 dark:border-[#2b4268]/75 dark:bg-[#131d33]/90 text-[10.5px] font-medium text-foreground/85 dark:text-[#b4cbe4] whitespace-nowrap">
                        {(() => {
                          const manualLabel = tWf("library.triggers.manual");
                          const idx = manualLabel.indexOf("/wf");
                          if (idx === -1) return <span>{manualLabel}</span>;
                          return (
                            <>
                              <span>{manualLabel.slice(0, idx).trimEnd()}</span>
                              <code className="font-mono text-[10px] font-semibold text-cyan-700 dark:text-[#67e8f9]">
                                /wf
                              </code>
                            </>
                          );
                        })()}
                      </span>
                      <span className="inline-flex items-center h-[21px] px-2 rounded-[6px] border border-border/80 bg-muted/65 dark:border-[#2b4268]/75 dark:bg-[#131d33]/90 text-[10.5px] font-medium text-foreground/80 dark:text-[#b4cbe4] whitespace-nowrap">
                        {workflow.mode === "guided"
                          ? tWf("library.badges.guidedMode")
                          : tWf("library.badges.strictMode")}
                      </span>
                      {workflow.sourceKind === "builtin" && (
                        <span className="inline-flex items-center h-[21px] px-2 rounded-[6px] border border-border/80 bg-muted/65 dark:border-[#2b4268]/75 dark:bg-[#131d33]/90 text-[10.5px] font-medium text-foreground/80 dark:text-[#b4cbe4] whitespace-nowrap">
                          {tWf("library.triggers.captainAutoMatch")}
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
                          <span className="text-emerald-700 dark:text-emerald-300 font-semibold">
                            {tWf("picker.meta.checks", {
                              count: workflow.checkCount,
                            })}
                          </span>
                        </>
                      )}
                      {workflow.gateCount > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-amber-700 dark:text-amber-300 font-semibold">
                            {tWf("picker.meta.gates", {
                              count: workflow.gateCount,
                            })}
                          </span>
                        </>
                      )}
                      {workflow.loopCount > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-violet-700 dark:text-violet-300 font-semibold">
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
                  <div className="mt-auto pt-2.5 border-t border-border/75 dark:border-[#1e2e4a]/80 flex flex-col gap-2 min-w-0">
                    {isConfirmingDelete ? (
                      <div
                        data-testid={`workflow-delete-confirm-${workflow.slug}`}
                        className="flex items-center justify-between gap-2 flex-wrap rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5"
                      >
                        <span className="text-[11px] font-medium text-rose-800 dark:text-rose-200 min-w-0 break-words">
                          {tWf("library.feedback.deleteConfirmMessage", {
                            name: workflow.name,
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
                            className="inline-flex items-center gap-1 h-6 px-2.5 rounded-md bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50"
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
                      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 min-w-0">
                        <span
                          data-testid={`workflow-path-${workflow.slug}`}
                          title={formatProvenancePath(workflow, tWf)}
                          className="font-mono text-[10.5px] text-muted-foreground/85 truncate min-w-[140px] flex-1"
                        >
                          {formatProvenancePath(workflow, tWf)}
                        </span>

                        <div className="flex items-center flex-wrap gap-1.5 shrink-0">
                          <button
                            type="button"
                            data-testid={`workflow-edit-btn-${workflow.slug}`}
                            onClick={() => onEditWorkflow(workflow)}
                            className="inline-flex items-center justify-center gap-1 h-[26px] px-2.5 rounded-[7px] border border-border bg-secondary/70 hover:bg-secondary text-foreground dark:border-[#2b4268] dark:bg-[#131d33] dark:hover:bg-[#192642] text-[11.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap"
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
                            data-testid={`workflow-copy-btn-${workflow.slug}`}
                            aria-label={
                              isCopied
                                ? tWf("library.actions.copiedYaml")
                                : tWf("library.actions.copyYaml")
                            }
                            title={
                              isCopied
                                ? tWf("library.actions.copiedYaml")
                                : tWf("library.actions.copyYaml")
                            }
                            disabled={isCopying}
                            onClick={() => void handleCopyYaml(workflow)}
                            className={cn(
                              "inline-flex items-center justify-center h-[26px] w-[26px] rounded-[7px] border text-[11.5px] font-semibold transition-colors cursor-pointer disabled:opacity-50",
                              isCopied
                                ? "border-emerald-500/45 bg-emerald-500/12 text-emerald-700 dark:border-emerald-400/45 dark:bg-emerald-500/16 dark:text-emerald-300"
                                : "border-border bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground dark:border-[#2b4268] dark:bg-[#131d33] dark:hover:bg-[#192642]",
                            )}
                          >
                            {isCopying ? (
                              <Loader2
                                className="h-3 w-3 animate-spin"
                                aria-hidden="true"
                              />
                            ) : isCopied ? (
                              <Check className="h-3 w-3" aria-hidden="true" />
                            ) : (
                              <Copy className="h-3 w-3" aria-hidden="true" />
                            )}
                          </button>

                          <button
                            type="button"
                            data-testid={`workflow-fork-primary-btn-${workflow.slug}`}
                            disabled={primaryForkBusy}
                            onClick={() =>
                              void handleFork(workflow, primaryForkScope)
                            }
                            className={cn(
                              "inline-flex items-center justify-center gap-1 h-[26px] px-2.5 rounded-[7px] border text-[11.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50",
                              highlightIndigoFork
                                ? "border-indigo-500/45 bg-indigo-500/12 hover:bg-indigo-500/20 text-indigo-800 dark:border-indigo-400/42 dark:bg-indigo-500/16 dark:hover:bg-indigo-500/24 dark:text-indigo-200"
                                : "border-border bg-secondary/70 hover:bg-secondary text-foreground dark:border-[#2b4268] dark:bg-[#131d33] dark:hover:bg-[#192642]",
                            )}
                          >
                            {primaryForkBusy ? (
                              <Loader2
                                className="h-3 w-3 animate-spin"
                                aria-hidden="true"
                              />
                            ) : (
                              <GitFork
                                className="h-3 w-3 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <span>
                              {primaryForkBusy
                                ? tWf("library.actions.forking")
                                : primaryForkLabel}
                            </span>
                          </button>

                          {showSecondaryWorkspaceFork && (
                            <button
                              type="button"
                              data-testid={`workflow-fork-workspace-btn-${workflow.slug}`}
                              aria-label={tWf("library.actions.forkToWorkspace")}
                              title={tWf("library.actions.forkToWorkspace")}
                              disabled={isForkingWorkspace}
                              onClick={() =>
                                void handleFork(workflow, "workspace")
                              }
                              className="inline-flex items-center justify-center h-[26px] w-[26px] rounded-[7px] border border-border bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground dark:border-[#2b4268] dark:bg-[#131d33] dark:hover:bg-[#192642] transition-colors cursor-pointer disabled:opacity-50"
                            >
                              {isForkingWorkspace ? (
                                <Loader2
                                  className="h-3 w-3 animate-spin"
                                  aria-hidden="true"
                                />
                              ) : (
                                <FolderPlus
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                              )}
                            </button>
                          )}

                          {showSecondaryRepoDuplicate && (
                            <button
                              type="button"
                              data-testid={`workflow-duplicate-repo-btn-${workflow.slug}`}
                              aria-label={tWf("library.actions.duplicateInRepo")}
                              title={tWf("library.actions.duplicateInRepo")}
                              disabled={isForkingRepo}
                              onClick={() => void handleFork(workflow, "repo")}
                              className="inline-flex items-center justify-center h-[26px] w-[26px] rounded-[7px] border border-border bg-secondary/70 hover:bg-secondary text-muted-foreground hover:text-foreground dark:border-[#2b4268] dark:bg-[#131d33] dark:hover:bg-[#192642] transition-colors cursor-pointer disabled:opacity-50"
                            >
                              {isForkingRepo ? (
                                <Loader2
                                  className="h-3 w-3 animate-spin"
                                  aria-hidden="true"
                                />
                              ) : (
                                <FolderPlus
                                  className="h-3 w-3"
                                  aria-hidden="true"
                                />
                              )}
                            </button>
                          )}

                          {!workflow.isReadOnly && (
                            <button
                              type="button"
                              data-testid={`workflow-delete-btn-${workflow.slug}`}
                              aria-label={tWf("library.actions.delete")}
                              title={tWf("library.actions.delete")}
                              onClick={() =>
                                setPendingDeleteId(workflow.workflowId)
                              }
                              className="inline-flex items-center justify-center h-[26px] w-[26px] rounded-[7px] border border-border bg-secondary/70 hover:border-rose-500/45 hover:bg-rose-500/12 text-muted-foreground hover:text-rose-700 dark:border-[#2b4268] dark:bg-[#131d33] dark:hover:border-rose-400/45 dark:hover:bg-rose-500/15 dark:hover:text-rose-300 transition-colors cursor-pointer"
                            >
                              <Trash2 className="h-3 w-3" aria-hidden="true" />
                            </button>
                          )}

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
                            className="inline-flex items-center justify-center gap-1 h-[26px] px-2.5 rounded-[7px] border border-cyan-600/80 bg-cyan-500 hover:bg-cyan-400 text-slate-950 dark:border-[#22d3ee] dark:bg-[#22d3ee] dark:hover:bg-[#38e0f7] dark:text-[#04151f] shadow-[0_2px_10px_-2px_rgba(34,211,238,0.45)] text-[11.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap disabled:opacity-45 disabled:cursor-not-allowed"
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
              className="w-full max-w-xl rounded-2xl border border-border dark:border-[#2b4268] bg-card dark:bg-[#0f182b] shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
            >
              <div className="px-4 py-3 border-b border-border/80 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <FileCode2
                    className="h-4 w-4 text-cyan-600 dark:text-cyan-300 shrink-0"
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
                  className="w-full rounded-lg border border-input dark:border-[#2b4268] bg-background dark:bg-[#09101f] p-3 font-mono text-xs text-foreground placeholder:text-muted-foreground/65 focus:outline-none focus:ring-2 focus:ring-cyan-500/40 resize-y"
                />

                {importError && (
                  <p
                    role="alert"
                    className="text-xs text-rose-600 dark:text-rose-300 font-medium"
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
                  onClick={handleContinueImportModal}
                  className="h-8 px-3.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 dark:bg-[#22d3ee] dark:hover:bg-[#38e0f7] dark:text-[#04151f] text-xs font-semibold cursor-pointer"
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
