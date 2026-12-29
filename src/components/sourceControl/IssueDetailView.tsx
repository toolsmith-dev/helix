import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Compass,
  ExternalLink,
  GitPullRequest,
  ListTodo,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  RefreshCw,
  Send,
  User,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type {
  IssueDetail,
  IssueLinkedPullRequest,
  IssueSummary,
  Session,
} from "../../types";
import {
  commentIssue,
  getIssue,
  listSessionsForIssue,
  startSessionFromIssue,
  updateIssueState,
} from "../../api";
import { isLocalBackend } from "../../backend";
import { setSessionDraft } from "../../utils/sessionDrafts";
import {
  buildIssuePlanPrefill,
  type CaptainPlanPrefill,
} from "../../utils/plannerHandoff";
import { formatRelativeTime } from "../ProjectSidebar";
import MarkdownMessage from "../MarkdownMessage";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { cn } from "../../lib/utils";
import { providerDisplayLabel } from "./PullRequestDetailView";
import QueueIssueTaskModal, {
  type QueueIssueTaskTarget,
} from "./QueueIssueTaskModal";
import RateLimitIndicator from "./RateLimitIndicator";
import { notifySessionSourceControlLinksChanged } from "./SessionSourceControlChips";
import {
  IssueLabelPill,
  IssueStateIcon,
  formatIssueDraftPrompt,
  issueStateBadgeClass,
} from "./issueUi";

export interface IssueDetailViewProps {
  projectId: string;
  projectName?: string;
  issueScope?: string;
  issueKey: string;
  onBack?: () => void;
  backLabel?: string;
  onOpenInTab?: (summary: IssueSummary) => void;
  onOpenProject?: (projectId: string) => void;
  onOpenSettings?: () => void;
  onSessionCreated?: (sessionId: string) => void;
  onSendToPlanner?: (prefill: CaptainPlanPrefill) => void | Promise<void>;
  onTaskQueued?: (taskId: string) => void;
  onOpenLinkedPr?: (pr: IssueLinkedPullRequest, summary: IssueSummary) => void;
  onIssueUpdated?: (detail: IssueDetail) => void;
  fullHeight?: boolean;
}

