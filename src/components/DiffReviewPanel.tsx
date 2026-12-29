import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Archive,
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
  ListTree,
  Loader2,
  Lock,
  MessageSquare,
  MessageSquareText,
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
  Wrench,
  X,
} from "lucide-react";
import type {
  FileChangeEntry,
  SessionGitFileMeta,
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
  DIFF_TRUNCATED_MARKER,
  buildSplitDiffRows,
  filterChangesForWhitespace,
  getDiffLineCode,
  loadDiffViewMode,
  loadHideWhitespace,
  saveDiffViewMode,
  saveHideWhitespace,
  stripDiffTruncationMarker,
  type DiffViewMode,
} from "../utils/diffView";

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
  gitActionsDisabled?: boolean;
  onRefresh?: () => Promise<void> | void;
  isRefreshing?: boolean;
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
  gitActionsDisabled = false,
  onRefresh,
  isRefreshing = false,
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
      }
    >
  >(new Map());
  const [showFileJumpList, setShowFileJumpList] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  const [isCommitting, setIsCommitting] = useState(false);
  const [isGeneratingCommit, setIsGeneratingCommit] = useState(false);
  const [isCreatingPr, setIsCreatingPr] = useState(false);
  const [commitStatus, setCommitStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const fileRefs = useRef<Record<string, HTMLDivElement | null>>({});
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

  useEffect(() => {
    if (!focusedPath) return;
    setCollapsed((prev) => ({ ...prev, [focusedPath]: false }));
    const rafId = requestAnimationFrame(() => {
      const el = fileRefs.current[focusedPath];
      el?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    });
    return () => cancelAnimationFrame(rafId);
  }, [focusedPath, focusRequestId, changes]);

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

  const jumpToFile = (path: string) => {
    setCollapsed((prev) => ({ ...prev, [path]: false }));
    setShowFileJumpList(false);
    requestAnimationFrame(() => {
      fileRefs.current[path]?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    });
  };

  const resolvedScope = diffScope === "branch" ? "branch" : "workingTree";
  const fileMetaMap = fileMeta ?? null;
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
    <div className="flex items-center gap-2 flex-wrap">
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
    </div>
  );

  if (filteredChanges.length === 0) {
    return (
      <div className="flex h-full flex-col gap-3 p-4 text-xs">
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
        <div className="flex items-center justify-between gap-2 flex-wrap rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5">
          {renderDiffViewControls()}
        </div>
        {isRefreshing ? (
          <div
            data-testid="diff-loading"
            className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-muted-foreground"
          >
            <Loader2 className="h-5 w-5 animate-spin" />
            <p>{t("diffReview.loading")}</p>
          </div>
        ) : diffError ? null : (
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

  const normalizedQuery = fileQuery.trim().toLowerCase();
  const visibleChanges = normalizedQuery
    ? filteredChanges.filter((c) => c.path.toLowerCase().includes(normalizedQuery))
    : filteredChanges;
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

  return (
    <div className="flex flex-col gap-2.5 p-2.5 text-xs min-w-0">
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
      {/* Header summary + Viewed progress + Controls */}
      <div className="rounded-md border border-border/70 bg-muted/40 px-2.5 py-2 md:py-1.5 space-y-1.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-medium text-foreground">
              {t("diffReview.summary.filesChanged", { count: filteredChanges.length })}
            </span>
            <span className="flex items-center gap-1.5 font-mono text-[11px] tabular-nums">
              <span className="text-emerald-600 dark:text-emerald-400">+{totalAdded}</span>
              <span className="text-rose-600 dark:text-rose-400">-{totalRemoved}</span>
            </span>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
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
            {reviewScopeKey && (
              <span
                className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums"
                aria-label={t("diffReview.summary.viewedAriaLabel", {
                  viewed: viewedCount,
                  total: filteredChanges.length,
                })}
              >
                <span className="font-medium text-foreground">
                  {t("diffReview.summary.viewedCount", {
                    viewed: viewedCount,
                    total: filteredChanges.length,
                  })}
                </span>
              </span>
            )}
            {checkpoints && checkpoints.length > 0 && onRequestRestoreCheckpoint && (
              <button
                type="button"
                data-testid="diff-checkpoints-toggle"
                onClick={() => setShowCheckpointsList((v) => !v)}
                aria-expanded={showCheckpointsList}
                className={cn(
                  "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors",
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
            {filteredChanges.length > 5 && (
              <button
                type="button"
                onClick={() => setShowFileJumpList((v) => !v)}
                aria-expanded={showFileJumpList}
                className={cn(
                  "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors",
                  showFileJumpList
                    ? "bg-primary/15 text-primary font-medium"
                    : "text-muted-foreground hover:text-foreground hover:bg-background/60",
                )}
              >
                <ListTree className="h-3 w-3" />
                <span>{t("diffReview.summary.jumpToFile")}</span>
              </button>
            )}
            {filteredChanges.length > 1 && (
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
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:bg-background/60 transition-colors"
              >
                {allCollapsed ? (
                  <>
                    <UnfoldVertical className="h-3 w-3" />
                    <span>{t("diffReview.summary.expandAll")}</span>
                  </>
                ) : (
                  <>
                    <FoldVertical className="h-3 w-3" />
                    <span>{t("diffReview.summary.collapseAll")}</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {reviewScopeKey && (
          <div className="h-1.5 w-full rounded-full bg-background/80 overflow-hidden">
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

      {/* Collapsible File Jump Index for multi-file PRs */}
      {showFileJumpList && filteredChanges.length > 5 && (
        <div
          aria-label={t("diffReview.fileIndex.ariaLabel")}
          className="rounded-md border border-border bg-card/60 max-h-52 overflow-y-auto divide-y divide-border/50"
        >
          {filteredChanges.map((entry) => {
            const { name, dir } = splitPath(entry.path);
            const isViewed = Boolean(reviewScopeKey && viewedFiles[entry.path]);
            const fileComments =
              normalizedCommentsMap?.[normalizeDiffFilePath(entry.path)];
            return (
              <button
                key={entry.path}
                type="button"
                onClick={() => jumpToFile(entry.path)}
                className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left hover:bg-muted/50 transition-colors"
              >
                <span className="flex items-center gap-1.5 min-w-0">
                  {isViewed ? (
                    <Check className="h-3 w-3 shrink-0 text-emerald-500" />
                  ) : (
                    <StatusIcon status={entry.status} />
                  )}
                  <span
                    className={cn(
                      "font-mono text-[11px] truncate",
                      isViewed ? "text-muted-foreground line-through" : "text-foreground",
                    )}
                  >
                    {dir ? `${dir}/` : ""}
                    <strong className="font-medium">{name}</strong>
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
                  <span className="text-emerald-600 dark:text-emerald-400">+{entry.added}</span>
                  <span className="text-rose-600 dark:text-rose-400">-{entry.removed}</span>
                </span>
              </button>
            );
          })}
        </div>
      )}

      {filteredChanges.length > 3 && (
        <div className="relative">
          <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-2" />
          <Input
            aria-label={t("diffReview.fileIndex.filterAriaLabel")}
            placeholder={t("diffReview.fileIndex.filterPlaceholder", {
              count: filteredChanges.length,
            })}
            value={fileQuery}
            onChange={(e) => setFileQuery(e.target.value)}
            className="h-7 pl-8 pr-7 text-xs"
          />
          {fileQuery && (
            <button
              type="button"
              aria-label={t("diffReview.fileIndex.clearFilterAriaLabel")}
              onClick={() => setFileQuery("")}
              className="absolute right-2 top-1.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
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

      {visibleChanges.length === 0 ? (
        <div className="rounded-md border border-dashed border-border/70 p-4 text-center text-xs text-muted-foreground">
          {t("diffReview.fileIndex.noMatch", { query: fileQuery })}
        </div>
      ) : (
        visibleChanges.map((entry) => {
          const isCollapsed = collapsed[entry.path] ?? false;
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
          if (!isCollapsed) {
            const cached = parsedDiffCacheRef.current.get(entry.path);
            if (cached && cached.raw === entry.diff) {
              lines = cached.lines;
              hadMarker = cached.hadMarker;
              hunks = cached.hunks;
              parsedLines = cached.parsedLines;
            } else {
              const stripped = stripDiffTruncationMarker(entry.diff);
              const parsed = parseUnifiedDiff(stripped.lines);
              lines = stripped.lines;
              hadMarker = stripped.hadMarker;
              hunks = parsed.hunks;
              parsedLines = parsed.parsedLines;
              if (parsedDiffCacheRef.current.size >= 200) {
                const oldestKey = parsedDiffCacheRef.current.keys().next().value;
                if (oldestKey !== undefined) {
                  parsedDiffCacheRef.current.delete(oldestKey);
                }
              }
              parsedDiffCacheRef.current.set(entry.path, {
                raw: entry.diff,
                lines,
                hadMarker,
                hunks,
                parsedLines,
              });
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

          const splitRows =
            viewMode === "split" ? buildSplitDiffRows(parsedLines) : [];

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

          const renderSplitCell = (
            side: DiffLineSide,
            line: ParsedDiffLine | null,
          ) => {
            const lineNumber = line
              ? side === "old"
                ? line.oldLine
                : line.newLine
              : null;
            const testId =
              side === "old" ? "diff-split-old-cell" : "diff-split-new-cell";
            if (!line || lineNumber === null) {
              return (
                <div
                  data-testid={testId}
                  data-side={side}
                  data-empty="true"
                  aria-hidden="true"
                  className="min-w-0 bg-muted/15"
                />
              );
            }
            const isCommentable =
              inlineCommentingEnabled &&
              (line.type === "add" ||
                line.type === "del" ||
                line.type === "context");
            const isSelected = Boolean(
              activeSelection &&
                activeSelection.filePath === entry.path &&
                activeSelection.side === side &&
                lineNumber >= activeSelection.startLine &&
                lineNumber <= activeSelection.endLine,
            );
            let cellClass = "text-foreground/85";
            if (line.type === "add") {
              cellClass =
                "bg-emerald-500/15 text-emerald-800 dark:text-emerald-300";
            } else if (line.type === "del") {
              cellClass = "bg-rose-500/15 text-rose-800 dark:text-rose-300";
            }
            const code = getDiffLineCode(line);
            return (
              <div
                data-testid={testId}
                data-side={side}
                data-line-number={lineNumber}
                className={cn(
                  "group/line min-w-0 flex items-stretch",
                  cellClass,
                  isSelected &&
                    "bg-sky-500/20 ring-1 ring-inset ring-sky-500/40",
                )}
              >
                {isCommentable && (
                  <button
                    type="button"
                    aria-label={t("diffReview.hunk.addNoteAriaLabel", {
                      path: entry.path,
                      side,
                      line: lineNumber,
                    })}
                    title={t("diffReview.hunk.addNoteTitle")}
                    onClick={(e) => handleSelectLine(line, e.shiftKey, side)}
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
                <span
                  aria-hidden="true"
                  data-testid="diff-split-line-number"
                  className="w-9 shrink-0 select-none px-1.5 text-right text-[10px] text-muted-foreground/65 border-r border-border/30 tabular-nums"
                >
                  {lineNumber}
                </span>
                <div className="min-w-0 flex-1 overflow-x-auto whitespace-pre px-2.5">
                  <span title={code || undefined}>{code || " "}</span>
                </div>
              </div>
            );
          };

          return (
            <div
              key={entry.path}
              className={cn(
                "overflow-hidden rounded-md border transition-colors bg-background",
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
                  className="flex min-w-0 flex-1 items-center justify-between gap-2 px-2.5 py-2.5 md:py-1.5 text-left"
                >
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    {isCollapsed ? (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <StatusIcon status={entry.status} />
                    <span className="min-w-0 flex flex-col sm:flex-row sm:items-center sm:gap-1.5">
                      <span
                        className={cn(
                          "truncate font-mono text-[11px] font-medium",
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
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px]">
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
                  className="overflow-x-auto border-t border-border/60 bg-[hsl(var(--code-bg))] font-mono text-[11px] leading-5"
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
                      <div className="px-3 py-2.5 font-sans text-[11px] text-amber-700 dark:text-amber-300/90">
                        {t("diffReview.omission.messages.tooLarge")}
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
                    <>
                      {splitRows.map((row) => {
                        if (row.kind === "hunk" && row.headerLine) {
                          const pl = row.headerLine;
                          const hunk = hunks[pl.hunkIndex] ?? null;
                          const hunkKey = hunk
                            ? `${entry.path}#hunk-${hunk.index}`
                            : null;
                          return (
                            <div
                              key={row.key}
                              data-testid="diff-hunk-header"
                              className="group/line flex items-stretch sticky left-0 w-full min-w-0 bg-sky-500/10 text-sky-700 dark:text-sky-400"
                            >
                              <div className="flex-1 px-2.5 flex items-center justify-between gap-2 min-w-0">
                                <span
                                  className="truncate min-w-0"
                                  title={pl.raw}
                                >
                                  {getDiffLineCode(pl) || " "}
                                </span>
                                {renderHunkRevertControls(hunk, hunkKey)}
                              </div>
                            </div>
                          );
                        }
                        if (row.kind === "meta" && row.headerLine) {
                          const pl = row.headerLine;
                          return (
                            <div
                              key={row.key}
                              data-testid="diff-meta-row"
                              className="flex items-stretch min-w-0 text-muted-foreground/80"
                            >
                              <div className="flex-1 px-2.5 flex items-center justify-between gap-2 min-w-0">
                                <span
                                  className="truncate min-w-0"
                                  title={pl.raw}
                                >
                                  {getDiffLineCode(pl) || " "}
                                </span>
                              </div>
                            </div>
                          );
                        }
                        const oldLine = row.oldLine;
                        const newLine = row.newLine;
                        const oldLineNumber = oldLine?.oldLine ?? null;
                        const newLineNumber = newLine?.newLine ?? null;
                        const oldAnchoredNotes =
                          oldLineNumber !== null
                            ? fileDraftNotes.filter(
                                (n) =>
                                  n.side === "old" &&
                                  n.endLine === oldLineNumber &&
                                  n.id !== activeSelection?.editingCommentId,
                              )
                            : [];
                        const newAnchoredNotes =
                          newLineNumber !== null
                            ? fileDraftNotes.filter(
                                (n) =>
                                  n.side === "new" &&
                                  n.endLine === newLineNumber &&
                                  n.id !== activeSelection?.editingCommentId,
                              )
                            : [];
                        const showOldEditor = Boolean(
                          activeSelection &&
                            activeSelection.filePath === entry.path &&
                            activeSelection.side === "old" &&
                            oldLineNumber === activeSelection.endLine,
                        );
                        const showNewEditor = Boolean(
                          activeSelection &&
                            activeSelection.filePath === entry.path &&
                            activeSelection.side === "new" &&
                            newLineNumber === activeSelection.endLine,
                        );
                        return (
                          <React.Fragment key={row.key}>
                            <div
                              data-testid="diff-split-row"
                              data-row-kind={row.kind}
                              className="grid grid-cols-2 items-stretch divide-x divide-border/40"
                            >
                              {renderSplitCell("old", oldLine)}
                              {renderSplitCell("new", newLine)}
                            </div>
                            <DiffLineNotes
                              activeSelection={activeSelection}
                              anchoredNotes={oldAnchoredNotes}
                              showEditor={showOldEditor}
                              noteDraft={noteDraft}
                              onNoteDraftChange={setNoteDraft}
                              onSaveEditor={handleSaveNote}
                              onCancelEditor={cancelNoteEditor}
                              onEditNote={editNote}
                              onDeleteNote={deleteNote}
                            />
                            <DiffLineNotes
                              activeSelection={activeSelection}
                              anchoredNotes={newAnchoredNotes}
                              showEditor={showNewEditor}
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
                                isHunk ? "sticky left-0 w-full min-w-0" : "min-w-max",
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
                                  isHunk ? "min-w-0" : "whitespace-pre",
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
  );
};
