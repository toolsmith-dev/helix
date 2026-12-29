import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitMerge,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Link2,
  Loader2,
  MessageSquare,
  MessageSquareText,
  RefreshCw,
  Reply,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Wrench,
  XCircle,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  FileChangeEntry,
  PullRequestComment,
  PullRequestDetail,
  PullRequestSummary,
  Session,
  SourceControlProviderKind,
} from "../../types";
import {
  checkoutPullRequestSession,
  commentPullRequest,
  getPullRequest,
  getPullRequestCheckFeedback,
  getPullRequestDiff,
  getPullRequestReviewThreads,
  listSessionsForPullRequest,
  mergePullRequest,
  resolvePullRequestThread,
  reviewPullRequest,
  setPullRequestDraft,
  updatePullRequestState,
} from "../../api";
import { isLocalBackend } from "../../backend";
import { formatRelativeTime } from "../ProjectSidebar";
import {
  DiffReviewPanel,
  normalizeDiffFilePath,
  type FileCommentSummary,
} from "../DiffReviewPanel";
import {
  formatDiffCommentsForAgent,
  formatFailingChecksPrompt,
  formatPrReviewThreadsPrompt,
  type DiffLineComment,
} from "../../utils/diffComments";
import { setSessionDraft } from "../../utils/sessionDrafts";
import MarkdownMessage from "../MarkdownMessage";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { cn } from "../../lib/utils";
import {
  PrDiffStat,
  PrLabelPill,
  PrStateIcon,
  formatForkBranchLabel,
} from "./prUi";
import RateLimitIndicator from "./RateLimitIndicator";

export function prStateBadgeClass(state: string, isDraft: boolean): string {
  if (isDraft && state === "open") {
    return "border-border bg-muted text-muted-foreground";
  }
  switch (state) {
    case "merged":
      return "border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-400";
    case "closed":
      return "border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-400";
    default:
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400";
  }
}

export function providerDisplayLabel(
  provider?: SourceControlProviderKind | string | null,
): string {
  if (provider === "azure_devops") return "Azure DevOps";
  if (provider === "gitlab") return "GitLab";
  if (provider === "github") return "GitHub";
  return provider ? String(provider) : "";
}

interface TimelineThread {
  id: string;
  threadId: string | null;
  resolveId: string | null;
  filePath: string | null;
  line: number | null;
  isResolved: boolean | null;
  isOutdated: boolean;
  comments: PullRequestComment[];
}

function groupCommentsIntoThreads(comments: PullRequestComment[]): TimelineThread[] {
  const result: TimelineThread[] = [];
  const byThreadId = new Map<string, TimelineThread>();

  for (const c of comments) {
    if (c.threadId) {
      const existing = byThreadId.get(c.threadId);
      if (existing) {
        existing.comments.push(c);
        if (c.isResolved != null) existing.isResolved = c.isResolved;
        if (c.threadNodeId && !existing.resolveId) existing.resolveId = c.threadNodeId;
        if (c.isOutdated) existing.isOutdated = true;
        continue;
      }
      const group: TimelineThread = {
        id: `thread:${c.threadId}`,
        threadId: c.threadId,
        resolveId: c.threadNodeId ?? c.threadId,
        filePath: c.filePath ?? null,
        line: c.line ?? null,
        isResolved: c.isResolved ?? null,
        isOutdated: Boolean(c.isOutdated),
        comments: [c],
      };
      byThreadId.set(c.threadId, group);
      result.push(group);
    } else {
      result.push({
        id: `comment:${c.id}`,
        threadId: null,
        resolveId: c.threadNodeId ?? null,
        filePath: c.filePath ?? null,
        line: c.line ?? null,
        isResolved: c.isResolved ?? null,
        isOutdated: Boolean(c.isOutdated),
        comments: [c],
      });
    }
  }
  return result;
}

export interface PullRequestDetailViewProps {
  projectId: string;
  projectName?: string;
  repoPath?: string;
  prNumber: number;
  onBack?: () => void;
  backLabel?: string;
  onOpenInTab?: (summary: PullRequestSummary) => void;
  onOpenProject?: (projectId: string) => void;
  onSessionCreated?: (sessionId: string) => void;
  onPrUpdated?: (detail: PullRequestDetail) => void;
  fullHeight?: boolean;
}