export default function IssueDetailView({
  projectId,
  projectName,
  issueScope,
  issueKey,
  onBack,
  backLabel = "All Issues",
  onOpenInTab,
  onOpenProject,
  onOpenSettings,
  onSessionCreated,
  onSendToPlanner,
  onTaskQueued,
  onOpenLinkedPr,
  onIssueUpdated,
  fullHeight = false,
}: IssueDetailViewProps) {
  const [detail, setDetail] = useState<IssueDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linkedSessions, setLinkedSessions] = useState<Session[]>([]);
  const [rateLimitTick, setRateLimitTick] = useState(0);

  const [commentDraft, setCommentDraft] = useState("");
  const [submittingComment, setSubmittingComment] = useState(false);
  const [updatingState, setUpdatingState] = useState(false);
  const [startingChat, setStartingChat] = useState(false);
  const [queueTaskTarget, setQueueTaskTarget] =
    useState<QueueIssueTaskTarget | null>(null);
  const [actionMessage, setActionMessage] = useState<{
    tone: "info" | "success" | "error";
    text: string;
  } | null>(null);

  const onIssueUpdatedRef = useRef(onIssueUpdated);
  useEffect(() => {
    onIssueUpdatedRef.current = onIssueUpdated;
  }, [onIssueUpdated]);

  const loadLinkedSessions = useCallback(async () => {
    try {
      const rows = await listSessionsForIssue(projectId, issueKey);
      setLinkedSessions(rows ?? []);
    } catch {
      setLinkedSessions([]);
    }
  }, [projectId, issueKey]);

  const loadDetail = useCallback(
    async (notifyParent = false, forceRefresh = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = forceRefresh
          ? await getIssue(projectId, issueKey, true)
          : await getIssue(projectId, issueKey);
        setDetail(res);
        if (notifyParent) {
          onIssueUpdatedRef.current?.(res);
        }
      } catch (err) {
        setError(String(err));
      } finally {
        setLoading(false);
        setRateLimitTick((t) => t + 1);
      }
    },
    [projectId, issueKey],
  );

  useEffect(() => {
    setDetail(null);
    setCommentDraft("");
    setActionMessage(null);
    void loadDetail(false);
    void loadLinkedSessions();
  }, [projectId, issueKey, loadDetail, loadLinkedSessions]);

  const handleOpenExternal = (url: string) => {
    if (!url) return;
    if (isLocalBackend()) {
      void openUrl(url).catch(() => {
        window.open(url, "_blank", "noopener,noreferrer");
      });
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };

  const handleStateChange = async (nextState: string) => {
    setUpdatingState(true);
    setActionMessage(null);
    try {
      await updateIssueState(projectId, issueKey, nextState);
      setActionMessage({
        tone: "success",
        text: `Updated state to "${nextState}".`,
      });
      await loadDetail(true, true);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setUpdatingState(false);
    }
  };

  const handleComment = async () => {
    const trimmed = commentDraft.trim();
    if (!trimmed) return;
    setSubmittingComment(true);
    setActionMessage(null);
    try {
      await commentIssue(projectId, issueKey, trimmed);
      setCommentDraft("");
      setActionMessage({ tone: "success", text: "Comment posted." });
      await loadDetail(true, true);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setSubmittingComment(false);
    }
  };

  const handleStartChat = async () => {
    if (!detail) return;
    setStartingChat(true);
    setActionMessage(null);
    try {
      // create_worktree = false per #35 spec; pre-fill composer draft without auto-sending
      const session = await startSessionFromIssue(projectId, issueKey, false);
      setSessionDraft(
        session.id,
        formatIssueDraftPrompt(detail.summary, detail.body),
      );
      notifySessionSourceControlLinksChanged(session.id);
      void loadLinkedSessions();
      onSessionCreated?.(session.id);
    } catch (err) {
      setActionMessage({ tone: "error", text: String(err) });
    } finally {
      setStartingChat(false);
    }
  };

  const handleQueueTask = () => {
    setActionMessage(null);
    setQueueTaskTarget({
      projectId,
      projectName,
      issueKey,
      displayKey: detail?.summary.displayKey || issueKey,
      title: detail?.summary.title,
    });
  };

  const handleSendToPlanner = () => {
    if (!detail || !onSendToPlanner) return;
    void onSendToPlanner(
      buildIssuePlanPrefill({
        projectId,
        issue: detail,
        repository: issueScope || undefined,
        projectName,
      }),
    );
  };

  const summary = detail?.summary;

  return (
    <div
      data-testid="issue-detail-root"
      className={cn(
        "flex flex-col min-h-0",
        fullHeight ? "h-full bg-background" : "space-y-3",
      )}
    >
      {/* Header Toolbar */}
      <div
        className={cn(
          "flex items-center justify-between gap-2 flex-wrap shrink-0",
          fullHeight
            ? "px-3 sm:px-5 py-2.5 sm:py-3 border-b border-border bg-card/40"
            : "pb-2 border-b border-border/60",
        )}
      >
        <div className="flex items-center gap-2 min-w-0">
          {onBack && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onBack}
              className="h-7 px-2 text-xs"
            >
              <ArrowLeft className="h-3.5 w-3.5 mr-1" />
              {backLabel}
            </Button>
          )}
          {projectName && (
            <button
              type="button"
              onClick={() => onOpenProject?.(projectId)}
              className="text-xs font-medium text-muted-foreground hover:text-foreground truncate transition-colors"
            >
              {projectName}
            </button>
          )}
          {issueScope && (
            <span className="text-[11px] font-mono text-muted-foreground/70 truncate hidden sm:inline">
              {issueScope}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void loadDetail(true, true)}
            disabled={loading}
            aria-label="Refresh issue"
            title="Refresh issue"
            className="h-7 px-2"
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", loading && "animate-spin")}
            />
          </Button>

          {summary && onOpenInTab && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenInTab(summary)}
              className="h-7 px-2 text-xs"
              title="Open in workspace tab"
            >
              <ArrowUpRight className="h-3.5 w-3.5 mr-1" />
              Open in Tab
            </Button>
          )}

          {summary && (
            <>
              {onSendToPlanner && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="issue-detail-send-to-planner-btn"
                  aria-label="Send to Planner"
                  title="Send to Planner"
                  onClick={handleSendToPlanner}
                  className="h-7 px-2.5 text-xs"
                >
                  <Compass className="h-3.5 w-3.5 mr-1 shrink-0" />
                  Send to Planner
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleQueueTask}
                className="h-7 px-2.5 text-xs"
              >
                <ListTodo className="h-3.5 w-3.5 mr-1" />
                Queue Task
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={startingChat}
                onClick={() => void handleStartChat()}
                className="h-7 px-2.5 text-xs"
              >
                {startingChat ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                ) : (
                  <MessageSquarePlus className="h-3.5 w-3.5 mr-1" />
                )}
                Start Chat
              </Button>
              {summary.url && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => handleOpenExternal(summary.url)}
                  aria-label="Open in browser"
                  title="Open in browser"
                  className="h-7 px-2 text-xs"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Main Content */}
      <div
        data-testid="issue-detail-content"
        className={cn(
          "flex-1 min-h-0 overflow-y-auto",
          fullHeight ? "px-3 sm:px-5 py-3 sm:py-4" : "pt-1",
        )}
      >
        {loading && !detail ? (
          <div className="flex items-center gap-2 py-10 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading issue {issueKey}…
          </div>
        ) : error && !detail ? (
          <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive space-y-2">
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
        ) : detail ? (
          <div className="space-y-4 max-w-4xl">
            <RateLimitIndicator
              provider={detail.summary.provider}
              refreshKey={rateLimitTick}
              onOpenSettings={onOpenSettings}
            />

            {/* Title & Metadata Card */}
            <div
              data-testid="issue-detail-header-card"
              className="rounded-lg border border-border bg-card/60 p-3.5 sm:p-4 space-y-2.5 sm:space-y-3"
            >
              {/* Top metadata & state controls bar */}
              <div
                data-testid="issue-detail-meta-bar"
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <div className="flex items-center gap-2 flex-wrap min-w-0">
                  <Badge
                    variant="outline"
                    className={cn(
                      "text-[11px] gap-1 shrink-0",
                      issueStateBadgeClass(detail.summary.stateCategory),
                    )}
                  >
                    <IssueStateIcon
                      category={detail.summary.stateCategory}
                      className="h-3 w-3"
                    />
                    {detail.summary.state}
                  </Badge>
                  {detail.summary.workItemType && (
                    <Badge variant="secondary" className="text-[10px] shrink-0">
                      {detail.summary.workItemType}
                    </Badge>
                  )}
                  <Badge variant="outline" className="text-[10px] shrink-0">
                    {providerDisplayLabel(detail.summary.provider)}
                  </Badge>
                  <span className="font-mono text-xs text-muted-foreground shrink-0">
                    {detail.summary.displayKey}
                  </span>
                </div>

                {detail.capabilities.setState && detail.states.length > 0 && (
                  <div
                    data-testid="issue-detail-state-control"
                    className="w-32 sm:w-40 shrink-0"
                  >
                    <SearchableConfigSelect
                      ariaLabel="Transition issue state"
                      optionName="Issue state"
                      value={detail.summary.state}
                      disabled={updatingState}
                      onChange={(val) => void handleStateChange(val)}
                      variant="compact"
                      triggerClassName="h-8 text-xs"
                      choices={detail.states.map((st) => ({
                        value: st.name,
                        name: st.name,
                      }))}
                    />
                  </div>
                )}
              </div>

              {/* Full-width title & author/timestamp metadata */}
              <div className="space-y-1.5 min-w-0">
                <h2
                  data-testid="issue-detail-title"
                  className="w-full min-w-0 break-words text-base font-semibold text-foreground leading-snug"
                >
                  {detail.summary.title}
                </h2>
                <div
                  data-testid="issue-detail-author-row"
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground min-w-0"
                >
                  {detail.summary.author && (
                    <span className="inline-flex items-center gap-1 max-w-full min-w-0">
                      <User className="h-3 w-3 shrink-0" />
                      <span className="shrink-0">Opened by</span>
                      <span className="text-foreground font-medium truncate">
                        {detail.summary.author.displayName ||
                          detail.summary.author.login}
                      </span>
                    </span>
                  )}
                  {detail.summary.updatedAt && (
                    <span className="whitespace-nowrap">
                      • Updated {formatRelativeTime(detail.summary.updatedAt)}
                    </span>
                  )}
                  {detail.summary.assignees.length > 0 && (
                    <span className="min-w-0 break-words">
                      • Assigned to{" "}
                      <span className="text-foreground">
                        {detail.summary.assignees
                          .map((a) => a.displayName || a.login)
                          .join(", ")}
                      </span>
                    </span>
                  )}
                </div>
              </div>

              {detail.summary.labels.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                  {detail.summary.labels.map((l) => (
                    <IssueLabelPill key={l.name} label={l} />
                  ))}
                </div>
              )}
            </div>

            {actionMessage && (
              <div
                className={cn(
                  "rounded-md border px-3 py-2 text-xs",
                  actionMessage.tone === "error"
                    ? "border-destructive/40 bg-destructive/10 text-destructive"
                    : "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
                )}
              >
                {actionMessage.text}
              </div>
            )}

            {/* Description */}
            <div className="rounded-lg border border-border bg-card/40 p-3.5 sm:p-4 min-w-0">
              {detail.body ? (
                <MarkdownMessage content={detail.body} className="text-xs" />
              ) : (
                <p className="text-xs italic text-muted-foreground">
                  No description provided.
                </p>
              )}
            </div>

            {/* Linked Pull Requests */}
            {detail.linkedPullRequests.length > 0 && (
              <div className="rounded-lg border border-border bg-card/40 p-3 space-y-2">
                <div className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <GitPullRequest className="h-3.5 w-3.5 text-primary" />
                  Linked Pull Requests ({detail.linkedPullRequests.length})
                </div>
                <div className="space-y-1.5">
                  {detail.linkedPullRequests.map((pr) => (
                    <div
                      key={pr.number}
                      className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5"
                    >
                      {onOpenLinkedPr ? (
                        <button
                          type="button"
                          onClick={() => onOpenLinkedPr(pr, detail.summary)}
                          className="flex items-center gap-2 min-w-0 text-left text-xs text-primary hover:underline cursor-pointer"
                        >
                          <GitPullRequest className="h-3.5 w-3.5 shrink-0" />
                          <span className="font-mono shrink-0">
                            PR #{pr.number}
                          </span>
                          {pr.title && (
                            <span className="truncate text-foreground">
                              {pr.title}
                            </span>
                          )}
                          {pr.state && (
                            <Badge
                              variant="outline"
                              className="text-[10px] shrink-0"
                            >
                              {pr.state}
                            </Badge>
                          )}
                        </button>
                      ) : (
                        <a
                          href={pr.url}
                          target="_blank"
                          rel="noreferrer"
                          className="flex items-center gap-2 min-w-0 text-xs text-primary hover:underline"
                        >
                          <GitPullRequest className="h-3.5 w-3.5 shrink-0" />
                          <span className="font-mono shrink-0">
                            PR #{pr.number}
                          </span>
                          {pr.title && (
                            <span className="truncate text-foreground">
                              {pr.title}
                            </span>
                          )}
                        </a>
                      )}
                      {pr.url && (
                        <button
                          type="button"
                          aria-label={`Open PR #${pr.number} in browser`}
                          title="Open in browser"
                          onClick={() => handleOpenExternal(pr.url)}
                          className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted shrink-0"
                        >
                          <ExternalLink className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Linked Helix Sessions */}
            {linkedSessions.length > 0 && (
              <div className="rounded-lg border border-border bg-card/40 p-3 space-y-2">
                <div className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <MessageSquare className="h-3.5 w-3.5 text-primary" />
                  Linked Sessions ({linkedSessions.length})
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {linkedSessions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => onSessionCreated?.(s.id)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground hover:border-primary/50 hover:bg-accent/50 transition-colors cursor-pointer"
                    >
                      <MessageSquare className="h-3 w-3 text-primary" />
                      <span className="truncate max-w-[220px]">{s.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Comments Timeline */}
            <div className="space-y-2.5">
              <div className="text-xs font-semibold text-foreground">
                Comments ({detail.comments.length})
              </div>
              {detail.comments.map((c) => (
                <div
                  key={c.id}
                  className="rounded-lg border border-border bg-card/40 p-3 space-y-1.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span className="font-medium text-foreground">
                      {c.author?.displayName || c.author?.login || "Unknown"}
                    </span>
                    {c.createdAt && (
                      <span>{formatRelativeTime(c.createdAt)}</span>
                    )}
                  </div>
                  <div className="text-foreground/90">
                    <MarkdownMessage content={c.body} className="text-xs" />
                  </div>
                </div>
              ))}

              {detail.capabilities.comment && (
                <div className="space-y-2 pt-1">
                  <Textarea
                    placeholder="Write a comment…"
                    value={commentDraft}
                    onChange={(e) => setCommentDraft(e.target.value)}
                    rows={3}
                    className="text-xs"
                  />
                  <div className="flex justify-end">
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
              )}
            </div>
          </div>
        ) : null}
      </div>
      <QueueIssueTaskModal
        target={queueTaskTarget}
        onClose={() => setQueueTaskTarget(null)}
        onQueued={(task) => {
          setActionMessage({
            tone: "success",
            text: `Queued task "${task.title}"`,
          });
          onTaskQueued?.(task.id);
        }}
      />
    </div>
  );
}
