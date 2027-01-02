import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileDiff,
  FilePlus2,
  FileX2,
  FoldVertical,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  Loader2,
  Lock,
  MessageSquare,
  MessageSquareText,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Scissors,
  Search,
  Send,
  Server,
  Sparkles,
  Trash2,
  UnfoldVertical,
  WrapText,
  Wrench,
  X,
} from "lucide-react";
import type {
  FileChangeEntry,
  SessionGitFileMeta,
  SessionGitDiffWorktreeScope,
  WorktreeCheckpoint,
} from "../types";
import { getWorkerKindStyle } from "./SessionWorkerPill";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { cn } from "../lib/utils";
import {
  createDiffCommentId,
  formatDiffLineRange,
  parseUnifiedDiff,
  type DiffLineComment,
  type DiffLineSide,
  type ParsedDiffHunk,
  type ParsedDiffLine,
} from "../utils/diffComments";
import {
  DEFAULT_DIFF_SIDEBAR_WIDTH,
  DEFAULT_DIFF_SPLIT_RATIO,
  DIFF_TRUNCATED_MARKER,
  MAX_DIFF_SIDEBAR_WIDTH,
  MIN_DIFF_SIDEBAR_WIDTH,
  buildSplitDiffRows,
  clampDiffSidebarWidth,
  clampDiffSplitRatio,
  filterChangesForWhitespace,
  loadDiffNavMode,
  loadDiffSidebarOpen,
  loadDiffSidebarWidth,
  loadDiffSplitRatio,
  loadDiffViewMode,
  loadDiffWordWrap,
  loadHideWhitespace,
  saveDiffNavMode,
  saveDiffSidebarOpen,
  saveDiffSidebarWidth,
  saveDiffSplitRatio,
  saveDiffViewMode,
  saveDiffWordWrap,
  saveHideWhitespace,
  stripDiffTruncationMarker,
  type DiffNavMode,
  type DiffViewMode,
  type SplitDiffRow,
} from "../utils/diffView";
import { SplitDiffView } from "./SplitDiffView";

export type DiffOmissionReason =
  | "pruned"
  | "lockfile"
  | "truncated"
  | "binary"
  | "too_large"
  | "too_many_files"
  | "omitted";

const LARGE_PR_FILE_THRESHOLD = 8;
const LARGE_DIFF_LINE_THRESHOLD = 300;

export function getDiffOmissionReason(
  entry: FileChangeEntry,
): DiffOmissionReason | null {
  const raw = entry.diffOmittedReason?.trim();
  if (raw) {
    const lower = raw.toLowerCase();
    if (lower === "lockfile") return "lockfile";
    if (lower === "pruned") return "pruned";
    if (lower === "truncated") return "truncated";
    if (lower.includes("binary")) return "binary";
    if (lower.includes("too large")) return "too_large";
    if (lower.includes("too many")) return "too_many_files";
    return "omitted";
  }
  if (entry.pruned && !entry.diff) return "pruned";
  if (entry.diff && entry.diff.trimEnd().endsWith(DIFF_TRUNCATED_MARKER)) {
    return "truncated";
  }
  return null;
}

export function normalizeDiffFilePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function isLockfileOrGeneratedPath(path: string): boolean {
  const norm = normalizeDiffFilePath(path).toLowerCase();
  const base = norm.split("/").pop() ?? norm;
  return (
    base === "cargo.lock" ||
    base === "package-lock.json" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base === "poetry.lock" ||
    base === "composer.lock" ||
    base === "gemfile.lock" ||
    base.endsWith(".lock") ||
    base.endsWith(".min.js") ||
    base.endsWith(".min.css")
  );
}

function loadViewedFiles(scopeKey?: string): Record<string, boolean> {
  if (!scopeKey || typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(`helix:pr-viewed:${scopeKey}`);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v === true) out[k] = true;
      }
      return out;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

function saveViewedFiles(scopeKey: string, map: Record<string, boolean>) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(`helix:pr-viewed:${scopeKey}`, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

export function parseChangesPayload(rawContent: string): FileChangeEntry[] {
  try {
    const raw: unknown = JSON.parse(rawContent);
    let items: unknown[] = [];
    let containerPruned = false;
    if (Array.isArray(raw)) {
      items = raw;
    } else if (raw && typeof raw === "object") {
      const obj = raw as Record<string, unknown>;
      if (Array.isArray(obj.files)) {
        items = obj.files;
        containerPruned = obj.pruned === true;
      }
    }
    return items
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) &&
          typeof item === "object" &&
          typeof (item as Record<string, unknown>).path === "string",
      )
      .map((item) => {
        const added =
          typeof item.added === "number"
            ? item.added
            : typeof item.additions === "number"
              ? item.additions
              : 0;
        const removed =
          typeof item.removed === "number"
            ? item.removed
            : typeof item.deletions === "number"
              ? item.deletions
              : 0;
        const pruned =
          item.pruned === true || (containerPruned && item.pruned !== false);
        const diff = typeof item.diff === "string" ? item.diff : "";
        const diffOmittedReason =
          typeof item.diffOmittedReason === "string"
            ? item.diffOmittedReason
            : pruned && !diff
              ? "pruned"
              : undefined;
        return {
          path: item.path as string,
          status: typeof item.status === "string" ? item.status : "modified",
          added,
          removed,
          diff,
          ...(pruned ? { pruned: true } : {}),
          ...(diffOmittedReason ? { diffOmittedReason } : {}),
        };
      });
  } catch {
    return [];
  }
}

function DiffReasonBadge({
  reason,
  rawReason,
}: {
  reason: DiffOmissionReason;
  rawReason?: string;
}) {
  const { t } = useTranslation("git");
  if (reason === "lockfile") {
    return (
      <span
        title={t("diffReview.omission.badges.lockfileTitle")}
        className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0"
      >
        <Lock className="h-2.5 w-2.5" />
        {t("diffReview.omission.badges.lockfile")}
      </span>
    );
  }
  if (reason === "truncated") {
    return (
      <span
        title={t("diffReview.omission.badges.truncatedTitle")}
        className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300 shrink-0"
      >
        <Scissors className="h-2.5 w-2.5" />
        {t("diffReview.omission.badges.truncated")}
      </span>
    );
  }
  if (reason === "binary") {
    return (
      <span
        title={t("diffReview.omission.badges.binaryTitle")}
        className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0"
      >
        {t("diffReview.omission.badges.binary")}
      </span>
    );
  }
  if (reason === "too_large") {
    return (
      <span
        title={t("diffReview.omission.badges.tooLargeTitle")}
        className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300 shrink-0"
      >
        {t("diffReview.omission.badges.tooLarge")}
      </span>
    );
  }
  if (reason === "too_many_files" || reason === "omitted") {
    return (
      <span
        title={rawReason || t("diffReview.omission.badges.skippedTitle")}
        className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0"
      >
        {rawReason || t("diffReview.omission.badges.skipped")}
      </span>
    );
  }
  return (
    <span
      title={t("diffReview.omission.badges.prunedTitle")}
      className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0"
    >
      <Archive className="h-2.5 w-2.5" />
      {t("diffReview.omission.badges.pruned")}
    </span>
  );
}

export interface FileCommentSummary {
  total: number;
  unresolved: number;
}

interface DiffReviewPanelProps {
  changes: FileChangeEntry[];
  focusedPath?: string | null;
  focusRequestId?: number;
  onCommit?: (message: string) => Promise<string>;
  onGenerateCommitMessage?: () => Promise<string>;
  onCreatePr?: () => Promise<string | void>;
  emptyMessage?: string;
  reviewScopeKey?: string;
  commentsByFile?: Record<string, FileCommentSummary>;
  diffComments?: DiffLineComment[];
  onDiffCommentsChange?: (comments: DiffLineComment[]) => void;
  onSendDiffComments?: (comments: DiffLineComment[]) => Promise<void> | void;
  enableInlineComments?: boolean;
  onHideWhitespaceChange?: (hideWhitespace: boolean) => void;
  onRevertFile?: (filePath: string) => Promise<void>;
  onRevertHunk?: (filePath: string, hunkPatch: string) => Promise<void>;
  onFixFailingChecks?: () => Promise<string | void>;
  onAddressPrReviewComments?: () => Promise<string | void>;
  checkpoints?: WorktreeCheckpoint[];
  onRequestRestoreCheckpoint?: (checkpoint: WorktreeCheckpoint) => void;
  onCreateCheckpoint?: () => Promise<void>;
  remoteWorkerName?: string | null;
  remoteWorkerKind?: string | null;
  remoteWorkingDir?: string | null;
  branch?: string | null;
  baseBranch?: string | null;
  mergeBase?: string | null;
  diffScope?: "branch" | "workingTree" | string;
  onChangeDiffScope?: (scope: "branch" | "workingTree") => void;
  diffError?: string | null;
  fileMeta?: Record<string, SessionGitFileMeta> | null;
  worktrees?: SessionGitDiffWorktreeScope[];
  selectedWorktreeTaskId?: string | null;
  onSelectWorktree?: (taskId: string | null) => void;
  gitActionsDisabled?: boolean;
  onRefresh?: () => Promise<void> | void;
  isRefreshing?: boolean;
  onLoadLargeFileDiff?: (
    filePath: string,
  ) => Promise<FileChangeEntry | null | void>;
}

interface ActiveLineSelection {
  filePath: string;
  side: DiffLineSide;
  anchorLine: number;
  startLine: number;
  endLine: number;
  editingCommentId?: string;
}

interface DiffLineNotesProps {
  activeSelection: ActiveLineSelection | null;
  anchoredNotes: DiffLineComment[];
  showEditor: boolean;
  noteDraft: string;
  onNoteDraftChange: (value: string) => void;
  onSaveEditor: () => void;
  onCancelEditor: () => void;
  onEditNote: (note: DiffLineComment) => void;
  onDeleteNote: (noteId: string) => void;
}

function DiffLineNotes({
  activeSelection,
  anchoredNotes,
  showEditor,
  noteDraft,
  onNoteDraftChange,
  onSaveEditor,
  onCancelEditor,
  onEditNote,
  onDeleteNote,
}: DiffLineNotesProps) {
  const { t } = useTranslation("git");
  if (anchoredNotes.length === 0 && !(showEditor && activeSelection)) {
    return null;
  }
  return (
    <>
      {/* Anchored saved review notes on this line */}
      {anchoredNotes.map((note) => (
        <div
          key={note.id}
          data-testid="diff-anchored-note"
          className="mx-2 my-1.5 rounded-lg border border-sky-500/30 bg-card/95 px-2.5 py-2 font-sans text-xs shadow-xs"
        >
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="inline-flex items-center gap-1.5 text-[10px] font-medium text-sky-600 dark:text-sky-400">
              <MessageSquare className="h-3 w-3 shrink-0" />
              <span className="font-mono">{formatDiffLineRange(note)}</span>
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label={t("diffReview.notes.editNoteAriaLabel", {
                  path: note.filePath,
                  range: formatDiffLineRange(note),
                })}
                onClick={() => onEditNote(note)}
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
              >
                <Pencil className="h-2.5 w-2.5" />
                <span>{t("diffReview.notes.edit")}</span>
              </button>
              <button
                type="button"
                aria-label={t("diffReview.notes.deleteNoteAriaLabel", {
                  path: note.filePath,
                  range: formatDiffLineRange(note),
                })}
                onClick={() => onDeleteNote(note.id)}
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-rose-500 hover:bg-rose-500/10 transition-colors"
              >
                <Trash2 className="h-2.5 w-2.5" />
                <span>{t("diffReview.notes.delete")}</span>
              </button>
            </div>
          </div>
          <p className="text-xs text-foreground whitespace-pre-wrap break-words">
            {note.comment}
          </p>
        </div>
      ))}

      {/* Inline note editor */}
      {showEditor && activeSelection && (
        <div
          data-testid="diff-note-editor"
          className="mx-2 my-1.5 rounded-lg border border-sky-500/45 bg-card p-2.5 font-sans text-xs shadow-sm space-y-2"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-sky-600 dark:text-sky-400">
              <MessageSquare className="h-3 w-3 shrink-0" />
              <span className="font-mono">
                {activeSelection.filePath}:{formatDiffLineRange(activeSelection)}
              </span>
            </span>
            <span className="text-[10px] text-muted-foreground">
              {t("diffReview.notes.expandRangeHint")}
            </span>
          </div>
          <textarea
            autoFocus
            rows={2}
            aria-label={t("diffReview.notes.editorAriaLabel")}
            placeholder={t("diffReview.notes.editorPlaceholder")}
            value={noteDraft}
            onChange={(e) => onNoteDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onCancelEditor();
              } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                onSaveEditor();
              }
            }}
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-sky-500/60 resize-y"
          />
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={onCancelEditor}
              className="h-6 px-2 text-[11px]"
            >
              {t("diffReview.fileRow.cancel")}
            </Button>
            <Button
              type="button"
              size="xs"
              disabled={!noteDraft.trim()}
              onClick={onSaveEditor}
              className="h-6 px-2.5 text-[11px]"
            >
              {activeSelection.editingCommentId
                ? t("diffReview.notes.updateNote")
                : t("diffReview.notes.addNote")}
            </Button>
          </div>
        </div>
      )}
    </>
  );
}

function splitPath(fullPath: string): { name: string; dir: string } {
  const normalized = fullPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) {
    return { name: normalized, dir: "" };
  }
  return {
    name: normalized.slice(idx + 1),
    dir: normalized.slice(0, idx),
  };
}