export default function PullRequestDetailView({
  projectId,
  projectName,
  repoPath,
  prNumber,
  onBack,
  backLabel = "All Pull Requests",
  onOpenInTab,
  onOpenProject,
  onSessionCreated,
  onPrUpdated,
  fullHeight = false,
}: PullRequestDetailViewProps) {
  const [detail, setDetail] = useState<PullRequestDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detailTab, setDetailTab] = useState<"overview" | "files">("overview");
  const [diffFiles, setDiffFiles] = useState<FileChangeEntry[] | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [linkedSessions, setLinkedSessions] = useState<Session[]>([]);
  const [rateLimitTick, setRateLimitTick] = useState(0);
  const forceNextDiffRef = useRef(false);

  const [commentDraft, setCommentDraft] = useState("");
  const [submittingComment, setSubmittingComment] = useState(false);
  const [replyingThreadId, setReplyingThreadId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState("");
  const [submittingReply, setSubmittingReply] = useState(false);
  const [threadFilter, setThreadFilter] = useState<"all" | "unresolved">("all");
  const [expandedResolvedThreads, setExpandedResolvedThreads] = useState<Record<string, boolean>>({});
  const [resolvingThreadId, setResolvingThreadId] = useState<string | null>(null);

  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{
    tone: "info" | "success" | "error";
    text: string;
  } | null>(null);
  const [mergeMethod, setMergeMethod] = useState<"squash" | "merge" | "rebase">("squash");
  const [confirmingMerge, setConfirmingMerge] = useState(false);
  const [mergeCommitTitle, setMergeCommitTitle] = useState("");
  const [showPassingChecks, setShowPassingChecks] = useState(false);
  const [copiedField, setCopiedField] = useState<"branch" | "url" | null>(null);

  const conversationRef = useRef<HTMLDivElement | null>(null);

  // Keep onPrUpdated in a ref so parent re-renders never trigger an infinite fetch loop!
  const onPrUpdatedRef = useRef(onPrUpdated);
  useEffect(() => {
    onPrUpdatedRef.current = onPrUpdated;
  }, [onPrUpdated]);

  const loadLinkedSessions = useCallback(async () => {
    try {
      const list = await listSessionsForPullRequest(projectId, prNumber);
      setLinkedSessions(list ?? []);
    } catch {
      setLinkedSessions([]);
    }
  }, [projectId, prNumber]);

  const loadDetail = useCallback(
    async (notifyParent = false, forceRefresh = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = forceRefresh
          ? await getPullRequest(projectId, prNumber, true)
          : await getPullRequest(projectId, prNumber);
        setDetail(res);
        if (notifyParent) {
          onPrUpdatedRef.current?.(res);
        }
      } catch (err) {
        setError(String(err));
      } finally {
        setLoading(false);
        setRateLimitTick((t) => t + 1);
      }
    },
    [projectId, prNumber],
  );

  useEffect(() => {
    setDetail(null);
    setDetailTab("overview");
    setDiffFiles(null);
    forceNextDiffRef.current = false;
    setCommentDraft("");
    setReplyingThreadId(null);
    setReplyDraft("");
    setThreadFilter("all");
    setExpandedResolvedThreads({});
    setActionMessage(null);
    setConfirmingMerge(false);
    setMergeCommitTitle("");
    setShowPassingChecks(false);
    void loadDetail(false);
    void loadLinkedSessions();
  }, [projectId, prNumber, loadDetail, loadLinkedSessions]);

  const loadDiff = useCallback(
    async (forceRefresh = false) => {
      setDiffLoading(true);
      try {
        const files = forceRefresh
          ? await getPullRequestDiff(projectId, prNumber, true)
          : await getPullRequestDiff(projectId, prNumber);
        setDiffFiles(files);
      } catch (err) {
        setActionMessage({ tone: "error", text: `Failed to load diff: ${String(err)}` });
      } finally {
        setDiffLoading(false);
        setRateLimitTick((t) => t + 1);
      }
    },
    [projectId, prNumber],
  );

  const handleOpenFilesTab = async () => {
    setDetailTab("files");
    if (diffFiles !== null) return;
    const shouldForce = forceNextDiffRef.current;
    forceNextDiffRef.current = false;
    await loadDiff(shouldForce);
  };

  const handleComment = async () => {
    if (!commentDraft.trim()) return;
    setSubmittingComment(true);
    setActionMessage(null);
    try {
      await commentPullRequest(projectId, prNumber, commentDraft.trim());
      setCommentDraft("");
      setActionMessage({ tone: "success", text: "Comment posted." });
      await loadDetail(true);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setSubmittingComment(false);
    }
  };

  const handleReplyToThread = async (threadId: string) => {
    if (!replyDraft.trim()) return;
    setSubmittingReply(true);
    setActionMessage(null);
    try {
      await commentPullRequest(projectId, prNumber, replyDraft.trim(), threadId);
      setReplyDraft("");
      setReplyingThreadId(null);
      setActionMessage({ tone: "success", text: "Reply posted." });
      await loadDetail(true);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setSubmittingReply(false);
    }
  };

  const handleResolveThread = async (thread: TimelineThread, nextResolved: boolean) => {
    if (!thread.resolveId) return;
    setResolvingThreadId(thread.id);
    setActionMessage(null);
    try {
      await resolvePullRequestThread(projectId, prNumber, thread.resolveId, nextResolved);
      setActionMessage({
        tone: "success",
        text: nextResolved ? "Review thread resolved." : "Review thread reopened.",
      });
      await loadDetail(true);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setResolvingThreadId(null);
    }
  };

  const handleReview = async (verdict: "approve" | "request_changes") => {
    if (
      verdict === "request_changes" &&
      detail?.summary.provider === "github" &&
      !commentDraft.trim()
    ) {
      setActionMessage({
        tone: "info",
        text: "Please write feedback in the comment box below before requesting changes on GitHub.",
      });
      return;
    }
    setActionBusy(verdict);
    setActionMessage(null);
    try {
      await reviewPullRequest(projectId, prNumber, verdict, commentDraft.trim() || null);
      setCommentDraft("");
      setActionMessage({
        tone: "success",
        text: verdict === "approve" ? "Approved pull request." : "Requested changes.",
      });
      await loadDetail(true);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setActionBusy(null);
    }
  };

  const handleConfirmMerge = async () => {
    setActionBusy("merge");
    setActionMessage(null);
    try {
      await mergePullRequest(
        projectId,
        prNumber,
        mergeMethod,
        mergeCommitTitle.trim() || null,
      );
      setConfirmingMerge(false);
      setMergeCommitTitle("");
      setActionMessage({ tone: "success", text: "Pull request merged." });
      await loadDetail(true);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setActionBusy(null);
    }
  };

  const handleToggleState = async (nextState: "open" | "closed") => {
    setActionBusy("state");
    setActionMessage(null);
    try {
      await updatePullRequestState(projectId, prNumber, nextState);
      setConfirmingMerge(false);
      const isAdo = detail?.summary.provider === "azure_devops";
      setActionMessage({
        tone: "success",
        text:
          nextState === "closed"
            ? isAdo
              ? "Pull request abandoned."
              : "Pull request closed."
            : isAdo
              ? "Pull request reactivated."
              : "Pull request reopened.",
      });
      await loadDetail(true);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setActionBusy(null);
    }
  };

  const handleToggleDraft = async (nextDraft: boolean) => {
    setActionBusy("draft");
    setActionMessage(null);
    try {
      await setPullRequestDraft(projectId, prNumber, nextDraft);
      setActionMessage({
        tone: "success",
        text: nextDraft ? "Converted to draft." : "Marked ready for review.",
      });
      await loadDetail(true);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setActionBusy(null);
    }
  };

  const handleCheckoutSession = async () => {
    setActionBusy("checkout");
    setActionMessage(null);
    try {
      const session = await checkoutPullRequestSession(projectId, prNumber);
      await loadLinkedSessions();
      onSessionCreated?.(session.id);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setActionBusy(null);
    }
  };

  const sendPromptToPrSession = async (prompt: string) => {
    let targetSession = linkedSessions[0] ?? null;
    if (!targetSession) {
      targetSession = await checkoutPullRequestSession(projectId, prNumber);
      await loadLinkedSessions();
    }
    setSessionDraft(targetSession.id, prompt);
    window.dispatchEvent(
      new CustomEvent("helix:session-prefill-prompt", {
        detail: { sessionId: targetSession.id, prompt },
      }),
    );
    onSessionCreated?.(targetSession.id);
  };

  const handleFixFailingChecks = async (): Promise<string | void> => {
    setActionBusy("fix_checks");
    setActionMessage(null);
    try {
      const feedback = await getPullRequestCheckFeedback({
        projectId,
        number: prNumber,
        branch: detail?.summary.headBranch ?? null,
      });
      if (feedback.failingCount === 0 && feedback.failingChecks.length === 0) {
        const msg = `No failing CI checks found on PR #${feedback.prNumber}.`;
        setActionMessage({ tone: "info", text: msg });
        return msg;
      }
      const prompt = formatFailingChecksPrompt(feedback);
      await sendPromptToPrSession(prompt);
      const msg = `Loaded ${feedback.failingCount} failing ${feedback.failingCount === 1 ? "check" : "checks"} into session composer.`;
      setActionMessage({ tone: "success", text: msg });
      return msg;
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
      throw err;
    } finally {
      setActionBusy(null);
    }
  };

  const handleAddressPrReviewComments = async (): Promise<string | void> => {
    setActionBusy("address_comments");
    setActionMessage(null);
    try {
      const response = await getPullRequestReviewThreads({
        projectId,
        number: prNumber,
        branch: detail?.summary.headBranch ?? null,
      });
      if (response.unresolvedCount === 0 && response.threads.length === 0) {
        const msg = `No unresolved PR review comments found on PR #${response.prNumber}.`;
        setActionMessage({ tone: "info", text: msg });
        return msg;
      }
      const prompt = formatPrReviewThreadsPrompt(response);
      await sendPromptToPrSession(prompt);
      const msg = `Loaded ${response.unresolvedCount} unresolved review ${response.unresolvedCount === 1 ? "thread" : "threads"} into session composer.`;
      setActionMessage({ tone: "success", text: msg });
      return msg;
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
      throw err;
    } finally {
      setActionBusy(null);
    }
  };

  const handleSendDiffCommentsToSession = async (notes: DiffLineComment[]) => {
    if (notes.length === 0) return;
    const prompt = formatDiffCommentsForAgent(notes);
    await sendPromptToPrSession(prompt);
    setActionMessage({
      tone: "success",
      text: `Loaded ${notes.length} diff review ${notes.length === 1 ? "note" : "notes"} into session composer.`,
    });
  };

  const handleOpenExternal = (url: string) => {
    if (isLocalBackend()) {
      void openUrl(url).catch(() => {
        window.open(url, "_blank", "noreferrer");
      });
    } else {
      window.open(url, "_blank", "noreferrer");
    }
  };

  const handleCopy = (field: "branch" | "url", text: string) => {
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedField(field);
      window.setTimeout(() => {
        setCopiedField((cur) => (cur === field ? null : cur));
      }, 1600);
    });
  };

  const threads = useMemo(
    () => (detail ? groupCommentsIntoThreads(detail.comments) : []),
    [detail],
  );

  const threadStats = useMemo(() => {
    let unresolved = 0;
    let resolved = 0;
    for (const t of threads) {
      if (t.isResolved === false) unresolved++;
      else if (t.isResolved === true) resolved++;
    }
    const effectiveUnresolved =
      detail?.unresolvedThreadCount ?? detail?.summary.unresolvedThreadCount ?? unresolved;
    return {
      unresolved: effectiveUnresolved,
      resolved,
      hasThreadStates: unresolved > 0 || resolved > 0 || effectiveUnresolved > 0,
    };
  }, [threads, detail?.unresolvedThreadCount, detail?.summary.unresolvedThreadCount]);

  const visibleThreads = useMemo(() => {
    if (threadFilter === "unresolved") {
      return threads.filter((t) => t.isResolved === false);
    }
    return threads;
  }, [threads, threadFilter]);

  const commentsByFile = useMemo(() => {
    const map: Record<string, FileCommentSummary> = {};
    for (const t of threads) {
      if (!t.filePath) continue;
      const key = normalizeDiffFilePath(t.filePath);
      const entry = map[key] ?? { total: 0, unresolved: 0 };
      entry.total += t.comments.length;
      if (t.isResolved === false) {
        entry.unresolved += 1;
      }
      map[key] = entry;
    }
    return map;
  }, [threads]);

  const checkStats = useMemo(() => {
    const checks = detail?.checks ?? [];
    const failing = checks.filter((c) => c.status === "failing");
    const pending = checks.filter((c) => c.status === "pending");
    const passing = checks.filter((c) => c.status === "passing" || c.status === "neutral");
    return { total: checks.length, failing, pending, passing };
  }, [detail?.checks]);

  // Unified Done vs To-Do readiness computation
  const readiness = useMemo(() => {
    if (!detail) return null;
    const isOpen = detail.summary.state === "open";
    const isMerged = detail.summary.state === "merged";
    const isDraft = Boolean(detail.summary.isDraft && isOpen);
    const mergeState =
      detail.mergeStateStatus ??
      detail.summary.mergeStateStatus ??
      (detail.mergeable === false ? "dirty" : detail.mergeable === true ? "clean" : null);

    const draftDone = !isDraft;
    const reviewDone = detail.summary.reviewDecision === "approved";
    const checksFailing =
      checkStats.failing.length > 0 || detail.summary.checksState === "failing";
    const checksPending =
      !checksFailing &&
      (checkStats.pending.length > 0 || detail.summary.checksState === "pending");
    const checksDone = !checksFailing && !checksPending;
    const threadsDone = threadStats.unresolved === 0;
    const isBehind = mergeState === "behind";
    const isPolicyBlocked = mergeState === "blocked";
    const isMergeFailure = mergeState === "unstable";
    const hasConflicts =
      mergeState === "dirty" ||
      (detail.mergeable === false && !isPolicyBlocked && !isBehind && !isMergeFailure);
    const mergeableDone = !hasConflicts && !isBehind && !isPolicyBlocked && !isMergeFailure;

    const steps = [draftDone, reviewDone, checksDone, threadsDone, mergeableDone];
    const doneCount = steps.filter(Boolean).length;
    const todoCount = steps.length - doneCount;

    return {
      isOpen,
      isMerged,
      isDraft,
      mergeState,
      draftDone,
      reviewDone,
      checksFailing,
      checksPending,
      checksDone,
      threadsDone,
      hasConflicts,
      isBehind,
      isPolicyBlocked,
      isMergeFailure,
      mergeableDone,
      doneCount,
      todoCount,
      totalChecksCount: steps.length,
    };
  }, [detail, checkStats, threadStats.unresolved]);

  const isMergeBlockedByDraft = Boolean(detail?.summary.isDraft && detail?.summary.state === "open");
  const isMergeBlockedByConflicts = Boolean(readiness?.hasConflicts);
  const mergeDisabled =
    actionBusy !== null || isMergeBlockedByDraft || isMergeBlockedByConflicts;
  const isAzureDevOps = detail?.summary.provider === "azure_devops";

  const filesCount = diffFiles?.length ?? detail?.summary.changedFiles ?? null;
  const canResolveThreads = detail?.capabilities.resolveThreads ?? true;

  const jumpToUnresolvedThreads = () => {
    setDetailTab("overview");
    setThreadFilter("unresolved");
    requestAnimationFrame(() => {
      conversationRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    });
  };

  const content = (
    <div className="space-y-4">
      {/* Top context & action toolbar */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          {onBack && (
            <Button type="button" variant="ghost" size="sm" onClick={onBack}>
              <ArrowLeft className="h-3.5 w-3.5 mr-1" />
              {backLabel}
            </Button>
          )}
          {projectName && (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground min-w-0">
              {onOpenProject ? (
                <button
                  type="button"
                  onClick={() => onOpenProject(projectId)}
                  className="font-medium text-foreground hover:text-primary hover:underline truncate"
                >
                  {projectName}
                </button>
              ) : (
                <span className="font-medium text-foreground truncate">{projectName}</span>
              )}
              {repoPath && (
                <span className="font-mono text-[11px] truncate opacity-80">({repoPath})</span>
              )}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              if (detailTab === "files") {
                void loadDiff(true);
              } else {
                setDiffFiles(null);
                forceNextDiffRef.current = true;
              }
              void loadDetail(true, true);
              void loadLinkedSessions();
            }}
            disabled={loading}
            aria-label="Refresh pull request"
            title="Refresh pull request"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </Button>
          {detail && onOpenInTab && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenInTab(detail.summary)}
            >
              <ArrowUpRight className="h-3.5 w-3.5 mr-1" />
              Open in Tab
            </Button>
          )}
          {detail && linkedSessions.length > 0 && onSessionCreated && (
            <Button
              type="button"
              size="sm"
              onClick={() => onSessionCreated(linkedSessions[0].id)}
              title={`Open linked session: ${linkedSessions[0].title}`}
            >
              <Sparkles className="h-3.5 w-3.5 mr-1" />
              Open Linked Session
            </Button>
          )}
          {detail && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={actionBusy !== null}
              onClick={handleCheckoutSession}
              title="Fetch PR branch into an isolated git worktree and start a Helix agent session"
            >
              {actionBusy === "checkout" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
              ) : (
                <GitBranch className="h-3.5 w-3.5 mr-1 text-primary" />
              )}
              {linkedSessions.length > 0 ? "New Worktree Session" : "Open in Worktree Session"}
            </Button>
          )}
          {detail?.summary.url && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => handleOpenExternal(detail.summary.url)}
              title={`Open in ${providerDisplayLabel(detail.summary.provider)}`}
            >
              <ExternalLink className="h-3.5 w-3.5 mr-1" />
              Open
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
          {error}
        </div>
      )}

      <RateLimitIndicator
        provider={detail?.summary.provider}
        refreshKey={rateLimitTick}
      />

      {loading && !detail ? (
        <div className="flex items-center gap-2 py-10 justify-center text-xs text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading pull request #{prNumber}…
        </div>
      ) : detail ? (
        <div className="space-y-4">
          {/* PR Title & Metadata Header Card */}
          <div
            data-testid="pr-detail-header-card"
            className="rounded-xl border border-border bg-card/60 p-3.5 sm:p-4 space-y-2.5 sm:space-y-3"
          >
            {/* Top metadata & quick-copy bar */}
            <div
              data-testid="pr-detail-meta-bar"
              className="flex flex-wrap items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2 flex-wrap min-w-0">
                <PrStateIcon
                  state={detail.summary.state}
                  isDraft={detail.summary.isDraft}
                  className="h-4 w-4 shrink-0"
                />
                <Badge
                  variant="outline"
                  className={cn(
                    "text-[10px] py-0 capitalize shrink-0",
                    prStateBadgeClass(detail.summary.state, detail.summary.isDraft),
                  )}
                >
                  {detail.summary.isDraft && detail.summary.state === "open"
                    ? "Draft"
                    : detail.summary.state}
                </Badge>
                <Badge variant="secondary" className="text-[10px] py-0 shrink-0">
                  {providerDisplayLabel(detail.summary.provider)}
                </Badge>
                <span className="text-xs font-mono text-muted-foreground shrink-0">
                  #{detail.summary.number}
                </span>
              </div>

              {detail.summary.url && (
                <button
                  type="button"
                  aria-label="Copy pull request link"
                  title="Copy pull request link"
                  onClick={() => handleCopy("url", detail.summary.url)}
                  className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground shrink-0"
                >
                  {copiedField === "url" ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-500" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Link2 className="h-3 w-3" />
                      <span>Copy link</span>
                    </>
                  )}
                </button>
              )}
            </div>

            {/* Full-width PR title, branch pill, author/timestamps, and labels */}
            <div className="space-y-2 min-w-0">
              <h3
                data-testid="pr-detail-title"
                className="w-full min-w-0 break-words text-base font-semibold text-foreground leading-snug"
              >
                {detail.summary.title}
              </h3>

              <div className="flex items-center gap-2 flex-wrap text-xs text-muted-foreground min-w-0">
                <span className="inline-flex items-center gap-1 font-mono text-[11px] bg-muted/80 px-1.5 py-0.5 rounded max-w-full min-w-0 overflow-hidden">
                  <span className="min-w-0 truncate max-w-[160px] sm:max-w-[220px]">
                    {formatForkBranchLabel(
                      detail.summary.headBranch,
                      detail.summary.headRepoFullName,
                      repoPath,
                    )}
                  </span>
                  <span className="opacity-60 shrink-0">→</span>
                  <span className="min-w-0 truncate max-w-[96px] sm:max-w-[140px]">
                    {detail.summary.baseBranch}
                  </span>
                  <button
                    type="button"
                    aria-label="Copy source branch name"
                    title="Copy source branch name"
                    onClick={() => handleCopy("branch", detail.summary.headBranch)}
                    className="ml-0.5 p-0.5 rounded hover:bg-background/80 text-muted-foreground hover:text-foreground shrink-0"
                  >
                    {copiedField === "branch" ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                </span>
              </div>

              <div
                data-testid="pr-detail-author-row"
                className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground min-w-0"
              >
                {detail.summary.author && (
                  <span className="inline-flex items-center gap-1 max-w-full min-w-0">
                    <span className="shrink-0">Opened by</span>
                    <strong className="font-medium text-foreground truncate">
                      {detail.summary.author.displayName || detail.summary.author.login}
                    </strong>
                  </span>
                )}
                {detail.summary.createdAt && (
                  <span
                    className="whitespace-nowrap"
                    title={new Date(detail.summary.createdAt).toLocaleString()}
                  >
                    • {formatRelativeTime(detail.summary.createdAt)} ago
                  </span>
                )}
                {detail.summary.updatedAt && (
                  <span
                    className="whitespace-nowrap"
                    title={new Date(detail.summary.updatedAt).toLocaleString()}
                  >
                    • Updated {formatRelativeTime(detail.summary.updatedAt)}
                  </span>
                )}
                <PrDiffStat
                  additions={detail.summary.additions}
                  deletions={detail.summary.deletions}
                  changedFiles={detail.summary.changedFiles}
                  className="text-[11px] shrink-0"
                />
              </div>

              {detail.summary.labels.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                  {detail.summary.labels.map((l) => (
                    <PrLabelPill key={l.name} label={l} />
                  ))}
                </div>
              )}
            </div>

            {/* Linked Helix Sessions Bar */}
            {linkedSessions.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap pt-2 border-t border-border/60 text-xs">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground shrink-0">
                  <Sparkles className="h-3 w-3 text-primary" />
                  Linked Helix sessions ({linkedSessions.length}):
                </span>
                {linkedSessions.map((sess) => (
                  <button
                    key={sess.id}
                    type="button"
                    onClick={() => onSessionCreated?.(sess.id)}
                    className="inline-flex items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-2.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/20 transition-colors max-w-[240px]"
                    title={`Open session: ${sess.title}`}
                  >
                    <MessageSquare className="h-3 w-3 shrink-0" />
                    <span className="truncate">{sess.title}</span>
                  </button>
                ))}
              </div>
            )}

            {/* Sub-tabs: Overview vs Files */}
            <div className="flex items-center gap-2 flex-wrap pt-2 border-t border-border/60">
              <Button
                type="button"
                size="sm"
                variant={detailTab === "overview" ? "secondary" : "ghost"}
                onClick={() => setDetailTab("overview")}
              >
                <MessageSquare className="h-3.5 w-3.5 mr-1" />
                Overview ({detail.comments.length})
              </Button>
              <Button
                type="button"
                size="sm"
                variant={detailTab === "files" ? "secondary" : "ghost"}
                onClick={handleOpenFilesTab}
              >
                <FileDiff className="h-3.5 w-3.5 mr-1" />
                Files Changed{filesCount != null ? ` (${filesCount})` : ""}
              </Button>
            </div>
          </div>

          {actionMessage && (
            <div
              role="status"
              className={cn(
                "rounded-lg border px-3 py-2 text-xs flex items-center gap-2",
                actionMessage.tone === "error"
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : actionMessage.tone === "success"
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
              )}
            >
              <span>{actionMessage.text}</span>
            </div>
          )}

          {detailTab === "files" ? (
            <div className="rounded-xl border border-border bg-card/40 overflow-hidden">
              {diffLoading ? (
                <div className="flex items-center gap-2 p-6 text-xs text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Loading changed files…
                </div>
              ) : (
                <DiffReviewPanel
                  changes={diffFiles ?? []}
                  emptyMessage="No file changes found in this pull request."
                  reviewScopeKey={`${projectId}:${prNumber}:${detail.headSha || detail.summary.updatedAt}`}
                  commentsByFile={commentsByFile}
                  onSendDiffComments={handleSendDiffCommentsToSession}
                  onFixFailingChecks={
                    readiness?.checksFailing ? handleFixFailingChecks : undefined
                  }
                  onAddressPrReviewComments={
                    readiness && !readiness.threadsDone
                      ? handleAddressPrReviewComments
                      : undefined
                  }
                />
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {/* Unified Done vs To-Do Merge Readiness Checklist Card */}
              {readiness && (
                <div
                  aria-label="Merge readiness checklist"
                  className="rounded-xl border border-border bg-card/50 divide-y divide-border/60 overflow-hidden"
                >
                  {/* Readiness Summary Header */}
                  <div
                    className={cn(
                      "px-4 py-3 flex items-center justify-between gap-2 flex-wrap",
                      readiness.isMerged
                        ? "bg-violet-500/10"
                        : !readiness.isOpen
                          ? "bg-muted/40"
                          : readiness.todoCount === 0
                            ? "bg-emerald-500/10"
                            : "bg-amber-500/8",
                    )}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {readiness.isMerged ? (
                        <GitMerge className="h-4 w-4 text-violet-600 dark:text-violet-400 shrink-0" />
                      ) : !readiness.isOpen ? (
                        <GitPullRequestClosed className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0" />
                      ) : readiness.todoCount === 0 ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      ) : (
                        <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" />
                      )}
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-foreground">
                          {readiness.isMerged
                            ? "Merged (Done)"
                            : !readiness.isOpen
                              ? isAzureDevOps
                                ? "Abandoned without merging"
                                : "Closed without merging"
                              : readiness.todoCount === 0
                                ? "Ready to merge"
                                : `${readiness.todoCount} ${readiness.todoCount === 1 ? "item" : "items"} to do before merge`}
                        </div>
                        <div className="text-[11px] text-muted-foreground">
                          {readiness.isMerged
                            ? `Merged into ${detail.summary.baseBranch}`
                            : !readiness.isOpen
                              ? isAzureDevOps
                                ? "Reactivate this pull request to continue review or merge."
                                : "Reopen this pull request to continue review or merge."
                              : readiness.todoCount === 0
                                ? "All readiness checks, reviews, and threads are complete."
                                : "Green checks are done; highlighted items still need attention."}
                        </div>
                      </div>
                    </div>

                    {readiness.isOpen && (
                      <Badge
                        variant="outline"
                        className={cn(
                          "text-[10px] py-0.5 tabular-nums shrink-0",
                          readiness.todoCount === 0
                            ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                            : "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-400",
                        )}
                      >
                        {readiness.doneCount} / {readiness.totalChecksCount} done
                      </Badge>
                    )}
                  </div>

                  {/* Checklist Row 1: Draft Status (shown on open PRs) */}
                  {readiness.isOpen && (
                    <div className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        {readiness.draftDone ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
                        ) : (
                          <GitPullRequestDraft className="h-4 w-4 text-amber-500 shrink-0" />
                        )}
                        <span className="text-foreground">
                          {readiness.draftDone ? (
                            <>
                              <strong className="font-medium">Ready for review</strong>{" "}
                              <span className="text-muted-foreground">— not a draft</span>
                            </>
                          ) : (
                            <>
                              <strong className="font-medium">Still in draft</strong>{" "}
                              <span className="text-muted-foreground">
                                — mark ready for review before merging
                              </span>
                            </>
                          )}
                        </span>
                      </div>
                      {!readiness.draftDone && detail.capabilities.draft && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={actionBusy !== null}
                          onClick={() => void handleToggleDraft(false)}
                          className="h-7 text-xs shrink-0"
                        >
                          {actionBusy === "draft" && (
                            <Loader2 className="h-3 w-3 animate-spin mr-1" />
                          )}
                          Ready for Review
                        </Button>
                      )}
                    </div>
                  )}

                  {/* Checklist Row 2: Reviews & Approvals */}
                  <div className="px-3.5 py-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        {readiness.reviewDone ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
                        ) : detail.summary.reviewDecision === "changes_requested" ? (
                          <XCircle className="h-4 w-4 text-rose-500 shrink-0" />
                        ) : (
                          <Clock className="h-4 w-4 text-amber-500 shrink-0" />
                        )}
                        <span className="font-medium text-foreground">
                          Reviews
                          {detail.reviewers.length > 0 ? ` (${detail.reviewers.length})` : ""}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {readiness.reviewDone
                            ? "Approved"
                            : detail.summary.reviewDecision === "changes_requested"
                              ? "Changes requested"
                              : "Waiting for approval"}
                        </span>
                      </div>
                      {detail.summary.reviewDecision && (
                        <Badge
                          variant="outline"
                          className={cn(
                            "text-[10px] py-0 capitalize",
                            detail.summary.reviewDecision === "approved"
                              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                              : detail.summary.reviewDecision === "changes_requested"
                                ? "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-400"
                                : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400",
                          )}
                        >
                          {detail.summary.reviewDecision.replace("_", " ")}
                        </Badge>
                      )}
                    </div>
                    {detail.reviewers.length === 0 ? (
                      <div className="text-[11px] text-muted-foreground pl-6">
                        No reviewers assigned yet.
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5 pl-6">
                        {detail.reviewers.map((r, idx) => (
                          <div
                            key={`${r.actor.login}-${idx}`}
                            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background/70 px-2 py-0.5 text-[11px]"
                          >
                            {r.status === "approved" ? (
                              <CheckCircle2 className="h-3 w-3 text-emerald-500 shrink-0" />
                            ) : r.status === "changes_requested" ? (
                              <XCircle className="h-3 w-3 text-rose-500 shrink-0" />
                            ) : (
                              <Clock className="h-3 w-3 text-amber-500 shrink-0" />
                            )}
                            <span className="font-medium text-foreground truncate max-w-[140px]">
                              {r.actor.displayName || r.actor.login}
                            </span>
                            <span className="text-[10px] text-muted-foreground capitalize">
                              {r.status.replace("_", " ")}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Checklist Row 3: CI Checks */}
                  <div className="px-3.5 py-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        {readiness.checksFailing ? (
                          <XCircle className="h-4 w-4 text-rose-500 shrink-0" />
                        ) : readiness.checksPending ? (
                          <Clock className="h-4 w-4 text-amber-500 shrink-0" />
                        ) : (
                          <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
                        )}
                        <span className="font-medium text-foreground">
                          CI Checks{checkStats.total > 0 ? ` (${checkStats.total})` : ""}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {checkStats.total === 0
                            ? detail.summary.checksState === "failing"
                              ? "Failing"
                              : detail.summary.checksState === "pending"
                                ? "Running"
                                : "No checks reported"
                            : [
                                checkStats.failing.length > 0 &&
                                  `${checkStats.failing.length} failing`,
                                checkStats.pending.length > 0 &&
                                  `${checkStats.pending.length} pending`,
                                checkStats.passing.length > 0 &&
                                  `${checkStats.passing.length} passing`,
                              ]
                                .filter(Boolean)
                                .join(" · ")}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {readiness.checksFailing && readiness.isOpen && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={actionBusy !== null}
                            onClick={() => void handleFixFailingChecks().catch(() => {})}
                            className="h-7 text-xs gap-1.5"
                          >
                            {actionBusy === "fix_checks" ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Wrench className="h-3 w-3 text-rose-500" />
                            )}
                            <span>Fix Failing Checks</span>
                          </Button>
                        )}
                        {checkStats.passing.length > 3 && (
                          <button
                            type="button"
                            onClick={() => setShowPassingChecks((v) => !v)}
                            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground shrink-0"
                          >
                            {showPassingChecks ? (
                              <>
                                <ChevronDown className="h-3 w-3" />
                                Hide passing
                              </>
                            ) : (
                              <>
                                <ChevronRight className="h-3 w-3" />
                                Show {checkStats.passing.length} passing
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                    {checkStats.total > 0 && (
                      <div className="space-y-1 pl-6">
                        {[
                          ...checkStats.failing,
                          ...checkStats.pending,
                          ...(checkStats.passing.length <= 3 || showPassingChecks
                            ? checkStats.passing
                            : []),
                        ].map((c, idx) => (
                          <div
                            key={`${c.name}-${idx}`}
                            className="flex items-center justify-between gap-2 text-xs py-0.5"
                          >
                            <span className="flex items-center gap-1.5 min-w-0">
                              {c.status === "passing" ? (
                                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
                              ) : c.status === "failing" ? (
                                <XCircle className="h-3.5 w-3.5 text-rose-500 shrink-0" />
                              ) : (
                                <Clock className="h-3.5 w-3.5 text-amber-500 shrink-0" />
                              )}
                              {c.url ? (
                                <button
                                  type="button"
                                  onClick={() => handleOpenExternal(c.url!)}
                                  className="truncate text-left hover:text-primary hover:underline"
                                >
                                  {c.name}
                                </button>
                              ) : (
                                <span className="truncate">{c.name}</span>
                              )}
                            </span>
                            <span
                              className={cn(
                                "text-[11px] text-muted-foreground shrink-0",
                                !c.detail && "capitalize",
                              )}
                            >
                              {c.detail || c.status}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Checklist Row 4: Review Threads */}
                  {readiness.isOpen && (
                    <div className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        {readiness.threadsDone ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
                        ) : (
                          <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />
                        )}
                        <span className="text-foreground">
                          {readiness.threadsDone ? (
                            <>
                              <strong className="font-medium">Review threads</strong>{" "}
                              <span className="text-muted-foreground">
                                — {threadStats.resolved > 0 ? "all resolved" : "none unresolved"}
                              </span>
                            </>
                          ) : (
                            <>
                              <strong className="font-medium text-amber-700 dark:text-amber-400">
                                {threadStats.unresolved} unresolved review{" "}
                                {threadStats.unresolved === 1 ? "thread" : "threads"}
                              </strong>{" "}
                              <span className="text-muted-foreground">
                                — address and resolve before merging
                              </span>
                            </>
                          )}
                        </span>
                      </div>
                      {!readiness.threadsDone && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={actionBusy !== null}
                            onClick={() =>
                              void handleAddressPrReviewComments().catch(() => {})
                            }
                            className="h-7 text-xs gap-1.5"
                          >
                            {actionBusy === "address_comments" ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <MessageSquareText className="h-3 w-3 text-amber-500" />
                            )}
                            <span>Address PR Review Comments</span>
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={jumpToUnresolvedThreads}
                            className="h-7 text-xs shrink-0"
                          >
                            View unresolved
                          </Button>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Checklist Row 5: Mergeability & Conflicts */}
                  {readiness.isOpen && (
                    <div className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs flex-wrap">
                      <div className="flex items-center gap-2 min-w-0">
                        {readiness.hasConflicts ? (
                          <ShieldAlert className="h-4 w-4 text-rose-500 shrink-0" />
                        ) : readiness.isBehind || readiness.isPolicyBlocked || readiness.isMergeFailure ? (
                          <AlertTriangle className="h-4 w-4 text-amber-500 shrink-0" />
                        ) : (
                          <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
                        )}
                        <span
                          className={cn(
                            readiness.hasConflicts
                              ? "text-rose-700 dark:text-rose-400 font-medium"
                              : readiness.isBehind || readiness.isPolicyBlocked || readiness.isMergeFailure
                                ? "text-amber-700 dark:text-amber-400 font-medium"
                                : "text-foreground",
                          )}
                        >
                          {readiness.hasConflicts ? (
                            <>
                              Merge conflicts with{" "}
                              <code className="font-mono">{detail.summary.baseBranch}</code>
                            </>
                          ) : readiness.isBehind ? (
                            <>
                              Branch is behind{" "}
                              <code className="font-mono">{detail.summary.baseBranch}</code>
                            </>
                          ) : readiness.isPolicyBlocked ? (
                            <>Blocked by repository merge rules or required approvals</>
                          ) : readiness.isMergeFailure ? (
                            <>Merge status reported a failure — review policies or retry</>
                          ) : (
                            <>
                              <strong className="font-medium">No merge conflicts</strong>{" "}
                              <span className="text-muted-foreground">
                                with <code className="font-mono">{detail.summary.baseBranch}</code>
                              </span>
                            </>
                          )}
                        </span>
                      </div>
                      {(readiness.hasConflicts || readiness.checksFailing) && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={actionBusy !== null}
                          onClick={() => {
                            if (linkedSessions.length > 0 && onSessionCreated) {
                              onSessionCreated(linkedSessions[0].id);
                            } else {
                              void handleCheckoutSession();
                            }
                          }}
                          className="h-7 text-xs shrink-0"
                        >
                          <GitBranch className="h-3 w-3 mr-1 text-primary" />
                          {linkedSessions.length > 0
                            ? "Fix in Linked Session"
                            : "Resolve in Worktree Session"}
                        </Button>
                      )}
                    </div>
                  )}

                  {/* Review, Merge & Lifecycle Actions */}
                  {detail.summary.state === "open" ? (
                    <div className="px-3.5 py-3 space-y-2.5 bg-card/70">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {detail.capabilities.review && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={actionBusy !== null}
                                onClick={() => void handleReview("approve")}
                              >
                                {actionBusy === "approve" ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                                ) : (
                                  <CheckCircle2 className="h-3.5 w-3.5 mr-1 text-emerald-500" />
                                )}
                                Approve
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                disabled={actionBusy !== null}
                                onClick={() => void handleReview("request_changes")}
                              >
                                {actionBusy === "request_changes" ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                                ) : (
                                  <XCircle className="h-3.5 w-3.5 mr-1 text-rose-500" />
                                )}
                                Request Changes
                              </Button>
                            </>
                          )}
                          {detail.capabilities.draft && !detail.summary.isDraft && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={actionBusy !== null}
                              onClick={() => void handleToggleDraft(true)}
                              className="text-muted-foreground hover:text-foreground"
                            >
                              Convert to Draft
                            </Button>
                          )}
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={actionBusy !== null}
                            onClick={() => void handleToggleState("closed")}
                            className="text-muted-foreground hover:text-rose-500"
                          >
                            <GitPullRequestClosed className="h-3.5 w-3.5 mr-1" />
                            {isAzureDevOps ? "Abandon PR" : "Close PR"}
                          </Button>
                        </div>

                        {detail.capabilities.merge && (
                          <div className="flex items-center gap-2">
                            <div className="w-36">
                              <SearchableConfigSelect
                                ariaLabel="Merge method"
                                optionName="Merge method"
                                value={mergeMethod}
                                onChange={(val) =>
                                  setMergeMethod(val as "squash" | "merge" | "rebase")
                                }
                                variant="compact"
                                triggerClassName="h-8 text-xs"
                                choices={[
                                  { value: "squash", name: "Squash & merge" },
                                  { value: "merge", name: "Merge commit" },
                                  { value: "rebase", name: "Rebase & merge" },
                                ]}
                              />
                            </div>
                            <Button
                              type="button"
                              size="sm"
                              disabled={mergeDisabled}
                              title={
                                isMergeBlockedByDraft
                                  ? "Mark PR ready for review before merging"
                                  : isMergeBlockedByConflicts
                                    ? "Resolve merge conflicts before merging"
                                    : "Merge this pull request"
                              }
                              onClick={() => {
                                setMergeCommitTitle(
                                  `${detail.summary.title} (#${detail.summary.number})`,
                                );
                                setConfirmingMerge(true);
                              }}
                            >
                              <GitMerge className="h-3.5 w-3.5 mr-1" />
                              Merge PR
                            </Button>
                          </div>
                        )}
                      </div>

                      {confirmingMerge && (
                        <div className="rounded-lg border border-primary/35 bg-primary/5 p-3 space-y-2.5">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-medium text-foreground">
                              Confirm{" "}
                              {mergeMethod === "squash"
                                ? "Squash & merge"
                                : mergeMethod === "rebase"
                                  ? "Rebase & merge"
                                  : "Merge commit"}{" "}
                              into{" "}
                              <code className="font-mono">{detail.summary.baseBranch}</code>
                            </span>
                            {checkStats.failing.length > 0 && (
                              <span className="inline-flex items-center gap-1 text-[11px] text-rose-600 dark:text-rose-400 font-medium">
                                <AlertTriangle className="h-3 w-3" />
                                {checkStats.failing.length} failing check
                                {checkStats.failing.length === 1 ? "" : "s"}
                              </span>
                            )}
                          </div>
                          <Input
                            aria-label="Merge commit title"
                            placeholder="Optional merge commit title"
                            value={mergeCommitTitle}
                            onChange={(e) => setMergeCommitTitle(e.target.value)}
                            className="h-8 text-xs"
                          />
                          <div className="flex items-center justify-end gap-2">
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={actionBusy !== null}
                              onClick={() => setConfirmingMerge(false)}
                            >
                              Cancel
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              disabled={actionBusy !== null}
                              onClick={() => void handleConfirmMerge()}
                            >
                              {actionBusy === "merge" ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                              ) : (
                                <GitMerge className="h-3.5 w-3.5 mr-1" />
                              )}
                              Confirm Merge
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  ) : detail.summary.state === "closed" ? (
                    <div className="px-3.5 py-2.5 flex items-center justify-between gap-2 bg-card/70">
                      <span className="text-xs text-muted-foreground">
                        {isAzureDevOps
                          ? "This pull request is abandoned."
                          : "This pull request is closed."}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={actionBusy !== null}
                        onClick={() => void handleToggleState("open")}
                      >
                        {actionBusy === "state" ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5 mr-1" />
                        )}
                        {isAzureDevOps ? "Reactivate PR" : "Reopen PR"}
                      </Button>
                    </div>
                  ) : null}
                </div>
              )}

              {/* PR Description */}
              {detail.body ? (
                <div className="rounded-xl border border-border bg-card/40 p-4 text-foreground">
                  <MarkdownMessage content={detail.body} className="text-xs" />
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-border/70 bg-card/20 px-4 py-3 text-xs text-muted-foreground italic">
                  No description provided.
                </div>
              )}

              {/* Conversation & Review Threads */}
              <div ref={conversationRef} className="space-y-3 scroll-mt-4">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-xs font-semibold text-foreground">
                    Conversation ({detail.comments.length})
                  </div>
                  {threadStats.hasThreadStates && (
                    <div
                      role="group"
                      aria-label="Filter conversation threads"
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 p-0.5"
                    >
                      <button
                        type="button"
                        onClick={() => setThreadFilter("all")}
                        className={cn(
                          "rounded px-2 py-0.5 text-[11px] transition-colors",
                          threadFilter === "all"
                            ? "bg-background text-foreground font-medium shadow-2xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        All ({threads.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setThreadFilter("unresolved")}
                        className={cn(
                          "rounded px-2 py-0.5 text-[11px] transition-colors",
                          threadFilter === "unresolved"
                            ? "bg-background text-foreground font-medium shadow-2xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        Unresolved ({threadStats.unresolved})
                      </button>
                    </div>
                  )}
                </div>

                {threadFilter === "unresolved" && visibleThreads.length === 0 && (
                  <div className="rounded-xl border border-dashed border-border bg-card/20 px-4 py-5 text-center text-xs text-muted-foreground">
                    All review threads are resolved.
                  </div>
                )}

                {visibleThreads.map((thread) => {
                  const isResolvedThread = thread.isResolved === true;
                  const isCollapsedResolved =
                    isResolvedThread && !expandedResolvedThreads[thread.id];
                  const isResolvingThis = resolvingThreadId === thread.id;

                  return (
                    <div
                      key={thread.id}
                      className={cn(
                        "rounded-xl border border-border bg-card/40 overflow-hidden transition-opacity",
                        isResolvedThread && "opacity-75",
                      )}
                    >
                      {(thread.filePath || thread.isResolved !== null || thread.threadId) && (
                        <div className="px-3 py-1.5 bg-muted/40 border-b border-border/60 flex items-center justify-between gap-2 text-[11px] flex-wrap">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {thread.filePath ? (
                              <span className="font-mono text-foreground/90 truncate">
                                {thread.filePath}
                                {thread.line ? `:${thread.line}` : ""}
                              </span>
                            ) : (
                              <span className="font-medium text-muted-foreground">
                                {thread.isResolved !== null ? "Review thread" : "Comment thread"}
                              </span>
                            )}
                            {thread.isOutdated && (
                              <Badge variant="secondary" className="text-[9px] py-0 px-1.5">
                                Outdated
                              </Badge>
                            )}
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {thread.isResolved !== null && (
                              <Badge
                                variant="outline"
                                className={cn(
                                  "text-[10px] py-0",
                                  thread.isResolved
                                    ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                    : "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-400",
                                )}
                              >
                                {thread.isResolved ? "Resolved" : "Open thread"}
                              </Badge>
                            )}
                            {isResolvedThread && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedResolvedThreads((prev) => ({
                                    ...prev,
                                    [thread.id]: !prev[thread.id],
                                  }))
                                }
                                className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                              >
                                {isCollapsedResolved
                                  ? `Show (${thread.comments.length})`
                                  : "Hide"}
                              </button>
                            )}
                            {canResolveThreads &&
                              thread.resolveId &&
                              thread.isResolved !== null && (
                                <button
                                  type="button"
                                  disabled={isResolvingThis}
                                  onClick={() =>
                                    void handleResolveThread(thread, !thread.isResolved)
                                  }
                                  className="inline-flex items-center gap-1 text-[11px] text-foreground hover:text-primary disabled:opacity-50"
                                >
                                  {isResolvingThis ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <Check className="h-3 w-3" />
                                  )}
                                  {thread.isResolved ? "Unresolve" : "Resolve"}
                                </button>
                              )}
                            {thread.threadId && !isCollapsedResolved && (
                              <button
                                type="button"
                                onClick={() => {
                                  setReplyingThreadId((cur) =>
                                    cur === thread.threadId ? null : thread.threadId,
                                  );
                                  setReplyDraft("");
                                }}
                                className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                              >
                                <Reply className="h-3 w-3" />
                                Reply
                              </button>
                            )}
                          </div>
                        </div>
                      )}

                      {!isCollapsedResolved && (
                        <>
                          <div className="divide-y divide-border/50">
                            {thread.comments.map((c) => {
                              const reviewBadge =
                                c.kind === "review_approved"
                                  ? {
                                      label: "Approved",
                                      cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
                                    }
                                  : c.kind === "review_changes_requested"
                                    ? {
                                        label: "Requested changes",
                                        cls: "border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-400",
                                      }
                                    : c.kind === "review_commented"
                                      ? {
                                          label: "Reviewed",
                                          cls: "border-border bg-muted text-muted-foreground",
                                        }
                                      : null;
                              return (
                                <div key={c.id} className="p-3 space-y-1.5 text-xs">
                                  <div className="flex items-center justify-between gap-2 text-muted-foreground">
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <span className="font-medium text-foreground truncate">
                                        {c.author?.displayName || c.author?.login || "Unknown"}
                                      </span>
                                      {reviewBadge && (
                                        <Badge
                                          variant="outline"
                                          className={cn("text-[10px] py-0", reviewBadge.cls)}
                                        >
                                          {reviewBadge.label}
                                        </Badge>
                                      )}
                                    </div>
                                    {c.createdAt && (
                                      <span
                                        className="text-[11px] tabular-nums shrink-0"
                                        title={new Date(c.createdAt).toLocaleString()}
                                      >
                                        {formatRelativeTime(c.createdAt)}
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-foreground/90">
                                    <MarkdownMessage content={c.body} className="text-xs" />
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          {thread.threadId && replyingThreadId === thread.threadId && (
                            <div className="p-3 border-t border-border/60 bg-muted/20 space-y-2">
                              <Textarea
                                autoFocus
                                aria-label="Reply to review thread"
                                placeholder="Reply to this thread… (Ctrl+Enter to post)"
                                value={replyDraft}
                                onChange={(e) => setReplyDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                    e.preventDefault();
                                    void handleReplyToThread(thread.threadId!);
                                  }
                                }}
                                rows={2}
                                className="text-xs"
                              />
                              <div className="flex justify-end gap-2">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  onClick={() => {
                                    setReplyingThreadId(null);
                                    setReplyDraft("");
                                  }}
                                >
                                  Cancel
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={submittingReply || !replyDraft.trim()}
                                  onClick={() => void handleReplyToThread(thread.threadId!)}
                                >
                                  {submittingReply && (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                                  )}
                                  Reply
                                </Button>
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })}

                {/* Main Comment / Review Composer */}
                <div className="rounded-xl border border-border bg-card/40 p-3 space-y-2">
                  <Textarea
                    placeholder="Write a comment or review feedback… (Ctrl+Enter to comment)"
                    value={commentDraft}
                    onChange={(e) => setCommentDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                        e.preventDefault();
                        void handleComment();
                      }
                    }}
                    rows={3}
                    className="text-xs"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-muted-foreground">
                      Markdown supported · Also used as review body when clicking Approve / Request Changes
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      disabled={submittingComment || !commentDraft.trim()}
                      onClick={() => void handleComment()}
                    >
                      {submittingComment ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                      ) : (
                        <Send className="h-3.5 w-3.5 mr-1" />
                      )}
                      Comment
                    </Button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );

  if (fullHeight) {
    return (
      <div className="h-full overflow-y-auto px-3 sm:px-5 py-3 sm:py-5">
        <div className="max-w-4xl mx-auto">{content}</div>
      </div>
    );
  }

  return content;
}