function StatusIcon({ status }: { status: string }) {
  if (status === "added") {
    return <FilePlus2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />;
  }
  if (status === "deleted") {
    return <FileX2 className="h-3.5 w-3.5 shrink-0 text-rose-500" />;
  }
  if (status === "renamed") {
    return <FileDiff className="h-3.5 w-3.5 shrink-0 text-amber-500" />;
  }
  return <FileCode2 className="h-3.5 w-3.5 shrink-0 text-sky-500" />;
}

export const DiffReviewPanel: React.FC<DiffReviewPanelProps> = ({
  changes,
  focusedPath,
  focusRequestId,
  onCommit,
  onGenerateCommitMessage,
  onCreatePr,
  emptyMessage,
  reviewScopeKey,
  commentsByFile,
  diffComments: controlledDiffComments,
  onDiffCommentsChange,
  onSendDiffComments,
  enableInlineComments,
  onHideWhitespaceChange,
  onRevertFile,
  onRevertHunk,
  onFixFailingChecks,
  onAddressPrReviewComments,
  checkpoints,
  onRequestRestoreCheckpoint,
  onCreateCheckpoint,
  remoteWorkerName = null,
  remoteWorkerKind = null,
  remoteWorkingDir = null,
  branch = null,
  baseBranch = null,
  mergeBase = null,
  diffScope,
  onChangeDiffScope,
  diffError = null,
  fileMeta = null,
  worktrees = [],
  selectedWorktreeTaskId = null,
  onSelectWorktree,
  gitActionsDisabled = false,
  onRefresh,
  isRefreshing = false,
  onLoadLargeFileDiff,
}) => {
  const { t } = useTranslation("git");
  const resolvedEmptyMessage =
    emptyMessage ??
    (diffScope === "branch" && baseBranch
      ? t("diffReview.emptyBranch", { base: baseBranch })
      : branch
        ? t("diffReview.emptyWorkingTree")
        : t("diffReview.emptyDefault"));
  const [viewedFiles, setViewedFiles] = useState<Record<string, boolean>>(() =>
    loadViewedFiles(reviewScopeKey),
  );
  const [viewMode, setViewMode] = useState<DiffViewMode>(() =>
    loadDiffViewMode(),
  );
  const changeViewMode = (mode: DiffViewMode) => {
    setViewMode(mode);
    saveDiffViewMode(mode);
  };
  const [hideWhitespace, setHideWhitespace] = useState<boolean>(() =>
    loadHideWhitespace(),
  );
  const changeHideWhitespace = () => {
    const next = !hideWhitespace;
    setHideWhitespace(next);
    if (next) {
      setConfirmRevertHunkKey(null);
    }
    saveHideWhitespace(next);
    onHideWhitespaceChange?.(next);
  };
  const [wordWrap, setWordWrap] = useState<boolean>(() => loadDiffWordWrap());
  const toggleWordWrap = () => {
    const next = !wordWrap;
    setWordWrap(next);
    saveDiffWordWrap(next);
  };
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    loadDiffSidebarOpen(),
  );
  const toggleSidebarOpen = () => {
    const next = !sidebarOpen;
    setSidebarOpen(next);
    saveDiffSidebarOpen(next);
  };
  const [sidebarWidth, setSidebarWidth] = useState<number>(() =>
    loadDiffSidebarWidth(),
  );
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);
  const sidebarDragCleanupRef = useRef<(() => void) | null>(null);
  const [splitRatio, setSplitRatio] = useState<number>(() =>
    loadDiffSplitRatio(),
  );
  const handleSplitRatioChange = useCallback(
    (nextRatio: number, commit = false) => {
      const clamped = clampDiffSplitRatio(nextRatio);
      setSplitRatio(clamped);
      if (commit) {
        saveDiffSplitRatio(clamped);
      }
    },
    [],
  );
  const handleSplitRatioAdjust = useCallback((delta: number) => {
    setSplitRatio((prev) => {
      const clamped = clampDiffSplitRatio(prev + delta);
      saveDiffSplitRatio(clamped);
      return clamped;
    });
  }, []);
  const handleSplitRatioReset = useCallback(() => {
    setSplitRatio(DEFAULT_DIFF_SPLIT_RATIO);
    saveDiffSplitRatio(DEFAULT_DIFF_SPLIT_RATIO);
  }, []);
  const [navMode, setNavMode] = useState<DiffNavMode>(() => loadDiffNavMode());
  const changeNavMode = (mode: DiffNavMode) => {
    setNavMode(mode);
    saveDiffNavMode(mode);
  };
  const [showCheckpointsList, setShowCheckpointsList] = useState(false);
  const [isCreatingCheckpoint, setIsCreatingCheckpoint] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const parsedDiffCacheRef = useRef<
    Map<
      string,
      {
        raw: string;
        lines: string[];
        hadMarker: boolean;
        hunks: ReturnType<typeof parseUnifiedDiff>["hunks"];
        parsedLines: ParsedDiffLine[];
        splitRows?: SplitDiffRow[];
      }
    >
  >(new Map());
  const [showFileSwitcher, setShowFileSwitcher] = useState(false);
  const [switcherQuery, setSwitcherQuery] = useState("");
  const [sidebarQuery, setSidebarQuery] = useState("");
  const [switcherPos, setSwitcherPos] = useState<{
    top: number;
    left: number;
    width: number;
  } | null>(null);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(
    focusedPath ?? null,
  );
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [loadingLargeFiles, setLoadingLargeFiles] = useState<
    Record<string, boolean>
  >({});
  const [largeFileErrors, setLargeFileErrors] = useState<
    Record<string, string>
  >({});
  const [commitMessage, setCommitMessage] = useState("");
  const [isCommitting, setIsCommitting] = useState(false);
  const [isGeneratingCommit, setIsGeneratingCommit] = useState(false);
  const [isCreatingPr, setIsCreatingPr] = useState(false);
  const [commitStatus, setCommitStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const switcherTriggerRef = useRef<HTMLButtonElement | null>(null);
  const switcherDropdownRef = useRef<HTMLDivElement | null>(null);
  const fileRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const fileCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const suppressScrollSyncUntilRef = useRef<number>(0);
  const filteredChanges = useMemo(
    () => (hideWhitespace ? filterChangesForWhitespace(changes) : changes),
    [changes, hideWhitespace],
  );

  // Inline diff review notes state (supports controlled or uncontrolled usage)
  const [internalComments, setInternalComments] = useState<DiffLineComment[]>([]);
  const draftComments = controlledDiffComments ?? internalComments;
  const updateDraftComments = (
    updater: (prev: DiffLineComment[]) => DiffLineComment[],
  ) => {
    const next = updater(draftComments);
    if (controlledDiffComments === undefined) {
      setInternalComments(next);
    }
    onDiffCommentsChange?.(next);
  };

  const inlineCommentingEnabled =
    enableInlineComments ?? Boolean(onSendDiffComments || onDiffCommentsChange);

  const [activeSelection, setActiveSelection] =
    useState<ActiveLineSelection | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const [isSendingNotes, setIsSendingNotes] = useState(false);
  const [showBatchEditor, setShowBatchEditor] = useState(false);

  // Revert confirmation & loading states
  const [confirmRevertFile, setConfirmRevertFile] = useState<string | null>(null);
  const [revertingFile, setRevertingFile] = useState<string | null>(null);
  const [confirmRevertHunkKey, setConfirmRevertHunkKey] = useState<string | null>(null);
  const [revertingHunkKey, setRevertingHunkKey] = useState<string | null>(null);

  // CI / PR feedback action states
  const [busyPrAction, setBusyPrAction] = useState<"ci" | "pr_comments" | null>(null);
  const [actionStatus, setActionStatus] = useState<{ ok: boolean; text: string } | null>(null);

  // Reload persisted viewed files when reviewScopeKey changes
  useEffect(() => {
    setViewedFiles(loadViewedFiles(reviewScopeKey));
  }, [reviewScopeKey]);

  // Auto-collapse lockfiles, huge diffs (>300 lines) on large PRs (>8 files), and already-viewed files
  useEffect(() => {
    const initialViewed = loadViewedFiles(reviewScopeKey);
    const isLargePr = filteredChanges.length > LARGE_PR_FILE_THRESHOLD;
    const autoMap: Record<string, boolean> = {};
    for (const entry of filteredChanges) {
      if (initialViewed[entry.path]) {
        autoMap[entry.path] = true;
        continue;
      }
      if (isLargePr) {
        const lineCount = entry.diff ? entry.diff.split("\n").length : 0;
        const isLock =
          getDiffOmissionReason(entry) === "lockfile" ||
          isLockfileOrGeneratedPath(entry.path);
        if (isLock || lineCount > LARGE_DIFF_LINE_THRESHOLD) {
          autoMap[entry.path] = true;
        }
      }
    }
    setCollapsed(autoMap);
  }, [filteredChanges, reviewScopeKey]);

  // Clean up any active sidebar resize listeners/styles on unmount.
  useEffect(() => {
    return () => {
      sidebarDragCleanupRef.current?.();
      sidebarDragCleanupRef.current = null;
    };
  }, []);

  // Track container width via ResizeObserver so the left file sidebar auto-hides in narrow panes (<720px).
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const updateWidth = (w: number) => {
      setContainerWidth((prev) => (prev === w ? prev : w));
    };
    updateWidth(el.clientWidth || el.getBoundingClientRect().width || 0);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateWidth(Math.round(entry.contentRect.width));
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Keep activeFilePath valid whenever filteredChanges updates.
  useEffect(() => {
    if (filteredChanges.length === 0) {
      setActiveFilePath(null);
      return;
    }
    setActiveFilePath((prev) => {
      if (prev && filteredChanges.some((c) => c.path === prev)) return prev;
      if (focusedPath && filteredChanges.some((c) => c.path === focusedPath)) {
        return focusedPath;
      }
      return filteredChanges[0].path;
    });
  }, [filteredChanges, focusedPath]);

  useEffect(() => {
    if (!focusedPath) return;
    setActiveFilePath(focusedPath);
    setCollapsed((prev) => ({ ...prev, [focusedPath]: false }));
    suppressScrollSyncUntilRef.current = Date.now() + 600;
    const rafId = requestAnimationFrame(() => {
      const el = fileRefs.current[focusedPath];
      el?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    });
    return () => cancelAnimationFrame(rafId);
  }, [focusedPath, focusRequestId, changes]);

  const jumpToFile = useCallback(
    (path: string) => {
      setActiveFilePath(path);
      setCollapsed((prev) => ({ ...prev, [path]: false }));
      setShowFileSwitcher(false);
      setSwitcherQuery("");
      suppressScrollSyncUntilRef.current = Date.now() + 600;
      if (navMode === "single") {
        scrollContainerRef.current?.scrollTo?.({ top: 0, behavior: "smooth" });
        return;
      }
      requestAnimationFrame(() => {
        fileRefs.current[path]?.scrollIntoView?.({
          behavior: "smooth",
          block: "start",
        });
      });
    },
    [navMode],
  );

  const activeFileIndex = useMemo(() => {
    if (filteredChanges.length === 0) return -1;
    if (!activeFilePath) return 0;
    const idx = filteredChanges.findIndex((c) => c.path === activeFilePath);
    return idx >= 0 ? idx : 0;
  }, [filteredChanges, activeFilePath]);

  const navigateRelativeFile = useCallback(
    (delta: -1 | 1) => {
      if (filteredChanges.length <= 1) return;
      const baseIndex = activeFileIndex >= 0 ? activeFileIndex : 0;
      const nextIndex = Math.max(
        0,
        Math.min(filteredChanges.length - 1, baseIndex + delta),
      );
      if (nextIndex === baseIndex) return;
      const nextEntry = filteredChanges[nextIndex];
      if (nextEntry) {
        jumpToFile(nextEntry.path);
      }
    },
    [activeFileIndex, filteredChanges, jumpToFile],
  );

  // Sync activeFilePath with scroll position via IntersectionObserver in All files mode.
  useEffect(() => {
    if (
      navMode !== "all" ||
      filteredChanges.length <= 1 ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const rootEl = scrollContainerRef.current;
    if (!rootEl) return;
    const visiblePaths = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        if (Date.now() < suppressScrollSyncUntilRef.current) return;
        for (const entry of entries) {
          const path = (entry.target as HTMLElement).dataset.diffFilePath;
          if (!path) continue;
          if (entry.isIntersecting) {
            visiblePaths.add(path);
          } else {
            visiblePaths.delete(path);
          }
        }
        if (visiblePaths.size === 0) return;
        const firstVisible = filteredChanges.find((c) =>
          visiblePaths.has(c.path),
        );
        if (firstVisible) {
          setActiveFilePath(firstVisible.path);
        }
      },
      {
        root: rootEl,
        rootMargin: "-8px 0px -65% 0px",
        threshold: [0, 0.1],
      },
    );
    for (const entry of filteredChanges) {
      const cardEl = fileCardRefs.current[entry.path];
      if (cardEl) observer.observe(cardEl);
    }
    return () => observer.disconnect();
  }, [filteredChanges, navMode]);

  // Keyboard shortcuts: `[` / `]` jump to previous / next file when not typing in an input.
  useEffect(() => {
    if (filteredChanges.length <= 1) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== "[" && e.key !== "]") return;
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable ||
          target.closest?.('[contenteditable="true"]')
        ) {
          return;
        }
      }
      e.preventDefault();
      navigateRelativeFile(e.key === "[" ? -1 : 1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filteredChanges.length, navigateRelativeFile]);

  // Position & dismiss the portaled File Switcher dropdown.
  useEffect(() => {
    if (!showFileSwitcher) return;
    const updatePosition = () => {
      const trigger = switcherTriggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const dropdownWidth = Math.min(
        380,
        Math.max(260, rect.width + 80),
        Math.max(240, window.innerWidth - 16),
      );
      const maxLeft = Math.max(8, window.innerWidth - dropdownWidth - 8);
      const left = Math.max(8, Math.min(rect.left, maxLeft));
      const top = Math.min(rect.bottom + 4, Math.max(8, window.innerHeight - 220));
      setSwitcherPos({ top, left, width: dropdownWidth });
    };
    updatePosition();
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        switcherTriggerRef.current?.contains(target) ||
        switcherDropdownRef.current?.contains(target)
      ) {
        return;
      }
      setShowFileSwitcher(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setShowFileSwitcher(false);
      }
    };
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [showFileSwitcher]);

  const handleLoadLargeFile = async (filePath: string) => {
    if (!onLoadLargeFileDiff || loadingLargeFiles[filePath]) return;
    setLoadingLargeFiles((prev) => ({ ...prev, [filePath]: true }));
    setLargeFileErrors((prev) => {
      if (!(filePath in prev)) return prev;
      const next = { ...prev };
      delete next[filePath];
      return next;
    });
    try {
      await onLoadLargeFileDiff(filePath);
    } catch (err) {
      setLargeFileErrors((prev) => ({
        ...prev,
        [filePath]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setLoadingLargeFiles((prev) => {
        const next = { ...prev };
        delete next[filePath];
        return next;
      });
    }
  };

  const normalizedCommentsMap = useMemo(() => {
    if (!commentsByFile) return null;
    const map: Record<string, FileCommentSummary> = {};
    for (const [k, v] of Object.entries(commentsByFile)) {
      map[normalizeDiffFilePath(k)] = v;
    }
    return map;
  }, [commentsByFile]);

  const toggleViewed = (path: string) => {
    if (!reviewScopeKey) return;
    setViewedFiles((prev) => {
      const nextViewed = !prev[path];
      const next = { ...prev, [path]: nextViewed };
      if (!nextViewed) delete next[path];
      saveViewedFiles(reviewScopeKey, next);
      setCollapsed((cur) => ({ ...cur, [path]: nextViewed }));
      return next;
    });
  };

  const resolvedScope = diffScope === "branch" ? "branch" : "workingTree";
  const fileMetaMap = fileMeta ?? null;
  const activeWorktreesWithChanges = worktrees.filter(
    (wt) => wt.changedFiles > 0,
  );
  const showActiveWorktreeEmptyState =
    changes.length === 0 &&
    !selectedWorktreeTaskId &&
    activeWorktreesWithChanges.length > 0;
  const allEntriesCommittedOnly =
    filteredChanges.length > 0 &&
    filteredChanges.every((entry) => {
      const meta = fileMetaMap?.[entry.path];
      return Boolean(meta && meta.committed && !meta.uncommitted);
    });
  const commitFormVisible =
    !gitActionsDisabled && !allEntriesCommittedOnly;
  const canToggleScope = Boolean(
    branch && baseBranch && mergeBase && onChangeDiffScope,
  );
  const showBranchContext = Boolean(branch || diffError);
  const worktreeScopes =
    worktrees.length > 0 ? (
      <div
        data-testid="diff-worktree-scopes"
        className="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 md:py-1.5"
      >
        <div className="flex items-center flex-wrap gap-1">
          <span className="inline-flex items-center gap-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground mr-0.5 shrink-0">
            <GitBranch className="h-3 w-3" aria-hidden="true" />
            {t("diffReview.worktrees.label")}
          </span>
          <button
            type="button"
            data-testid="diff-worktree-scope-integration"
            aria-pressed={selectedWorktreeTaskId === null}
            disabled={isRefreshing}
            onClick={() => onSelectWorktree?.(null)}
            className={cn(
              "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors disabled:opacity-50 shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selectedWorktreeTaskId === null
                ? "border-primary/40 bg-primary/15 text-primary font-medium"
                : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
            )}
          >
            <span>{t("diffReview.worktrees.integration")}</span>
          </button>
          {worktrees.map((wt) => (
            <button
              key={wt.taskId}
              type="button"
              data-testid={`diff-worktree-scope-${wt.taskId}`}
              aria-pressed={selectedWorktreeTaskId === wt.taskId}
              disabled={isRefreshing}
              title={
                wt.title ||
                t("diffReview.worktrees.taskFallback", {
                  taskKey: wt.taskKey,
                })
              }
              onClick={() => onSelectWorktree?.(wt.taskId)}
              className={cn(
                "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors disabled:opacity-50 min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                selectedWorktreeTaskId === wt.taskId
                  ? "border-primary/40 bg-primary/15 text-primary font-medium"
                  : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
              )}
            >
              <GitBranch className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span className="font-mono truncate max-w-[200px]">
                {wt.branch}
              </span>
              {wt.inProgress && (
                <span className="shrink-0">
                  · {t("diffReview.worktrees.inProgress")}
                </span>
              )}
              <span className="shrink-0">
                ·{" "}
                {t("diffReview.worktrees.filesChanged", {
                  count: wt.changedFiles,
                })}
              </span>
            </button>
          ))}
        </div>
      </div>
    ) : null;
  const branchContext = showBranchContext ? (
    <div className="space-y-1.5" data-testid="diff-branch-context">
      {branch && (
        <div className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-2 md:py-1.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-1.5 min-w-0 text-[11px]">
              <GitBranch
                className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <span
                className="font-medium text-foreground truncate"
                data-testid="diff-branch-name"
              >
                {branch}
              </span>
              {resolvedScope === "branch" && baseBranch ? (
                <>
                  <span className="text-muted-foreground">vs</span>
                  <span
                    className="font-medium text-foreground truncate"
                    data-testid="diff-base-branch"
                  >
                    {baseBranch}
                  </span>
                  {mergeBase && (
                    <span
                      className="font-mono text-[10px] text-muted-foreground"
                      data-testid="diff-merge-base"
                      title={t("diffReview.branchContext.mergeBase", {
                        sha: mergeBase,
                      })}
                    >
                      @ {mergeBase.slice(0, 8)}
                    </span>
                  )}
                </>
              ) : (
                <span className="text-muted-foreground">
                  · {t("diffReview.branchContext.workingTree")}
                </span>
              )}
            </div>
            {canToggleScope && (
              <div
                role="group"
                aria-label={t("diffReview.branchContext.ariaLabel")}
                className="inline-flex items-center rounded-md border border-border/70 bg-background/60 p-0.5 text-[10px] shrink-0"
              >
                <button
                  type="button"
                  data-testid="diff-scope-branch"
                  aria-pressed={resolvedScope === "branch"}
                  disabled={isRefreshing}
                  onClick={() => onChangeDiffScope?.("branch")}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors disabled:opacity-50",
                    resolvedScope === "branch"
                      ? "bg-primary/15 text-primary font-medium"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("diffReview.branchContext.branchScope", {
                    base: baseBranch,
                  })}
                </button>
                <button
                  type="button"
                  data-testid="diff-scope-working-tree"
                  aria-pressed={resolvedScope === "workingTree"}
                  disabled={isRefreshing}
                  onClick={() => onChangeDiffScope?.("workingTree")}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors disabled:opacity-50",
                    resolvedScope === "workingTree"
                      ? "bg-primary/15 text-primary font-medium"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("diffReview.branchContext.workingTreeScope")}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {worktreeScopes}
      {diffError && (
        <div
          role="alert"
          data-testid="diff-error-banner"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          <span className="min-w-0 break-words">{diffError}</span>
          {onRefresh && (
            <button
              type="button"
              disabled={isRefreshing}
              onClick={() => void onRefresh()}
              className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-destructive/10 disabled:opacity-50 shrink-0"
            >
              <RefreshCw
                className={cn("h-3 w-3", isRefreshing && "animate-spin")}
              />
              <span>{t("diffReview.refreshDiff")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  ) : null;

  const renderDiffViewControls = () => (
    <div className="flex items-center gap-1.5 flex-wrap">
      <div
        role="group"
        aria-label={t("diffReview.viewMode.ariaLabel")}
        className="inline-flex items-center rounded-md border border-border/70 bg-background/60 p-0.5 text-[10px] shrink-0"
      >
        <button
          type="button"
          data-testid="diff-view-mode-unified"
          aria-pressed={viewMode === "unified"}
          title={t("diffReview.viewMode.unifiedTitle")}
          onClick={() => changeViewMode("unified")}
          className={cn(
            "rounded px-1.5 py-0.5 transition-colors",
            viewMode === "unified"
              ? "bg-primary/15 text-primary font-medium"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {t("diffReview.viewMode.unified")}
        </button>
        <button
          type="button"
          data-testid="diff-view-mode-split"
          aria-pressed={viewMode === "split"}
          title={t("diffReview.viewMode.splitTitle")}
          onClick={() => changeViewMode("split")}
          className={cn(
            "rounded px-1.5 py-0.5 transition-colors",
            viewMode === "split"
              ? "bg-primary/15 text-primary font-medium"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {t("diffReview.viewMode.split")}
        </button>
      </div>
      <button
        type="button"
        data-testid="diff-hide-whitespace"
        aria-pressed={hideWhitespace}
        title={t("diffReview.hideWhitespace.title")}
        onClick={changeHideWhitespace}
        className={cn(
          "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors shrink-0",
          hideWhitespace
            ? "border-primary/30 bg-primary/15 text-primary font-medium"
            : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
        )}
      >
        {t("diffReview.hideWhitespace.label")}
      </button>
      <button
        type="button"
        data-testid="diff-word-wrap"
        aria-pressed={wordWrap}
        title={t("diffReview.wordWrap.title")}
        onClick={toggleWordWrap}
        className={cn(
          "inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors shrink-0",
          wordWrap
            ? "border-primary/30 bg-primary/15 text-primary font-medium"
            : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
        )}
      >
        <WrapText className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
        <span>{t("diffReview.wordWrap.label")}</span>
      </button>
    </div>
  );

  if (filteredChanges.length === 0) {
    return (
      <div
        ref={rootRef}
        data-testid="diff-review-root"
        className="flex h-full min-h-0 flex-col overflow-hidden text-xs min-w-0"
      >
        <div
          data-testid="diff-pinned-toolbar"
          className="shrink-0 border-b border-border/70 bg-muted/25 px-2.5 py-2 space-y-1.5"
        >
          {remoteWorkerName && (
            <div
              data-testid="diff-remote-worker-banner"
              className={cn(
                "flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-[11px]",
                getWorkerKindStyle(remoteWorkerKind).banner,
              )}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <Server className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="font-medium truncate">{remoteWorkerName}</span>
                {remoteWorkingDir && (
                  <span
                    className="font-mono text-[10px] opacity-80 truncate"
                    title={remoteWorkingDir}
                  >
                    · {remoteWorkingDir}
                  </span>
                )}
              </div>
              {onRefresh && (
                <button
                  type="button"
                  aria-label={t("diffReview.refreshGitDiffAriaLabel")}
                  disabled={isRefreshing}
                  onClick={() => void onRefresh()}
                  className="p-1 rounded hover:bg-black/10 dark:hover:bg-white/10 disabled:opacity-50 shrink-0"
                >
                  <RefreshCw
                    className={cn("h-3 w-3", isRefreshing && "animate-spin")}
                  />
                </button>
              )}
            </div>
          )}
          {branchContext}
          <div className="flex items-center justify-between gap-2 flex-wrap">
            {renderDiffViewControls()}
            {onRefresh && !remoteWorkerName && (
              <button
                type="button"
                aria-label={t("diffReview.refreshGitDiffAriaLabel")}
                title={t("diffReview.refreshDiff")}
                disabled={isRefreshing}
                onClick={() => void onRefresh()}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:bg-background/60 disabled:opacity-50 transition-colors"
              >
                <RefreshCw
                  className={cn("h-3 w-3", isRefreshing && "animate-spin")}
                />
                <span className="hidden sm:inline">
                  {t("diffReview.refreshDiff")}
                </span>
              </button>
            )}
          </div>
        </div>
        <div
          ref={scrollContainerRef}
          data-testid="diff-scroll-body"
          className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-3"
        >
        {isRefreshing ? (
          <div
            data-testid="diff-loading"
            className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground"
          >
            <Loader2 className="h-5 w-5 animate-spin" />
            <p>{t("diffReview.loading")}</p>
          </div>
        ) : diffError ? null : showActiveWorktreeEmptyState ? (
          <div
            data-testid="diff-active-worktree-empty"
            className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground"
          >
            <GitBranch className="h-6 w-6 opacity-50" />
            {activeWorktreesWithChanges.map((wt) => (
              <div
                key={wt.taskId}
                data-testid={`diff-active-worktree-${wt.taskId}`}
                className="flex flex-col items-center gap-1.5"
              >
                <p>
                  {t("diffReview.worktrees.emptyIntegrationWithActive", {
                    branch: wt.branch,
                    count: wt.changedFiles,
                  })}
                </p>
                {onSelectWorktree && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={isRefreshing}
                    data-testid={`diff-view-worktree-${wt.taskId}`}
                    onClick={() => onSelectWorktree(wt.taskId)}
                    className="gap-1.5"
                  >
                    <GitBranch className="h-3 w-3" aria-hidden="true" />
                    <span>{t("diffReview.worktrees.viewWorktreeDiff")}</span>
                  </Button>
                )}
              </div>
            ))}
            {onRefresh && !remoteWorkerName && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isRefreshing}
                onClick={() => void onRefresh()}
                className="mt-1 gap-1.5"
              >
                <RefreshCw
                  className={cn("h-3 w-3", isRefreshing && "animate-spin")}
                />
                <span>{t("diffReview.refreshDiff")}</span>
              </Button>
            )}
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground">
            <FileDiff className="h-6 w-6 opacity-50" />
            <p>{resolvedEmptyMessage}</p>
            {hideWhitespace && changes.length > 0 && (
              <p className="text-[11px] text-muted-foreground">
                {t("diffReview.hideWhitespace.emptyHint")}
              </p>
            )}
            {onRefresh && !remoteWorkerName && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isRefreshing}
                onClick={() => void onRefresh()}
                className="mt-1 gap-1.5"
              >
                <RefreshCw
                  className={cn("h-3 w-3", isRefreshing && "animate-spin")}
                />
                <span>{t("diffReview.refreshDiff")}</span>
              </Button>
            )}
          </div>
        )}
        {checkpoints && checkpoints.length > 0 && onRequestRestoreCheckpoint && (
          <div
            data-testid="diff-checkpoints-section"
            className="rounded-md border border-border/70 bg-card/50 overflow-hidden"
          >
            <div className="flex items-center justify-between px-2.5 py-1.5 border-b border-border/60 bg-muted/40">
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <History className="h-3.5 w-3.5 text-primary" />
                {t("diffReview.checkpoints.titleWithCount", {
                  count: checkpoints.length,
                })}
              </span>
              {onCreateCheckpoint && (
                <button
                  type="button"
                  disabled={isCreatingCheckpoint}
                  onClick={async () => {
                    setIsCreatingCheckpoint(true);
                    try {
                      await onCreateCheckpoint();
                    } finally {
                      setIsCreatingCheckpoint(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:bg-background/60 transition-colors"
                >
                  <Plus className="h-3 w-3" />
                  <span>{t("diffReview.checkpoints.saveSnapshot")}</span>
                </button>
              )}
            </div>
            <div className="max-h-48 overflow-y-auto divide-y divide-border/50">
              {checkpoints.map((cp) => (
                <div
                  key={cp.id}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-foreground">
                      {cp.promptPreview ||
                        t("diffReview.checkpoints.defaultLabel")}
                    </div>
                    <div className="font-mono text-[10px] text-muted-foreground">
                      {cp.commitSha.slice(0, 8)} ·{" "}
                      {t("diffReview.checkpoints.filesCount", {
                        count: cp.changedFilesCount,
                      })}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    data-testid="diff-restore-checkpoint-btn"
                    onClick={() => onRequestRestoreCheckpoint(cp)}
                    className="shrink-0 h-6 px-2 text-[11px] gap-1"
                  >
                    <RotateCcw className="h-3 w-3" />
                    {t("diffReview.checkpoints.restore")}
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}
        </div>
      </div>
    );
  }

  const totalAdded = filteredChanges.reduce((sum, c) => sum + (c.added ?? 0), 0);
  const totalRemoved = filteredChanges.reduce((sum, c) => sum + (c.removed ?? 0), 0);
  const viewedCount = reviewScopeKey
    ? filteredChanges.filter((c) => viewedFiles[c.path]).length
    : 0;
  const viewedPercent =
    filteredChanges.length > 0
      ? Math.round((viewedCount / filteredChanges.length) * 100)
      : 0;

  const isWideContainer = containerWidth >= 720;
  const showFileSidebar = sidebarOpen && isWideContainer && filteredChanges.length > 0;
  const effectiveMaxSidebarWidth =
    containerWidth > 0
      ? Math.max(
          MIN_DIFF_SIDEBAR_WIDTH,
          Math.min(MAX_DIFF_SIDEBAR_WIDTH, Math.floor(containerWidth * 0.45)),
        )
      : MAX_DIFF_SIDEBAR_WIDTH;
  const effectiveSidebarWidth = clampDiffSidebarWidth(
    sidebarWidth,
    effectiveMaxSidebarWidth,
  );
  const handleSidebarResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    sidebarDragCleanupRef.current?.();

    const handleEl = e.currentTarget;
    const pointerId = e.pointerId;
    try {
      handleEl.setPointerCapture?.(pointerId);
    } catch {
      // Ignore if pointer capture is unavailable (e.g. synthetic events)
    }

    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    setIsResizingSidebar(true);

    const startX = e.clientX;
    const startWidth = effectiveSidebarWidth;
    let latestWidth = startWidth;

    const onMove = (ev: PointerEvent) => {
      if (
        typeof pointerId === "number" &&
        typeof ev.pointerId === "number" &&
        ev.pointerId !== pointerId
      ) {
        return;
      }
      latestWidth = clampDiffSidebarWidth(
        startWidth + (ev.clientX - startX),
        effectiveMaxSidebarWidth,
      );
      setSidebarWidth(latestWidth);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      try {
        handleEl.releasePointerCapture?.(pointerId);
      } catch {
        // Ignore
      }
      setIsResizingSidebar(false);
      sidebarDragCleanupRef.current = null;
    };

    const onEnd = (ev: PointerEvent) => {
      if (
        typeof pointerId === "number" &&
        typeof ev.pointerId === "number" &&
        ev.pointerId !== pointerId
      ) {
        return;
      }
      cleanup();
      saveDiffSidebarWidth(latestWidth);
    };

    sidebarDragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };
  const resetSidebarWidth = () => {
    const next = clampDiffSidebarWidth(
      DEFAULT_DIFF_SIDEBAR_WIDTH,
      effectiveMaxSidebarWidth,
    );
    setSidebarWidth(next);
    saveDiffSidebarWidth(next);
  };
  const handleSidebarDividerKeyDown = (
    e: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    const step = e.shiftKey ? 40 : 20;
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setSidebarWidth((prev) => {
        const current = clampDiffSidebarWidth(prev, effectiveMaxSidebarWidth);
        const next = clampDiffSidebarWidth(
          current - step,
          effectiveMaxSidebarWidth,
        );
        saveDiffSidebarWidth(next);
        return next;
      });
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setSidebarWidth((prev) => {
        const current = clampDiffSidebarWidth(prev, effectiveMaxSidebarWidth);
        const next = clampDiffSidebarWidth(
          current + step,
          effectiveMaxSidebarWidth,
        );
        saveDiffSidebarWidth(next);
        return next;
      });
    } else if (e.key === "Home") {
      e.preventDefault();
      resetSidebarWidth();
    }
  };
  const resolvedActiveIndex = activeFileIndex >= 0 ? activeFileIndex : 0;
  const activeEntry = filteredChanges[resolvedActiveIndex] ?? filteredChanges[0];
  const activeEntryParts = activeEntry ? splitPath(activeEntry.path) : null;
  const normalizedSwitcherQuery = switcherQuery.trim().toLowerCase();
  const switcherFiles = normalizedSwitcherQuery
    ? filteredChanges.filter((c) =>
        c.path.toLowerCase().includes(normalizedSwitcherQuery),
      )
    : filteredChanges;
  const normalizedSidebarQuery = sidebarQuery.trim().toLowerCase();
  const sidebarFiles = normalizedSidebarQuery
    ? filteredChanges.filter((c) =>
        c.path.toLowerCase().includes(normalizedSidebarQuery),
      )
    : filteredChanges;
  const visibleChanges =
    navMode === "single" && activeEntry ? [activeEntry] : filteredChanges;
  const allCollapsed =
    visibleChanges.length > 0 &&
    visibleChanges.every((c) => collapsed[c.path] === true);
  const toggleAllCollapsed = () => {
    const nextState = !allCollapsed;
    const next: Record<string, boolean> = { ...collapsed };
    for (const c of visibleChanges) {
      next[c.path] = nextState;
    }
    setCollapsed(next);
  };
  const prunedCount = filteredChanges.filter(
    (c) => getDiffOmissionReason(c) === "pruned",
  ).length;
  const allDiffsOmitted =
    prunedCount > 0 &&
    filteredChanges.every((c) => !c.diff || !c.diff.trim());

  const renderCreatePrButton = () =>
    onCreatePr ? (
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={isCreatingPr}
        onClick={async () => {
          setIsCreatingPr(true);
          setCommitStatus(null);
          try {
            const msg = await onCreatePr();
            if (msg) setCommitStatus({ ok: true, text: msg });
          } catch (err) {
            setCommitStatus({ ok: false, text: String(err) });
          } finally {
            setIsCreatingPr(false);
          }
        }}
        className="h-9 md:h-7 px-2.5 shrink-0"
        title={t("diffReview.commit.createPrTitle")}
      >
        <GitPullRequest className="h-3.5 w-3.5" />
        {isCreatingPr
          ? t("diffReview.commit.creatingPr")
          : t("diffReview.commit.pushAndPr")}
      </Button>
    ) : null;

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onCommit || !commitMessage.trim() || isCommitting) return;
    setIsCommitting(true);
    setCommitStatus(null);
    try {
      const sha = await onCommit(commitMessage.trim());
      setCommitMessage("");
      setCommitStatus({
        ok: true,
        text: t("diffReview.commit.committed", { sha }),
      });
    } catch (err) {
      setCommitStatus({ ok: false, text: String(err) });
    } finally {
      setIsCommitting(false);
    }
  };

  const renderFileStatusPill = (status: string) => {
    const map: Record<string, { label: string; cls: string }> = {
      added: {
        label: "A",
        cls: "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
      },
      deleted: {
        label: "D",
        cls: "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-400",
      },
      renamed: {
        label: "R",
        cls: "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-400",
      },
      modified: {
        label: "M",
        cls: "border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-400",
      },
    };
    const info = map[status] ?? map.modified;
    return (
      <span
        className={cn(
          "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-[9px] font-semibold",
          info.cls,
        )}
      >
        {info.label}
      </span>
    );
  };

  return (
    <div
      ref={rootRef}
      data-testid="diff-review-root"
      className="flex h-full min-h-0 flex-col overflow-hidden text-xs min-w-0"
    >
      {/* Pinned slim toolbar */}
      <div
        data-testid="diff-pinned-toolbar"
        className="shrink-0 border-b border-border/70 bg-muted/25 px-2.5 py-1.5 space-y-1.5"
      >
        {remoteWorkerName && (
          <div
            data-testid="diff-remote-worker-banner"
            className={cn(
              "flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-[11px]",
              getWorkerKindStyle(remoteWorkerKind).banner,
            )}
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <Server className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="font-medium truncate">{remoteWorkerName}</span>
              {remoteWorkingDir && (
                <span
                  className="font-mono text-[10px] opacity-80 truncate"
                  title={remoteWorkingDir}
                >
                  · {remoteWorkingDir}
                </span>
              )}
            </div>
            {onRefresh && (
              <button
                type="button"
                aria-label={t("diffReview.refreshGitDiffAriaLabel")}
                disabled={isRefreshing}
                onClick={() => void onRefresh()}
                className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 disabled:opacity-50 shrink-0"
              >
                <RefreshCw
                  className={cn("h-3 w-3", isRefreshing && "animate-spin")}
                />
              </button>
            )}
          </div>
        )}

        {diffError && (
          <div
            role="alert"
            data-testid="diff-error-banner"
            className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
          >
            <span className="min-w-0 break-words">{diffError}</span>
            {onRefresh && (
              <button
                type="button"
                disabled={isRefreshing}
                onClick={() => void onRefresh()}
                className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-destructive/10 disabled:opacity-50 shrink-0"
              >
                <RefreshCw
                  className={cn("h-3 w-3", isRefreshing && "animate-spin")}
                />
                <span>{t("diffReview.refreshDiff")}</span>
              </button>
            )}
          </div>
        )}

        {/* Row 1: Combined Branch Context + Summary Stats + Scope & Utility Controls */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <button
              type="button"
              data-testid="diff-sidebar-toggle"
              aria-pressed={showFileSidebar}
              aria-label={t("diffReview.sidebar.toggleAriaLabel")}
              title={
                isWideContainer
                  ? showFileSidebar
                    ? t("diffReview.sidebar.hideTitle")
                    : t("diffReview.sidebar.showTitle")
                  : t("diffReview.sidebar.narrowHint")
              }
              disabled={!isWideContainer}
              onClick={toggleSidebarOpen}
              className={cn(
                "inline-flex h-6 w-6 items-center justify-center rounded border transition-colors shrink-0 disabled:opacity-40 disabled:cursor-not-allowed",
                showFileSidebar
                  ? "border-primary/35 bg-primary/15 text-primary"
                  : "border-border/70 bg-background/60 text-muted-foreground hover:text-foreground",
              )}
            >
              <PanelLeft className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            {branch && (
              <div
                data-testid="diff-branch-context"
                className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/60 px-2 py-0.5 text-[11px] min-w-0 max-w-full"
              >
                <GitBranch
                  className="h-3 w-3 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span
                  className="font-medium text-foreground truncate max-w-[140px]"
                  data-testid="diff-branch-name"
                  title={branch}
                >
                  {branch}
                </span>
                {resolvedScope === "branch" && baseBranch ? (
                  <>
                    <span className="text-muted-foreground">vs</span>
                    <span
                      className="font-medium text-foreground truncate max-w-[100px]"
                      data-testid="diff-base-branch"
                      title={baseBranch}
                    >
                      {baseBranch}
                    </span>
                    {mergeBase && (
                      <span
                        className="font-mono text-[10px] text-muted-foreground hidden sm:inline"
                        data-testid="diff-merge-base"
                        title={t("diffReview.branchContext.mergeBase", {
                          sha: mergeBase,
                        })}
                      >
                        @ {mergeBase.slice(0, 8)}
                      </span>
                    )}
                  </>
                ) : (
                  <span className="text-muted-foreground">
                    · {t("diffReview.branchContext.workingTree")}
                  </span>
                )}
              </div>
            )}

            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-medium text-foreground text-[11px]">
                {t("diffReview.summary.filesChanged", {
                  count: filteredChanges.length,
                })}
              </span>
              <span className="flex items-center gap-1 font-mono text-[11px] tabular-nums">
                <span className="text-emerald-600 dark:text-emerald-400">
                  +{totalAdded}
                </span>
                <span className="text-rose-600 dark:text-rose-400">
                  -{totalRemoved}
                </span>
              </span>
              {reviewScopeKey && (
                <span
                  className="inline-flex items-center text-[11px] text-muted-foreground tabular-nums"
                  aria-label={t("diffReview.summary.viewedAriaLabel", {
                    viewed: viewedCount,
                    total: filteredChanges.length,
                  })}
                >
                  ·{" "}
                  <span className="ml-1 font-medium text-foreground">
                    {t("diffReview.summary.viewedCount", {
                      viewed: viewedCount,
                      total: filteredChanges.length,
                    })}
                  </span>
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {canToggleScope && (
              <div
                role="group"
                aria-label={t("diffReview.branchContext.ariaLabel")}
                className="inline-flex items-center rounded-md border border-border/70 bg-background/60 p-0.5 text-[10px] shrink-0"
              >
                <button
                  type="button"
                  data-testid="diff-scope-branch"
                  aria-pressed={resolvedScope === "branch"}
                  disabled={isRefreshing}
                  onClick={() => onChangeDiffScope?.("branch")}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors disabled:opacity-50",
                    resolvedScope === "branch"
                      ? "bg-primary/15 text-primary font-medium"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("diffReview.branchContext.branchScope", {
                    base: baseBranch,
                  })}
                </button>
                <button
                  type="button"
                  data-testid="diff-scope-working-tree"
                  aria-pressed={resolvedScope === "workingTree"}
                  disabled={isRefreshing}
                  onClick={() => onChangeDiffScope?.("workingTree")}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors disabled:opacity-50",
                    resolvedScope === "workingTree"
                      ? "bg-primary/15 text-primary font-medium"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("diffReview.branchContext.workingTreeScope")}
                </button>
              </div>
            )}

            {checkpoints &&
              checkpoints.length > 0 &&
              onRequestRestoreCheckpoint && (
                <button
                  type="button"
                  data-testid="diff-checkpoints-toggle"
                  onClick={() => setShowCheckpointsList((v) => !v)}
                  aria-expanded={showCheckpointsList}
                  className={cn(
                    "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] transition-colors",
                    showCheckpointsList
                      ? "bg-primary/15 text-primary font-medium"
                      : "text-muted-foreground hover:text-foreground hover:bg-background/60",
                  )}
                >
                  <History className="h-3 w-3" />
                  <span>
                    {t("diffReview.summary.checkpointsButton", {
                      count: checkpoints.length,
                    })}
                  </span>
                </button>
              )}

            {navMode === "all" && filteredChanges.length > 1 && (
              <button
                type="button"
                onClick={toggleAllCollapsed}
                title={
                  allCollapsed
                    ? t("diffReview.summary.expandAllTitle")
                    : t("diffReview.summary.collapseAllTitle")
                }
                aria-label={
                  allCollapsed
                    ? t("diffReview.summary.expandAllTitle")
                    : t("diffReview.summary.collapseAllTitle")
                }
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground hover:bg-background/60 transition-colors"
              >
                {allCollapsed ? (
                  <>
                    <UnfoldVertical className="h-3 w-3" />
                    <span className="hidden sm:inline">
                      {t("diffReview.summary.expandAll")}
                    </span>
                  </>
                ) : (
                  <>
                    <FoldVertical className="h-3 w-3" />
                    <span className="hidden sm:inline">
                      {t("diffReview.summary.collapseAll")}
                    </span>
                  </>
                )}
              </button>
            )}

            {onRefresh && !remoteWorkerName && (
              <button
                type="button"
                aria-label={t("diffReview.refreshGitDiffAriaLabel")}
                title={t("diffReview.refreshDiff")}
                disabled={isRefreshing}
                onClick={() => void onRefresh()}
                className="inline-flex items-center gap-1 rounded border border-border/70 bg-background/60 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground disabled:opacity-50 transition-colors"
              >
                <RefreshCw
                  className={cn("h-3 w-3", isRefreshing && "animate-spin")}
                />
                <span className="hidden sm:inline">
                  {t("diffReview.refreshDiff")}
                </span>
              </button>
            )}
          </div>
        </div>

        {worktreeScopes}

        {/* Row 2: Sticky File Switcher + All/Single Focus + Diff View Controls */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div
            data-testid="diff-file-switcher"
            className="inline-flex items-center rounded-md border border-border/70 bg-background/80 min-w-0 max-w-full"
          >
            <button
              type="button"
              data-testid="diff-file-prev"
              aria-label={t("diffReview.fileSwitcher.prevAriaLabel")}
              title={t("diffReview.fileSwitcher.prevTitle")}
              disabled={resolvedActiveIndex <= 0}
              onClick={() => navigateRelativeFile(-1)}
              className="inline-flex h-6 w-6 items-center justify-center border-r border-border/60 text-muted-foreground hover:text-foreground hover:bg-muted/50 disabled:opacity-35 disabled:cursor-not-allowed rounded-l-md transition-colors shrink-0"
            >
              <ArrowLeft className="h-3 w-3" />
            </button>
            <button
              ref={switcherTriggerRef}
              type="button"
              data-testid="diff-file-switcher-trigger"
              aria-expanded={showFileSwitcher}
              aria-haspopup="listbox"
              aria-label={t("diffReview.fileSwitcher.triggerAriaLabel", {
                file: activeEntryParts?.name ?? "",
                current: resolvedActiveIndex + 1,
                total: filteredChanges.length,
              })}
              onClick={() => setShowFileSwitcher((v) => !v)}
              className="inline-flex h-6 items-center gap-1.5 px-2 text-[11px] min-w-0 max-w-[230px] sm:max-w-[280px] text-foreground hover:bg-muted/50 transition-colors"
            >
              {activeEntry && <StatusIcon status={activeEntry.status} />}
              <span className="font-mono truncate">
                {activeEntryParts?.name ?? ""}
              </span>
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                ({resolvedActiveIndex + 1}/{filteredChanges.length})
              </span>
              <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
            </button>
            <button
              type="button"
              data-testid="diff-file-next"
              aria-label={t("diffReview.fileSwitcher.nextAriaLabel")}
              title={t("diffReview.fileSwitcher.nextTitle")}
              disabled={resolvedActiveIndex >= filteredChanges.length - 1}
              onClick={() => navigateRelativeFile(1)}
              className="inline-flex h-6 w-6 items-center justify-center border-l border-border/60 text-muted-foreground hover:text-foreground hover:bg-muted/50 disabled:opacity-35 disabled:cursor-not-allowed rounded-r-md transition-colors shrink-0"
            >
              <ArrowRight className="h-3 w-3" />
            </button>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            {filteredChanges.length > 1 && (
              <div
                role="group"
                aria-label={t("diffReview.navMode.ariaLabel")}
                className="inline-flex items-center rounded-md border border-border/70 bg-background/60 p-0.5 text-[10px] shrink-0"
              >
                <button
                  type="button"
                  data-testid="diff-nav-mode-all"
                  aria-pressed={navMode === "all"}
                  title={t("diffReview.navMode.allTitle")}
                  onClick={() => changeNavMode("all")}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors",
                    navMode === "all"
                      ? "bg-primary/15 text-primary font-medium"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("diffReview.navMode.all")}
                </button>
                <button
                  type="button"
                  data-testid="diff-nav-mode-single"
                  aria-pressed={navMode === "single"}
                  title={t("diffReview.navMode.singleTitle")}
                  onClick={() => changeNavMode("single")}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors",
                    navMode === "single"
                      ? "bg-primary/15 text-primary font-medium"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {t("diffReview.navMode.single")}
                </button>
              </div>
            )}
            {renderDiffViewControls()}
          </div>
        </div>

        {reviewScopeKey && (
          <div className="h-1 w-full rounded-full bg-background/80 overflow-hidden">
            <div
              className={cn(
                "h-full rounded-full transition-all duration-200",
                viewedPercent === 100 ? "bg-emerald-500" : "bg-primary",
              )}
              style={{ width: `${viewedPercent}%` }}
            />
          </div>
        )}
      </div>

      {/* Portaled File Switcher Dropdown */}
      {showFileSwitcher &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={switcherDropdownRef}
            data-testid="diff-file-switcher-dropdown"
            aria-label={t("diffReview.fileIndex.ariaLabel")}
            style={
              switcherPos
                ? {
                    position: "fixed",
                    top: switcherPos.top,
                    left: switcherPos.left,
                    width: switcherPos.width,
                  }
                : { position: "fixed", top: 64, left: 16, width: 320 }
            }
            className="z-[100] rounded-lg border border-border bg-popover text-popover-foreground shadow-xl overflow-hidden flex flex-col max-h-[60vh]"
          >
            <div className="p-2 border-b border-border/70 bg-muted/20">
              <div className="relative">
                <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-2" />
                <Input
                  autoFocus
                  aria-label={t("diffReview.fileIndex.filterAriaLabel")}
                  placeholder={t("diffReview.fileIndex.filterPlaceholder", {
                    count: filteredChanges.length,
                  })}
                  value={switcherQuery}
                  onChange={(e) => setSwitcherQuery(e.target.value)}
                  className="h-7 pl-8 pr-7 text-xs"
                />
                {switcherQuery && (
                  <button
                    type="button"
                    aria-label={t("diffReview.fileIndex.clearFilterAriaLabel")}
                    onClick={() => setSwitcherQuery("")}
                    className="absolute right-2 top-1.5 text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
            <div className="overflow-y-auto divide-y divide-border/40">
              {switcherFiles.length === 0 ? (
                <div className="p-3 text-center text-[11px] text-muted-foreground">
                  {t("diffReview.fileIndex.noMatch", { query: switcherQuery })}
                </div>
              ) : (
                switcherFiles.map((entry) => {
                  const { name, dir } = splitPath(entry.path);
                  const isViewed = Boolean(
                    reviewScopeKey && viewedFiles[entry.path],
                  );
                  const isActive = activeEntry?.path === entry.path;
                  const fileComments =
                    normalizedCommentsMap?.[normalizeDiffFilePath(entry.path)];
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      data-testid={`diff-switcher-item-${entry.path}`}
                      onClick={() => jumpToFile(entry.path)}
                      className={cn(
                        "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left transition-colors",
                        isActive
                          ? "bg-primary/12 text-foreground"
                          : "hover:bg-muted/50",
                      )}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        {isViewed ? (
                          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                        ) : (
                          renderFileStatusPill(entry.status)
                        )}
                        <span className="min-w-0 flex flex-col">
                          <span
                            className={cn(
                              "font-mono text-[11px] truncate font-medium",
                              isViewed
                                ? "text-muted-foreground line-through"
                                : "text-foreground",
                            )}
                          >
                            {name}
                          </span>
                          {dir && (
                            <span className="font-mono text-[10px] text-muted-foreground truncate">
                              {dir}
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="flex items-center gap-1.5 shrink-0 font-mono text-[10px]">
                        {fileComments && fileComments.total > 0 && (
                          <span
                            className={cn(
                              "inline-flex items-center gap-0.5 rounded px-1 py-0 font-sans",
                              fileComments.unresolved > 0
                                ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                                : "bg-muted text-muted-foreground",
                            )}
                          >
                            <MessageSquare className="h-2.5 w-2.5" />
                            {fileComments.total}
                          </span>
                        )}
                        <span className="text-emerald-600 dark:text-emerald-400">
                          +{entry.added}
                        </span>
                        <span className="text-rose-600 dark:text-rose-400">
                          -{entry.removed}
                        </span>
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body,
        )}

      {/* Main split body: optional resizable left file sidebar + independently scrollable diff content */}
      <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden">
        {showFileSidebar && (
          <>
            <aside
              data-testid="diff-file-sidebar"
              aria-label={t("diffReview.sidebar.ariaLabel")}
              style={{ width: `${effectiveSidebarWidth}px` }}
              className="shrink-0 bg-muted/10 flex flex-col min-h-0 min-w-0"
            >
            <div className="p-2 border-b border-border/60 shrink-0">
              <div className="relative">
                <Search className="h-3 w-3 text-muted-foreground absolute left-2 top-2" />
                <Input
                  aria-label={t("diffReview.sidebar.filterAriaLabel")}
                  placeholder={t("diffReview.fileIndex.filterPlaceholder", {
                    count: filteredChanges.length,
                  })}
                  value={sidebarQuery}
                  onChange={(e) => setSidebarQuery(e.target.value)}
                  className="h-7 pl-6 pr-6 text-[11px]"
                />
                {sidebarQuery && (
                  <button
                    type="button"
                    aria-label={t("diffReview.fileIndex.clearFilterAriaLabel")}
                    onClick={() => setSidebarQuery("")}
                    className="absolute right-1.5 top-1.5 text-muted-foreground hover:text-foreground"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-border/40">
              {sidebarFiles.length === 0 ? (
                <div className="p-3 text-center text-[11px] text-muted-foreground">
                  {t("diffReview.fileIndex.noMatch", { query: sidebarQuery })}
                </div>
              ) : (
                sidebarFiles.map((entry) => {
                  const { name, dir } = splitPath(entry.path);
                  const isViewed = Boolean(
                    reviewScopeKey && viewedFiles[entry.path],
                  );
                  const isActive = activeEntry?.path === entry.path;
                  return (
                    <button
                      key={entry.path}
                      type="button"
                      data-testid={`diff-sidebar-item-${entry.path}`}
                      aria-current={isActive ? "true" : undefined}
                      onClick={() => jumpToFile(entry.path)}
                      className={cn(
                        "w-full flex items-center justify-between gap-1.5 px-2 py-1.5 text-left border-l-2 transition-colors",
                        isActive
                          ? "border-l-primary bg-primary/10 text-foreground"
                          : "border-l-transparent hover:bg-muted/50",
                      )}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        {isViewed ? (
                          <Check className="h-3 w-3 shrink-0 text-emerald-500" />
                        ) : (
                          <StatusIcon status={entry.status} />
                        )}
                        <span className="min-w-0 flex flex-col">
                          <span
                            className={cn(
                              "font-mono text-[11px] truncate font-medium",
                              isViewed
                                ? "text-muted-foreground line-through"
                                : "text-foreground",
                            )}
                          >
                            {name}
                          </span>
                          {dir && (
                            <span className="font-mono text-[9px] text-muted-foreground truncate">
                              {dir}
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="flex items-center gap-1 shrink-0 font-mono text-[10px] tabular-nums">
                        <span className="text-emerald-600 dark:text-emerald-400">
                          +{entry.added}
                        </span>
                        <span className="text-rose-600 dark:text-rose-400">
                          -{entry.removed}
                        </span>
                      </span>
                    </button>
                  );
                })
              )}
            </div>
            </aside>
            <div
              role="separator"
              tabIndex={0}
              data-testid="diff-sidebar-divider"
              aria-orientation="vertical"
              aria-label={t("diffReview.sidebar.resizeAriaLabel")}
              aria-valuemin={MIN_DIFF_SIDEBAR_WIDTH}
              aria-valuemax={effectiveMaxSidebarWidth}
              aria-valuenow={effectiveSidebarWidth}
              title={t("diffReview.sidebar.resizeTitle")}
              onPointerDown={handleSidebarResizeStart}
              onDoubleClick={resetSidebarWidth}
              onKeyDown={handleSidebarDividerKeyDown}
              className={cn(
                "group/sidebar-divider relative w-px shrink-0 cursor-col-resize touch-none select-none bg-border/70 focus-visible:outline-none before:content-[''] before:absolute before:inset-y-0 before:-left-1.5 before:-right-1.5 before:z-10",
              )}
            >
              <div
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-y-0 left-1/2 -translate-x-1/2 transition-all",
                  isResizingSidebar
                    ? "w-[2px] bg-primary"
                    : "w-px bg-transparent group-hover/sidebar-divider:w-[2px] group-hover/sidebar-divider:bg-primary/70 group-focus-visible/sidebar-divider:w-[2px] group-focus-visible/sidebar-divider:bg-primary",
                )}
              />
            </div>
          </>
        )}

        <div
          ref={scrollContainerRef}
          data-testid="diff-scroll-body"
          className="flex-1 min-w-0 min-h-0 overflow-y-auto p-2.5 space-y-2.5"
        >
          {isRefreshing && (
            <div
              data-testid="diff-refreshing"
              role="status"
              className="flex items-center gap-1.5 rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground"
            >
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>{t("diffReview.refreshing")}</span>
            </div>
          )}

      {/* Collapsible Worktree Checkpoints List */}
      {showCheckpointsList &&
        checkpoints &&
        checkpoints.length > 0 &&
        onRequestRestoreCheckpoint && (
          <div
            data-testid="diff-checkpoints-section"
            aria-label={t("diffReview.checkpoints.ariaLabel")}
            className="rounded-md border border-border bg-card/60 max-h-52 overflow-y-auto divide-y divide-border/50"
          >
            <div className="flex items-center justify-between px-2.5 py-1.5 bg-muted/40 sticky top-0">
              <span className="text-[11px] font-medium text-foreground">
                {t("diffReview.checkpoints.perTurnTitle")}
              </span>
              {onCreateCheckpoint && (
                <button
                  type="button"
                  disabled={isCreatingCheckpoint}
                  onClick={async () => {
                    setIsCreatingCheckpoint(true);
                    try {
                      await onCreateCheckpoint();
                    } finally {
                      setIsCreatingCheckpoint(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:bg-background/60 transition-colors"
                >
                  <Plus className="h-3 w-3" />
                  <span>
                    {isCreatingCheckpoint
                      ? t("diffReview.checkpoints.saving")
                      : t("diffReview.checkpoints.snapshot")}
                  </span>
                </button>
              )}
            </div>
            {checkpoints.map((cp) => (
              <div
                key={cp.id}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-foreground text-[11px]">
                    {cp.promptPreview ||
                      t("diffReview.checkpoints.defaultLabel")}
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground">
                    {cp.commitSha.slice(0, 8)} ·{" "}
                    {t("diffReview.checkpoints.filesCount", {
                      count: cp.changedFilesCount,
                    })}
                  </div>
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  data-testid="diff-restore-checkpoint-btn"
                  onClick={() => onRequestRestoreCheckpoint(cp)}
                  className="shrink-0 h-6 px-2 text-[11px] gap-1"
                >
                  <RotateCcw className="h-3 w-3" />
                  {t("diffReview.checkpoints.restore")}
                </Button>
              </div>
            ))}
          </div>
        )}

      {allDiffsOmitted && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-md border border-border/70 bg-muted/30 px-2.5 py-2 text-[11px] text-muted-foreground"
        >
          <Archive className="mt-0.5 h-3.5 w-3.5 shrink-0 opacity-75" />
          <span>{t("diffReview.omission.prunedBanner")}</span>
        </div>
      )}

      {onCommit && !gitActionsDisabled && allEntriesCommittedOnly && (
        <div className="space-y-1.5">
          <div
            data-testid="diff-commit-unavailable"
            className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 text-[11px] text-muted-foreground"
          >
            {t("diffReview.commit.noUncommitted")}
          </div>
          {onCreatePr && (
            <div className="flex items-center gap-1.5 flex-wrap">
              {renderCreatePrButton()}
            </div>
          )}
          {commitStatus && (
            <p
              className={`text-[11px] ${
                commitStatus.ok
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-rose-600 dark:text-rose-400"
              }`}
            >
              {commitStatus.text}
            </p>
          )}
        </div>
      )}
      {onCommit && commitFormVisible && (
        <form onSubmit={handleCommit} className="space-y-1.5">
          <div className="flex items-center gap-1.5">
            <Input
              placeholder={t("diffReview.commit.messagePlaceholder")}
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              disabled={isCommitting || isGeneratingCommit}
              className="h-9 md:h-7 text-base md:text-xs flex-1 min-w-0"
            />
            {onGenerateCommitMessage && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={isGeneratingCommit || isCommitting}
                aria-label={t("diffReview.commit.generateAriaLabel")}
                title={t("diffReview.commit.generateTitle")}
                onClick={async () => {
                  setIsGeneratingCommit(true);
                  setCommitStatus(null);
                  try {
                    const generated = await onGenerateCommitMessage();
                    if (generated.trim()) {
                      setCommitMessage(generated.trim());
                    }
                  } catch (err) {
                    setCommitStatus({ ok: false, text: String(err) });
                  } finally {
                    setIsGeneratingCommit(false);
                  }
                }}
                className="h-9 md:h-7 px-2 shrink-0"
              >
                {isGeneratingCommit ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5 text-primary" />
                )}
                <span className="hidden sm:inline">
                  {isGeneratingCommit
                    ? t("diffReview.commit.generating")
                    : t("diffReview.commit.generate")}
                </span>
              </Button>
            )}
            <Button
              type="submit"
              size="xs"
              disabled={!commitMessage.trim() || isCommitting || isGeneratingCommit}
              className="h-9 md:h-7 px-3 md:px-2 shrink-0"
            >
              <GitCommitHorizontal className="h-3.5 w-3.5" />
              {isCommitting
                ? t("diffReview.commit.committing")
                : t("diffReview.commit.commit")}
            </Button>
            {renderCreatePrButton()}
          </div>
          {commitStatus && (
            <p
              className={`text-[11px] ${
                commitStatus.ok
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-rose-600 dark:text-rose-400"
              }`}
            >
              {commitStatus.text}
            </p>
          )}
        </form>
      )}

      {(onFixFailingChecks || onAddressPrReviewComments) && (
        <div className="flex items-center gap-1.5 flex-wrap">
          {onFixFailingChecks && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busyPrAction !== null}
              onClick={async () => {
                setBusyPrAction("ci");
                setActionStatus(null);
                try {
                  const msg = await onFixFailingChecks();
                  if (msg) setActionStatus({ ok: true, text: msg });
                } catch (err) {
                  setActionStatus({ ok: false, text: String(err) });
                } finally {
                  setBusyPrAction(null);
                }
              }}
              className="h-7 px-2 text-[11px] gap-1.5"
              title={t("diffReview.prActions.fixFailingChecksTitle")}
            >
              {busyPrAction === "ci" ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Wrench className="h-3 w-3 text-rose-500" />
              )}
              <span>{t("diffReview.prActions.fixFailingChecks")}</span>
            </Button>
          )}
          {onAddressPrReviewComments && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busyPrAction !== null}
              onClick={async () => {
                setBusyPrAction("pr_comments");
                setActionStatus(null);
                try {
                  const msg = await onAddressPrReviewComments();
                  if (msg) setActionStatus({ ok: true, text: msg });
                } catch (err) {
                  setActionStatus({ ok: false, text: String(err) });
                } finally {
                  setBusyPrAction(null);
                }
              }}
              className="h-7 px-2 text-[11px] gap-1.5"
              title={t("diffReview.prActions.addressReviewCommentsTitle")}
            >
              {busyPrAction === "pr_comments" ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <MessageSquareText className="h-3 w-3 text-amber-500" />
              )}
              <span>{t("diffReview.prActions.addressReviewComments")}</span>
            </Button>
          )}
        </div>
      )}

      {actionStatus && (
        <div
          role="status"
          className={cn(
            "flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-[11px]",
            actionStatus.ok
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
              : "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-400",
          )}
        >
          <span>{actionStatus.text}</span>
          <button
            type="button"
            aria-label={t("diffReview.prActions.dismissStatusAriaLabel")}
            onClick={() => setActionStatus(null)}
            className="opacity-70 hover:opacity-100 shrink-0"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {visibleChanges.length === 0 ? null : (
        visibleChanges.map((entry) => {
          const isCollapsed =
            navMode === "single" ? false : (collapsed[entry.path] ?? false);
          const isFocused = focusedPath === entry.path;
          const isViewed = Boolean(reviewScopeKey && viewedFiles[entry.path]);
          const { name, dir } = splitPath(entry.path);
          const meta = fileMetaMap?.[entry.path] ?? null;
          const oldPath = meta?.oldPath ?? null;
          const canRevertEntry =
            !gitActionsDisabled && meta?.committed !== true;
          const entryStateLabel =
            resolvedScope === "branch" && meta
              ? meta.committed && meta.uncommitted
                ? t("diffReview.fileRow.mixed")
                : meta.committed
                  ? t("diffReview.fileRow.committed")
                  : t("diffReview.fileRow.uncommitted")
              : null;
          const omissionReason = getDiffOmissionReason(entry);
          let lines: string[] = [];
          let hadMarker = false;
          let hunks: ReturnType<typeof parseUnifiedDiff>["hunks"] = [];
          let parsedLines: ParsedDiffLine[] = [];
          let splitRows: SplitDiffRow[] = [];
          if (!isCollapsed) {
            let cached = parsedDiffCacheRef.current.get(entry.path);
            if (!cached || cached.raw !== entry.diff) {
              const stripped = stripDiffTruncationMarker(entry.diff);
              const parsed = parseUnifiedDiff(stripped.lines);
              if (parsedDiffCacheRef.current.size >= 200) {
                const oldestKey = parsedDiffCacheRef.current.keys().next().value;
                if (oldestKey !== undefined) {
                  parsedDiffCacheRef.current.delete(oldestKey);
                }
              }
              cached = {
                raw: entry.diff,
                lines: stripped.lines,
                hadMarker: stripped.hadMarker,
                hunks: parsed.hunks,
                parsedLines: parsed.parsedLines,
              };
              parsedDiffCacheRef.current.set(entry.path, cached);
            }
            lines = cached.lines;
            hadMarker = cached.hadMarker;
            hunks = cached.hunks;
            parsedLines = cached.parsedLines;
            if (viewMode === "split") {
              cached.splitRows ??= buildSplitDiffRows(parsedLines);
              splitRows = cached.splitRows;
            }
          }
          const isTruncated = omissionReason === "truncated" || hadMarker;
          const emptyDiffMessage =
            entry.status === "renamed"
              ? oldPath
                ? t("diffReview.emptyDiff.renamedFrom", { oldPath })
                : t("diffReview.emptyDiff.renamed")
              : entry.status === "added"
                ? t("diffReview.emptyDiff.emptyAdded")
                : entry.status === "deleted"
                  ? t("diffReview.emptyDiff.emptyDeleted")
                  : t("diffReview.emptyDiff.noContent");
          const fileComments =
            normalizedCommentsMap?.[normalizeDiffFilePath(entry.path)];
          const fileDraftNotes = draftComments.filter(
            (n) => normalizeDiffFilePath(n.filePath) === normalizeDiffFilePath(entry.path),
          );

          const extractSnippet = (
            side: DiffLineSide,
            startLine: number,
            endLine: number,
          ): string => {
            const minL = Math.min(startLine, endLine);
            const maxL = Math.max(startLine, endLine);
            const matching = parsedLines.filter((pl) => {
              const num = side === "old" ? pl.oldLine : pl.newLine;
              if (num === null) return false;
              if (side === "old" && pl.type === "add") return false;
              if (side === "new" && pl.type === "del") return false;
              return num >= minL && num <= maxL;
            });
            return matching.map((pl) => pl.raw).join("\n");
          };

          const handleSelectLine = (
            pl: ParsedDiffLine,
            shiftKey: boolean,
            sideOverride?: DiffLineSide,
          ) => {
            if (!inlineCommentingEnabled) return;
            const side: DiffLineSide =
              sideOverride ?? (pl.type === "del" ? "old" : "new");
            const lineNum = side === "old" ? pl.oldLine : pl.newLine;
            if (lineNum === null) return;

            if (
              shiftKey &&
              activeSelection &&
              activeSelection.filePath === entry.path &&
              activeSelection.side === side
            ) {
              const startLine = Math.min(activeSelection.anchorLine, lineNum);
              const endLine = Math.max(activeSelection.anchorLine, lineNum);
              setActiveSelection({
                ...activeSelection,
                startLine,
                endLine,
              });
              return;
            }

            setActiveSelection({
              filePath: entry.path,
              side,
              anchorLine: lineNum,
              startLine: lineNum,
              endLine: lineNum,
            });
            setNoteDraft("");
          };

          const handleSaveNote = () => {
            if (!activeSelection || !noteDraft.trim()) return;
            const snippet = extractSnippet(
              activeSelection.side,
              activeSelection.startLine,
              activeSelection.endLine,
            );
            if (activeSelection.editingCommentId) {
              const targetId = activeSelection.editingCommentId;
              updateDraftComments((prev) =>
                prev.map((item) =>
                  item.id === targetId
                    ? {
                        ...item,
                        startLine: activeSelection.startLine,
                        endLine: activeSelection.endLine,
                        codeSnippet: snippet || item.codeSnippet,
                        comment: noteDraft.trim(),
                      }
                    : item,
                ),
              );
            } else {
              const created: DiffLineComment = {
                id: createDiffCommentId(),
                filePath: activeSelection.filePath,
                side: activeSelection.side,
                startLine: activeSelection.startLine,
                endLine: activeSelection.endLine,
                codeSnippet: snippet,
                comment: noteDraft.trim(),
              };
              updateDraftComments((prev) => [...prev, created]);
            }
            setActiveSelection(null);
            setNoteDraft("");
          };

          const editNote = (note: DiffLineComment) => {
            setActiveSelection({
              filePath: note.filePath,
              side: note.side,
              anchorLine: note.startLine,
              startLine: note.startLine,
              endLine: note.endLine,
              editingCommentId: note.id,
            });
            setNoteDraft(note.comment);
          };

          const cancelNoteEditor = () => {
            setActiveSelection(null);
            setNoteDraft("");
          };

          const deleteNote = (noteId: string) => {
            updateDraftComments((prev) =>
              prev.filter((item) => item.id !== noteId),
            );
          };

          const truncatedFooter = isTruncated ? (
            <div className="flex items-center gap-2 border-t border-amber-500/20 bg-amber-500/10 px-3 py-2 font-sans text-[11px] text-amber-700 dark:text-amber-300">
              <Scissors className="h-3.5 w-3.5 shrink-0" />
              <span>
                {t("diffReview.omission.messages.truncatedFooter")}
              </span>
            </div>
          ) : null;

          const renderHunkRevertControls = (
            hunk: ParsedDiffHunk | null,
            hunkKey: string | null,
          ) => {
            if (!hunk || !hunkKey || !onRevertHunk || !canRevertEntry) {
              return null;
            }
            if (hideWhitespace) {
              // View-only whitespace-ignored hunks cannot be safely applied by git apply --reverse.
              return (
                <span className="inline-flex items-center gap-1 font-sans shrink-0 ml-2">
                  <button
                    type="button"
                    disabled
                    aria-label={t("diffReview.hunk.revertHunkAriaLabel", {
                      index: hunk.index + 1,
                      path: entry.path,
                    })}
                    title={t("diffReview.hunk.revertHunkDisabledTitle")}
                    className="inline-flex items-center gap-1 rounded border border-border/60 bg-background/50 px-1.5 py-0 text-[10px] font-medium text-muted-foreground/60 opacity-60 cursor-not-allowed"
                  >
                    <RotateCcw className="h-2.5 w-2.5" />
                    <span>{t("diffReview.hunk.revertHunk")}</span>
                  </button>
                </span>
              );
            }
            const revertHunk = onRevertHunk;
            return (
              <span className="inline-flex items-center gap-1 font-sans shrink-0 ml-2">
                {confirmRevertHunkKey === hunkKey ? (
                  <>
                    <button
                      type="button"
                      disabled={revertingHunkKey === hunkKey}
                      onClick={async () => {
                        if (hideWhitespace) return;
                        setRevertingHunkKey(hunkKey);
                        setActionStatus(null);
                        try {
                          await revertHunk(entry.path, hunk.patch);
                          setConfirmRevertHunkKey(null);
                          setActionStatus({
                            ok: true,
                            text: t("diffReview.hunk.revertedHunk", {
                              path: entry.path,
                            }),
                          });
                        } catch (err) {
                          setActionStatus({
                            ok: false,
                            text: String(err),
                          });
                        } finally {
                          setRevertingHunkKey(null);
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0 text-[10px] font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-500/25"
                    >
                      {revertingHunkKey === hunkKey ? (
                        <Loader2 className="h-2.5 w-2.5 animate-spin" />
                      ) : (
                        <RotateCcw className="h-2.5 w-2.5" />
                      )}
                      <span>{t("diffReview.fileRow.confirm")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRevertHunkKey(null)}
                      className="rounded border border-border bg-background/80 px-1.5 py-0 text-[10px] text-muted-foreground hover:text-foreground"
                    >
                      {t("diffReview.fileRow.cancel")}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    aria-label={t("diffReview.hunk.revertHunkAriaLabel", {
                      index: hunk.index + 1,
                      path: entry.path,
                    })}
                    title={t("diffReview.hunk.revertHunkTitle")}
                    onClick={() => setConfirmRevertHunkKey(hunkKey)}
                    className="inline-flex items-center gap-1 rounded border border-sky-500/30 bg-background/70 px-1.5 py-0 text-[10px] font-medium text-muted-foreground hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-500/40 transition-colors"
                  >
                    <RotateCcw className="h-2.5 w-2.5" />
                    <span>{t("diffReview.hunk.revertHunk")}</span>
                  </button>
                )}
              </span>
            );
          };

          return (
            <div
              key={entry.path}
              ref={(el) => {
                fileCardRefs.current[entry.path] = el;
              }}
              data-diff-file-path={entry.path}
              className={cn(
                "overflow-clip rounded-md border transition-colors bg-background",
                isFocused
                  ? "border-primary/70 ring-1 ring-primary/30"
                  : isViewed
                    ? "border-border/50 opacity-85"
                    : "border-border/70",
              )}
            >
              <div
                ref={(el) => {
                  fileRefs.current[entry.path] = el;
                }}
                className="scroll-mt-2.5 flex items-center justify-between gap-1 bg-muted/30 hover:bg-muted/50 transition-colors"
              >
                <button
                  type="button"
                  onClick={() =>
                    setCollapsed((prev) => ({ ...prev, [entry.path]: !isCollapsed }))
                  }
                  className="flex min-w-0 flex-1 flex-wrap basis-1/2 items-center justify-between gap-x-2 gap-y-1 px-2.5 py-2.5 md:py-1.5 text-left"
                >
                  <span className="flex min-w-[10rem] flex-1 basis-1/2 items-center gap-1.5">
                    {isCollapsed ? (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <StatusIcon status={entry.status} />
                    <span className="min-w-0 flex flex-col sm:flex-row sm:items-center sm:gap-1.5">
                      <span
                        className={cn(
                          "min-w-[8rem] truncate font-mono text-[11px] font-medium",
                          isViewed ? "text-muted-foreground line-through" : "text-foreground",
                        )}
                      >
                        {name}
                      </span>
                      {dir && (
                        <span className="truncate font-mono text-[10px] text-muted-foreground">
                          {dir}
                        </span>
                      )}
                      {oldPath && (
                        <span
                          data-testid="diff-renamed-from"
                          title={t("diffReview.emptyDiff.renamedFrom", {
                            oldPath,
                          })}
                          className="truncate font-mono text-[10px] text-muted-foreground"
                        >
                          {t("diffReview.fileRow.renamedFrom", { oldPath })}
                        </span>
                      )}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 ms-auto font-mono text-[11px]">
                    {fileDraftNotes.length > 0 && (
                      <span
                        title={t("diffReview.fileRow.draftNotesTitle", {
                          count: fileDraftNotes.length,
                        })}
                        className="inline-flex items-center gap-1 rounded-full border border-sky-500/35 bg-sky-500/12 px-1.5 py-0 font-sans text-[10px] font-medium leading-4 text-sky-600 dark:text-sky-400"
                      >
                        <MessageSquare className="h-2.5 w-2.5" />
                        {fileDraftNotes.length}
                      </span>
                    )}
                    {fileComments && fileComments.total > 0 && (
                      <span
                        title={
                          fileComments.unresolved > 0
                            ? t("diffReview.fileRow.unresolvedCommentsTitle", {
                                unresolved: fileComments.unresolved,
                                total: fileComments.total,
                              })
                            : t("diffReview.fileRow.reviewCommentsTitle", {
                                count: fileComments.total,
                              })
                        }
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full border px-1.5 py-0 font-sans text-[10px] font-medium leading-4",
                          fileComments.unresolved > 0
                            ? "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-400"
                            : "border-border bg-muted/70 text-muted-foreground",
                        )}
                      >
                        <MessageSquare className="h-2.5 w-2.5" />
                        {fileComments.unresolved > 0
                          ? t("diffReview.fileRow.openComments", {
                              count: fileComments.unresolved,
                            })
                          : `${fileComments.total}`}
                      </span>
                    )}
                    {entry.status === "renamed" && (
                      <span className="inline-flex items-center rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0 font-sans text-[10px] font-medium text-amber-700 dark:text-amber-400 leading-4">
                        {t("diffReview.fileRow.renamed")}
                      </span>
                    )}
                    {entryStateLabel && (
                      <span
                        data-testid={`diff-file-state-${entry.path}`}
                        className={cn(
                          "inline-flex items-center rounded border px-1.5 py-0 font-sans text-[10px] font-medium leading-4",
                          meta?.committed && meta?.uncommitted
                            ? "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-400"
                            : meta?.committed
                              ? "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-400"
                              : "border-border bg-muted/50 text-muted-foreground",
                        )}
                      >
                        {entryStateLabel}
                      </span>
                    )}
                    {omissionReason && (
                      <DiffReasonBadge
                        reason={omissionReason}
                        rawReason={entry.diffOmittedReason}
                      />
                    )}
                    <span className="text-emerald-600 dark:text-emerald-400">
                      +{entry.added}
                    </span>
                    <span className="text-rose-600 dark:text-rose-400">
                      -{entry.removed}
                    </span>
                  </span>
                </button>

                {onRevertFile && canRevertEntry && (
                  <div className="mr-1.5 flex items-center gap-1 shrink-0">
                    {confirmRevertFile === entry.path ? (
                      <>
                        <button
                          type="button"
                          disabled={revertingFile === entry.path}
                          onClick={async (e) => {
                            e.stopPropagation();
                            setRevertingFile(entry.path);
                            setActionStatus(null);
                            try {
                              await onRevertFile(entry.path);
                              setConfirmRevertFile(null);
                              setActionStatus({
                                ok: true,
                                text: t("diffReview.fileRow.revertedFile", {
                                  path: entry.path,
                                }),
                              });
                            } catch (err) {
                              setActionStatus({ ok: false, text: String(err) });
                            } finally {
                              setRevertingFile(null);
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-500/25 transition-colors"
                        >
                          {revertingFile === entry.path ? (
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                          ) : (
                            <RotateCcw className="h-2.5 w-2.5" />
                          )}
                          <span>{t("diffReview.fileRow.confirm")}</span>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmRevertFile(null);
                          }}
                          className="inline-flex items-center rounded border border-border bg-background/80 px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
                        >
                          {t("diffReview.fileRow.cancel")}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        aria-label={t("diffReview.fileRow.revertFileAriaLabel", {
                          path: entry.path,
                        })}
                        title={t("diffReview.fileRow.revertFileTitle", {
                          path: entry.path,
                        })}
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmRevertFile(entry.path);
                        }}
                        className="inline-flex items-center gap-1 rounded border border-border/80 bg-background/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:text-rose-600 dark:hover:text-rose-400 hover:border-rose-500/40 transition-colors"
                      >
                        <RotateCcw className="h-2.5 w-2.5" />
                        <span className="hidden sm:inline">
                          {t("diffReview.fileRow.revert")}
                        </span>
                      </button>
                    )}
                  </div>
                )}

                {reviewScopeKey && (
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isViewed}
                    aria-label={t("diffReview.fileRow.markViewedAriaLabel", {
                      path: entry.path,
                    })}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleViewed(entry.path);
                    }}
                    className={cn(
                      "mr-2 inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-medium shrink-0 transition-colors",
                      isViewed
                        ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                        : "border-border bg-background/80 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <Check className={cn("h-2.5 w-2.5", isViewed ? "opacity-100" : "opacity-40")} />
                    <span>{t("diffReview.fileRow.viewed")}</span>
                  </button>
                )}
              </div>

              {!isCollapsed && (
                <div
                  data-testid={
                    viewMode === "split" && lines.length > 0
                      ? "diff-split-view"
                      : undefined
                  }
                  className={cn(
                    "border-t border-border/60 bg-[hsl(var(--code-bg))] font-mono text-[11px] leading-5",
                    viewMode === "split" && lines.length > 0
                      ? "overflow-x-clip"
                      : "overflow-x-auto",
                  )}
                >
                  {lines.length === 0 ? (
                    omissionReason === "pruned" ? (
                      <div className="flex items-center gap-2 bg-muted/20 px-3 py-2.5 font-sans text-[11px] text-muted-foreground">
                        <Archive className="h-3.5 w-3.5 shrink-0 opacity-75" />
                        <span>{t("diffReview.omission.messages.pruned")}</span>
                      </div>
                    ) : omissionReason === "lockfile" ? (
                      <div className="flex items-center gap-2 bg-muted/20 px-3 py-2.5 font-sans text-[11px] text-muted-foreground">
                        <Lock className="h-3.5 w-3.5 shrink-0 opacity-75" />
                        <span>{t("diffReview.omission.messages.lockfile")}</span>
                      </div>
                    ) : omissionReason === "truncated" ? (
                      <div className="flex items-center gap-2 bg-amber-500/5 px-3 py-2.5 font-sans text-[11px] text-amber-700 dark:text-amber-300/90">
                        <Scissors className="h-3.5 w-3.5 shrink-0 opacity-80" />
                        <span>
                          {t("diffReview.omission.messages.truncated")}
                        </span>
                      </div>
                    ) : omissionReason === "binary" ? (
                      <div className="px-3 py-2.5 font-sans text-[11px] text-muted-foreground">
                        {t("diffReview.omission.messages.binary")}
                      </div>
                    ) : omissionReason === "too_large" ? (
                      <div className="px-3 py-2.5 font-sans text-[11px] text-amber-700 dark:text-amber-300/90 space-y-1.5">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <span>
                            {entry.diffOmittedReason?.includes("5 MB")
                              ? t("diffReview.omission.messages.tooLargeHardLimit")
                              : t("diffReview.omission.messages.tooLarge")}
                          </span>
                          {onLoadLargeFileDiff &&
                            !entry.diffOmittedReason?.includes("5 MB") && (
                              <button
                                type="button"
                                data-testid="diff-load-anyway-btn"
                                disabled={Boolean(loadingLargeFiles[entry.path])}
                                onClick={() => void handleLoadLargeFile(entry.path)}
                                className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-200 hover:bg-amber-500/20 disabled:opacity-50 transition-colors shrink-0"
                              >
                                {loadingLargeFiles[entry.path] && (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                )}
                                <span>
                                  {loadingLargeFiles[entry.path]
                                    ? t("diffReview.omission.loadingDiff")
                                    : t("diffReview.omission.loadAnyway")}
                                </span>
                              </button>
                            )}
                        </div>
                        {largeFileErrors[entry.path] && (
                          <div className="text-[10px] text-destructive">
                            {largeFileErrors[entry.path]}
                          </div>
                        )}
                      </div>
                    ) : omissionReason === "too_many_files" || omissionReason === "omitted" ? (
                      <div className="px-3 py-2.5 font-sans text-[11px] text-muted-foreground">
                        {entry.diffOmittedReason ||
                          t("diffReview.omission.messages.skipped")}
                      </div>
                    ) : (
                      <div
                        data-testid="diff-empty-content"
                        className="px-3 py-2.5 font-sans text-[11px] text-muted-foreground"
                      >
                        {emptyDiffMessage}
                      </div>
                    )
                  ) : viewMode === "split" ? (
                    <SplitDiffView
                      filePath={entry.path}
                      splitRows={splitRows}
                      hunks={hunks}
                      wordWrap={wordWrap}
                      splitRatio={splitRatio}
                      onSplitRatioChange={handleSplitRatioChange}
                      onSplitRatioAdjust={handleSplitRatioAdjust}
                      onSplitRatioReset={handleSplitRatioReset}
                      inlineCommentingEnabled={inlineCommentingEnabled}
                      activeSelection={activeSelection}
                      fileDraftNotes={fileDraftNotes}
                      onSelectLine={handleSelectLine}
                      renderHunkRevertControls={renderHunkRevertControls}
                      renderLineNotes={(anchoredNotes, showEditor) => (
                        <DiffLineNotes
                          activeSelection={activeSelection}
                          anchoredNotes={anchoredNotes}
                          showEditor={showEditor}
                          noteDraft={noteDraft}
                          onNoteDraftChange={setNoteDraft}
                          onSaveEditor={handleSaveNote}
                          onCancelEditor={cancelNoteEditor}
                          onEditNote={editNote}
                          onDeleteNote={deleteNote}
                        />
                      )}
                      truncatedFooter={truncatedFooter}
                    />
                  ) : (
                    <>
                      {parsedLines.map((pl) => {
                        const isHunk = pl.type === "hunk";
                        const isCommentable =
                          inlineCommentingEnabled &&
                          (pl.type === "add" || pl.type === "del" || pl.type === "context");
                        const lineSide: DiffLineSide = pl.type === "del" ? "old" : "new";
                        const lineNumber =
                          lineSide === "old" ? pl.oldLine : pl.newLine;

                        const isSelected =
                          Boolean(
                            activeSelection &&
                              activeSelection.filePath === entry.path &&
                              activeSelection.side === lineSide &&
                              lineNumber !== null &&
                              lineNumber >= activeSelection.startLine &&
                              lineNumber <= activeSelection.endLine,
                          );

                        const showEditorHere =
                          Boolean(
                            activeSelection &&
                              activeSelection.filePath === entry.path &&
                              activeSelection.side === lineSide &&
                              lineNumber === activeSelection.endLine,
                          );

                        const anchoredNotes =
                          lineNumber !== null
                            ? fileDraftNotes.filter(
                                (n) =>
                                  n.side === lineSide &&
                                  n.endLine === lineNumber &&
                                  n.id !== activeSelection?.editingCommentId,
                              )
                            : [];

                        let lineClass = "text-foreground/85";
                        if (isHunk) {
                          lineClass = "bg-sky-500/10 text-sky-700 dark:text-sky-400";
                        } else if (pl.type === "add") {
                          lineClass = "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300";
                        } else if (pl.type === "del") {
                          lineClass = "bg-rose-500/15 text-rose-800 dark:text-rose-300";
                        } else if (pl.type === "meta") {
                          lineClass = "text-muted-foreground/80";
                        }

                        const hunk = isHunk ? hunks[pl.hunkIndex] : null;
                        const hunkKey = hunk ? `${entry.path}#hunk-${hunk.index}` : null;

                        return (
                          <React.Fragment key={pl.rawIndex}>
                            <div
                              className={cn(
                                "group/line flex items-stretch",
                                wordWrap
                                  ? "w-full min-w-0"
                                  : isHunk
                                    ? "sticky left-0 w-full min-w-0"
                                    : "min-w-max",
                                lineClass,
                                isSelected &&
                                  "bg-sky-500/20 ring-1 ring-inset ring-sky-500/40",
                              )}
                            >
                              {isCommentable && (
                                <button
                                  type="button"
                                  aria-label={t("diffReview.hunk.addNoteAriaLabel", {
                                    path: entry.path,
                                    side: lineSide,
                                    line: lineNumber,
                                  })}
                                  title={t("diffReview.hunk.addNoteTitle")}
                                  onClick={(e) => handleSelectLine(pl, e.shiftKey)}
                                  className={cn(
                                    "w-6 shrink-0 flex items-center justify-center border-r border-border/40 text-sky-600 dark:text-sky-400 hover:bg-sky-500/20 transition-opacity select-none",
                                    isSelected
                                      ? "opacity-100 bg-sky-500/20"
                                      : "opacity-0 group-hover/line:opacity-100 focus-visible:opacity-100",
                                  )}
                                >
                                  <Plus className="h-3 w-3" />
                                </button>
                              )}
                              {!isHunk && pl.type !== "meta" && inlineCommentingEnabled && (
                                <span
                                  aria-hidden="true"
                                  className="w-9 shrink-0 select-none px-1.5 text-right text-[10px] text-muted-foreground/65 border-r border-border/30 tabular-nums"
                                >
                                  {lineNumber ?? ""}
                                </span>
                              )}
                              <div
                                className={cn(
                                  "flex-1 px-2.5 flex items-center justify-between gap-2",
                                  wordWrap
                                    ? "min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
                                    : isHunk
                                      ? "min-w-0"
                                      : "whitespace-pre",
                                )}
                              >
                                <span
                                  className={isHunk ? "truncate min-w-0" : undefined}
                                  title={isHunk ? pl.raw : undefined}
                                >
                                  {pl.raw || " "}
                                </span>
                                {isHunk &&
                                  renderHunkRevertControls(hunk, hunkKey)}
                              </div>
                            </div>

                            <DiffLineNotes
                              activeSelection={activeSelection}
                              anchoredNotes={anchoredNotes}
                              showEditor={showEditorHere}
                              noteDraft={noteDraft}
                              onNoteDraftChange={setNoteDraft}
                              onSaveEditor={handleSaveNote}
                              onCancelEditor={cancelNoteEditor}
                              onEditNote={editNote}
                              onDeleteNote={deleteNote}
                            />
                          </React.Fragment>
                        );
                      })}
                      {truncatedFooter}
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })
      )}

      {/* Bottom Prev/Next navigation bar in Single-file mode */}
      {navMode === "single" && filteredChanges.length > 1 && (
        <div
          data-testid="diff-single-file-footer"
          className="flex items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/25 px-2.5 py-1.5 text-[11px]"
        >
          <button
            type="button"
            data-testid="diff-single-footer-prev"
            disabled={resolvedActiveIndex <= 0}
            onClick={() => navigateRelativeFile(-1)}
            className="inline-flex items-center gap-1.5 rounded px-2 py-1 text-foreground hover:bg-muted/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors min-w-0"
          >
            <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">
              {resolvedActiveIndex > 0
                ? splitPath(filteredChanges[resolvedActiveIndex - 1].path).name
                : t("diffReview.fileSwitcher.prevLabel")}
            </span>
          </button>
          <span className="font-mono text-[10px] text-muted-foreground shrink-0 tabular-nums">
            {resolvedActiveIndex + 1} / {filteredChanges.length}
          </span>
          <button
            type="button"
            data-testid="diff-single-footer-next"
            disabled={resolvedActiveIndex >= filteredChanges.length - 1}
            onClick={() => navigateRelativeFile(1)}
            className="inline-flex items-center gap-1.5 rounded px-2 py-1 text-foreground hover:bg-muted/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors min-w-0"
          >
            <span className="truncate">
              {resolvedActiveIndex < filteredChanges.length - 1
                ? splitPath(filteredChanges[resolvedActiveIndex + 1].path).name
                : t("diffReview.fileSwitcher.nextLabel")}
            </span>
            <ArrowRight className="h-3.5 w-3.5 shrink-0" />
          </button>
        </div>
      )}

      {/* Sticky batch feedback bar */}
      {draftComments.length > 0 && (
        <div
          data-testid="diff-batch-feedback-bar"
          className="sticky bottom-2 z-20 rounded-xl border border-sky-500/35 bg-card/95 backdrop-blur-md shadow-lg px-3 py-2 space-y-2"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-600 dark:text-sky-400">
              <MessageSquare className="h-3.5 w-3.5 shrink-0" />
              <span>
                {t("diffReview.notes.reviewNotesCount", {
                  count: draftComments.length,
                })}
              </span>
            </div>
            <div className="flex items-center gap-1.5 flex-wrap">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setShowBatchEditor((v) => !v)}
                className="h-7 px-2 text-[11px]"
              >
                <Pencil className="h-3 w-3" />
                <span>
                  {showBatchEditor
                    ? t("diffReview.notes.hide")
                    : t("diffReview.notes.edit")}
                </span>
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  updateDraftComments(() => []);
                  setActiveSelection(null);
                  setShowBatchEditor(false);
                }}
                className="h-7 px-2 text-[11px] text-muted-foreground hover:text-rose-500"
              >
                <Trash2 className="h-3 w-3" />
                <span>{t("diffReview.notes.clearAll")}</span>
              </Button>
              {onSendDiffComments && (
                <Button
                  type="button"
                  size="xs"
                  disabled={isSendingNotes}
                  onClick={async () => {
                    setIsSendingNotes(true);
                    setActionStatus(null);
                    try {
                      await onSendDiffComments(draftComments);
                      if (controlledDiffComments === undefined) {
                        setInternalComments([]);
                      }
                      setActiveSelection(null);
                      setShowBatchEditor(false);
                    } catch (err) {
                      setActionStatus({ ok: false, text: String(err) });
                    } finally {
                      setIsSendingNotes(false);
                    }
                  }}
                  className="h-7 px-2.5 text-[11px] gap-1.5"
                >
                  {isSendingNotes ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Send className="h-3 w-3" />
                  )}
                  <span>{t("diffReview.notes.sendNotesToAgent")}</span>
                </Button>
              )}
            </div>
          </div>

          {showBatchEditor && (
            <div className="max-h-44 overflow-y-auto divide-y divide-border/60 rounded-lg border border-border/70 bg-muted/25">
              {draftComments.map((note) => (
                <div
                  key={note.id}
                  className="flex items-start justify-between gap-2 px-2.5 py-1.5 text-[11px]"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="font-mono text-[10px] text-sky-600 dark:text-sky-400 truncate">
                      {note.filePath}:{formatDiffLineRange(note)}
                    </div>
                    <div className="text-foreground break-words">
                      {note.comment}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        jumpToFile(note.filePath);
                        setActiveSelection({
                          filePath: note.filePath,
                          side: note.side,
                          anchorLine: note.startLine,
                          startLine: note.startLine,
                          endLine: note.endLine,
                          editingCommentId: note.id,
                        });
                        setNoteDraft(note.comment);
                        setShowBatchEditor(false);
                      }}
                      className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:text-foreground hover:bg-muted"
                    >
                      {t("diffReview.notes.edit")}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        updateDraftComments((prev) =>
                          prev.filter((item) => item.id !== note.id),
                        )
                      }
                      className="rounded px-1 py-0.5 text-[10px] text-muted-foreground hover:text-rose-500"
                      aria-label={t("diffReview.notes.removeNoteAriaLabel", {
                        path: note.filePath,
                      })}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
        </div>
      </div>
    </div>
  );
};
