import {
  Fragment,
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  TouchEvent as ReactTouchEvent,
  WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { useAnchoredPopoverPosition } from "../utils/useAnchoredPopoverPosition";
import { useHistoryOverlay } from "../hooks/useBrowserNavigationHistory";
import {
  backendListen as listen,
  getActiveBackendId,
  isTauriEnv,
} from "../backend";
import { AppControlActionError, type SessionControlHandle } from "../appControl";
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowDownLeft,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  ArrowUp,
  ArrowUpRight,
  Bot,
  BookmarkPlus,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleDot,
  ClipboardList,
  Clock,
  Cloud,
  Compass,
  Copy,
  CornerUpLeft,
  Database,
  Download,
  ExternalLink,
  FileCode2,
  FileDiff,
  FileText,
  FolderGit2,
  FolderKanban,
  FolderOpen,
  Gauge,
  GitBranch,
  GitFork,
  GitPullRequest,
  Globe,
  GripVertical,
  Hash,
  Laptop,
  LayoutGrid,
  Loader2,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Monitor,
  MoreHorizontal,
  PanelRight,
  PanelRightClose,
  Pencil,
  Plug,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  Route,
  ScrollText,
  Send,
  Server,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Upload,
  Users,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import type {
  AcpConsoleEntry,
  AcpListedSession,
  AcpLogEntry,
  AcpSubagentState,
  AgentConnection,
  AvailableCommand,
  BrowserState,
  ChatMacro,
  CompactionItem,
  ConfigOptionChoice,
  ContextTransferDefault,
  ContextTransferMode,
  DevinSessionInfo,
  FileChangeEntry,
  McpServer,
  Message,
  ScreenStatus,
  NativeBrowserAgentOpenPayload,
  PermissionRequestEvent,
  PermissionScope,
  PlanEntry,
  PromptAttachment,
  RemoteDelegationSnapshot,
  ResolveWorkflowGateResult,
  Session,
  SessionConfigOption,
  SessionGitDiffScope,
  SessionGitDiffView,
  StartWorkflowRunInput,
  SwarmMemberSnapshot,
  TeamPreset,
  TeamPresetInput,
  TeamRoleConfig,
  TeamworkArtifactFile,
  TeamworkNote,
  TeamworkRun,
  TeamworkRunSnapshot,
  TeamworkRunStats,
  TeamworkTask,
  ToolCallState,
  WorkflowApprovalGateActionPayload,
  WorkflowBindingPreview,
  WorkflowSummary,
} from "../types";
import TeamworkComposerControl, {
  TeamworkActiveChip,
  buildDefaultTeamRoles,
  type TeamworkDraftConfig,
} from "./teamwork/TeamworkComposerControl";
import CaptainDispatchTargetControl, {
  CaptainDispatchTargetChip,
  CaptainProjectTargetChip,
  type CaptainDispatchResolvedContext,
} from "./captain/CaptainDispatchTargetControl";
import {
  buildDispatchTargetOverride,
  createDefaultDispatchTargetDraft,
  formatDispatchTargetSummary,
  isDispatchOverrideActive,
  isDispatchOverrideTeamworkCompatible,
  isDispatchTargetTeamworkCompatible,
  isDraftDestinationValid,
  type CaptainDispatchTargetDraft,
} from "../utils/captainDispatchTarget";
import type {
  VoiceInputHandle,
  VoiceInputState,
} from "./VoiceInputButton";
import AttachmentThumbnail from "./AttachmentThumbnail";
import {
  formatFileSize,
  isImageAttachment,
  processFilesToAttachments,
  resolveAttachmentSrc,
} from "../utils/attachments";
import SessionComposer, { WorkflowActiveChip } from "./SessionComposer";
import WorkflowLaunchBar, {
  type WorkflowLaunchBarHandle,
} from "./workflows/WorkflowLaunchBar";
import {
  buildInitialWorkflowInputs,
  collectWorkflowLaunchInputs,
  deriveWorkflowRunTitle,
  findPrimaryWorkflowInput,
  formatWorkflowInputLabel,
  resolveComposerWorkflowListScope,
  resolveWorkflowLaunchProject,
  resolveWorkflowProjectName,
  validateWorkflowInputs,
} from "../utils/workflowComposer";
import { hasBrowserMicrophoneSupport } from "../utils/voiceRecorder";
import ProviderQuotaBadge from "./ProviderQuotaBadge";
import { getCaptainHeaderDisplay } from "../utils/captainTitle";
import { getCaptainWorkingPhrase } from "../utils/captainStatusPhrase";
import {
  CaptainMemorySavedChip,
  type CaptainMemorySavedGroup,
} from "./captain/CaptainMemorySavedChip";
import ContextHealthChip from "./captain/ContextHealthChip";
import TeamworkDagGraph, {
  computeDagStages,
} from "./teamwork/TeamworkDagGraph";
import TeamworkDrawer from "./teamwork/TeamworkDrawer";
import { buildTimelineMessagesWithTeamworkPrompt } from "./teamwork/TeamworkGoalPrompt";
import TeamworkMissionCard, {
  computeTeamworkCardInsertIndex,
} from "./teamwork/TeamworkMissionCard";
import {
  resolveInlineGateTask,
  workflowGateIdentity,
} from "../utils/workflowGateIdentity";
import TeamworkRunDurationBadge from "./teamwork/TeamworkRunDurationBadge";
import TeamPresetModal from "./teamwork/TeamPresetModal";
import { getRoleVisualMeta } from "./teamwork/roleVisualMeta";
import { formatWorktreeMergeError } from "./teamwork/useWorktreeMergeState";
import AgentConnectionPanel from "./AgentConnectionPanel";
import { ShortcutTooltip } from "./ShortcutKbd";
import { matchesShortcut, normalizeShortcut } from "../settings";
import {
  formatShortcutForDisplay,
  hasOpenModalDialog,
  isComposingEvent,
  isShortcutRecorderActive,
  isTerminalFocused,
} from "../utils/keyboard";
import BrowserPanel, {
  closeNativeBrowserForSession,
  consumePendingBrowserAutoOpen,
  consumePendingBrowserTransferOpen,
  markPendingBrowserAutoOpen,
  markPendingBrowserTransferOpen,
  normalizeBrowserState,
  notifyNativeBrowserLayoutChanged,
} from "./BrowserPanel";
import PanelErrorBoundary from "./PanelErrorBoundary";
import DelegateModal, { type DelegateTaskOptions } from "./DelegateModal";
import RemoteWorkersBadge from "./RemoteWorkersBadge";
import SessionWorkerPill, {
  formatRemoteSyncModeLabel,
  getWorkerKindLabel,
  getWorkerKindStyle,
  type WorkerReachability,
} from "./SessionWorkerPill";
import {
  DiffReviewPanel,
  getDiffOmissionReason,
  parseChangesPayload,
} from "./DiffReviewPanel";
import SessionSourceControlChips, {
  notifySessionSourceControlLinksChanged,
} from "./sourceControl/SessionSourceControlChips";
import DevinSessionControls from "./DevinSessionControls";
import { AGENT_SKILLS_CHANGED_EVENT } from "./AgentSkillsPanel";
import { CHAT_MACROS_CHANGED_EVENT } from "./ChatMacrosSettingsPanel";
import {
  checkoutProjectGitBranch,
  createPullRequest,
  createSession,
  dismissNotification,
  fetchRemoteAttachmentBlob,
  forgetMemory,
  getAttachmentRemoteUrl,
  getCaptainInternalMessage,
  listActedCaptainCards,
  listCaptainInternalMessages,
  listDismissedInboxActionItems,
  listNotifications,
  listRemoteDelegations,
  getIssue,
  getProjectGitBranches,
  getProjectSourceControl,
  getPullRequest,
  getVoiceStatus,
  linkSessionSourceControlItem,
  listAgentSkills,
  listChatMacros,
  listIssues,
  listPullRequests,
  listSessionSourceControlLinks,
  pushSessionGitBranch,
  voicePrewarm,
} from "../api";
import type {
  ActedCaptainCardRecord,
  AgentSkill,
  CaptainChildEventPayload,
  CaptainInternalMessageItem,
  CaptainInternalTraceEvent,
  CaptainLiveState,
  CaptainMemorySavedEvent,
  CaptainMessageEvent,
  CaptainStatusEvent,
  CaptainWakeup,
  CaptainWakeupsUpdatedEvent,
  CaptainWorkstreamSummary,
  Notification,
  Project,
  ProjectGitBranches,
  ProjectSourceControl,
  WorktreeCheckpoint,
  WorktreeConfigStatus,
  WorktreeHookEvent,
  CheckpointRestoreResult,
} from "../types";
import WorktreeTrustModal from "./WorktreeTrustModal";
import WorktreeSetupBanner, {
  type WorktreeSetupState,
} from "./WorktreeSetupBanner";
import CheckpointRestoreModal from "./CheckpointRestoreModal";
import NewChatContextBar from "./NewChatContextBar";
import PermissionRequestCard from "./PermissionRequestCard";
import CaptainMessageCard, {
  parseCaptainMessageMetadata,
} from "./captain/CaptainMessageCard";

import {
  applyActedCaptainCardRecord,
  loadActedCaptainCards,
  markActedCaptainCard,
  mergeActedCaptainCards,
  subscribeActedCaptainCards,
  type ActedCaptainCardsMap,
} from "../utils/actedCaptainCards";
import {
  usePendingActions,
  type CaptainThreadCardInput,
  type PendingActionItem,
} from "../hooks/usePendingActions";
import CaptainFocusTriageDeck from "./captain/CaptainFocusTriageDeck";
import {
  dismissActionItemAndSync,
  runPermissionResolution,
} from "./ActionNeededCard";

function toReplyToCardKind(
  kind?: string | null,
): ReplyToCardKind {
  if (kind === "milestone") return "milestone";
  if (kind === "question") return "question";
  if (kind === "alert" || kind === "loop_guard") return "alert";
  return "update";
}
import CaptainStatusBar from "./captain/CaptainStatusBar";
import CaptainWakeupsPill from "./captain/CaptainWakeupsPill";
import SessionWakeupBar from "./SessionWakeupBar";
import CaptainWorkstreamsDrawer, {
  hasActiveWakeup,
  isActiveNonMergedWorkstream,
  isLiveWorkstream,
  isWatchingWorkstream,
  resolveWorkstreamState,
} from "./captain/CaptainWorkstreamsDrawer";
import CaptainPlanDrawer from "./captain/CaptainPlanDrawer";
import type { CaptainPlanPrefill } from "../utils/plannerHandoff";
import CaptainInternalLogPanel from "./captain/CaptainInternalLogPanel";
import PendingMessagesBar from "./PendingMessagesBar";
import WorkingStatusBar from "./WorkingStatusBar";
import MarkdownMessage from "./MarkdownMessage";
import { OverlayScrollArea } from "./OverlayScrollArea";
import PlanChecklistCard from "./PlanChecklistCard";
import CompactionDivider, {
  parsePersistedCompaction,
} from "./CompactionDivider";
import HandoffDivider, { parsePersistedHandoff } from "./HandoffDivider";
import ContextTransferModal from "./ContextTransferModal";
import WorkspaceFilesView, {
  type ModifiedFileBadge,
} from "./WorkspaceFilesView";

const LazyTerminalPanel = lazy(() => import("./TerminalPanel"));
const LazyScreenPanel = lazy(() => import("./ScreenPanel"));
import { extractFileToolMeta } from "./teamwork/TeamworkWorkerStream";
import {
  getWorkerLiveSnapshot,
  subscribeWorkerStreamStore,
} from "./teamwork/workerStreamStore";
import {
  AnsweredQuestionCard,
  extractAnsweredQuestionMatchForUserMessage,
  extractInlineAskQuestionsForToolMessage,
  extractPendingQuestions,
  extractQuestionsForAssistantMessage,
  findLaterAnswerMessageForQuestions,
  findPendingQuestionToolIndex,
  InlineQuestionCard,
  normalizePersistedAskQuestionToolCall,
  type ParsedQuestion,
  QuestionChoiceCard,
  stripRenderedQuestionsFromContent,
} from "./QuestionChoiceCard";
import { extractSubagentRuns, SubagentPanel } from "./SubagentPanel";
import {
  CAPTAIN_COMPLETED_SUBAGENT_TTL_MS,
  CAPTAIN_SUBAGENT_PRUNE_INTERVAL_MS,
  extractPersistedSubagentTimestamps,
  isTerminalCaptainSubagentStatus,
  pruneExpiredCaptainSubagents,
} from "../utils/captainSubagentCleanup";
import { isTeamworkStatusWorking } from "./ProjectSidebar";
import {
  ToolCallGroup,
  type ToolCallGroupItem,
} from "./ToolCallGroup";
import { cn } from "../lib/utils";
import { useAnimatedPresence } from "../utils/useAnimatedPresence";
import {
  getSessionSidePanelState,
  setSessionSidePanelState,
  type SidePanelTabId,
} from "../utils/sessionSidePanelState";
import {
  getSessionTeamworkCanvasTab,
  setSessionTeamworkCanvasTab,
  type TeamworkCanvasTab,
} from "../utils/sessionTeamworkViewState";
import {
  getCachedSessionMessages,
  setCachedSessionMessages,
} from "../utils/sessionMessagesCache";
import {
  computeMessageDurationMs,
  formatElapsedDuration,
  formatResponseDuration,
} from "../lib/duration";
import {
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  type AppSettings,
} from "../settings";
import { buildCaptainExecutionPreferenceBlock } from "../utils/captainExecutionPreference";
import { detectPendingTurnPreflight } from "../utils/contextTransfer";
import {
  applyCompactionToStats,
  applyUsagePayload,
  computeDerivedStats,
  createEmptySessionStats,
  formatCompactTokens,
  formatStatDuration,
  type SessionStats,
} from "../utils/sessionStats";
import {
  encodeBrowserCommentsForMessage,
  formatBrowserCommentsForAgent,
  parseBrowserCommentsFromMessage,
  type BrowserElementComment,
} from "../utils/browserComments";
import {
  encodeDiffCommentsForMessage,
  formatDiffCommentsForAgent,
  formatDiffLineRange,
  formatFailingChecksPrompt,
  formatPrReviewThreadsPrompt,
  parseDiffCommentsFromMessage,
  type DiffLineComment,
} from "../utils/diffComments";
import { loadHideWhitespace } from "../utils/diffView";
import {
  dequeueNextPendingMessage,
  dequeuePendingMessageById,
  enqueuePendingMessage,
  getPendingQueueState,
  removePendingMessage,
  replacePendingQueueState,
  setPendingPriorityMessage,
  setPendingQueuePaused,
  usePendingMessages,
  type PendingMessageInput,
  type PendingMessagesUpdatedEvent,
  type PendingQueueState,
} from "../utils/pendingMessages";
import { appendConsoleEntry } from "../utils/consoleEntries";
import {
  appendAcpLogEntry,
  capLiveToolCall,
  capLiveSubagentState,
  MAX_SESSION_CONSOLE_ENTRIES,
  normalizeAcpLogEntries,
  normalizeConsoleEntries,
  normalizeLiveSubagents,
} from "../utils/payloadCaps";
import {
  distanceFromBottom,
  hasScrollOverflow,
  isElementNearBottom,
} from "../utils/scrollFollow";
import { AcpConsolePanel, AcpLogPanel } from "./SessionLogPanels";
import { extractDroppedFiles, hasDraggedFiles } from "../utils/fileDrop";
import {
  getSessionDraft,
  getSessionDraftAttachments,
  setSessionDraft,
  setSessionDraftAttachments,
  subscribeSessionDraftUpdate,
} from "../utils/sessionDrafts";
import {
  addPromptHistoryEntry,
  getRecalledCursorPosition,
  isCursorOnFirstLine,
  isCursorOnLastLine,
  loadPromptHistory,
} from "../utils/promptHistory";
import {
  getSessionScrollState,
  setSessionScrollState,
} from "../utils/sessionScrollState";
import { setPerfContext } from "../utils/perfMonitor";
import {
  useStabilizedActivityPhase,
  type LiveActivityDisplayPhase,
} from "../utils/stabilizeLiveStatus";
import {
  buildLinkableSourceControlItems,
  buildSlashCommands,
  filterResumeTargets,
  findActiveSlashToken,
  matchConfigChoice,
  parseSlashArgAutocomplete,
  parseSlashLinkAutocomplete,
  parseSlashProjectAutocomplete,
  parseSlashResumeAutocomplete,
  parseSlashWorkflowAutocomplete,
  parseSlashWorkstreamAutocomplete,
  resolveAgentSlashCommandInvocation,
  resolveConfigOptionForCommand,
  stripActiveSlashToken,
  type LinkableSourceControlItem,
  type ResumeTarget,
  type SlashCommandItem,
} from "../utils/slashCommands";
import {
  composeMessageWithMacros,
  filterChatMacros,
  findActiveMacroToken,
  stripActiveMacroToken,
} from "../utils/chatMacros";
import {
  filterAgentSkills,
  findActiveSkillToken,
  resolveSkillInvocation,
  stripActiveSkillToken,
} from "../utils/chatSkills";
import {
  encodeChatBadgesForMessage,
  formatQuoteBadgePreview,
  parseChatBadgesFromMessage,
  parseLegacySkillSlashMessage,
  resolveMacroBadgesForDisplay,
  type ChatMessageBadges,
  type ReplyToCardKind,
  type SentReplyToCardBadge,
} from "../utils/chatMessageBadges";
import {
  filterWorkstreamsForPicker,
  findActiveWorkstreamToken,
  prependWorkstreamPromptContext,
  resolveWorkstreamPickerState,
  stripActiveWorkstreamToken,
  toSentWorkstreamBadge,
  toWorkstreamRef,
  type CaptainWorkstreamRef,
  type WorkstreamPickerState,
} from "../utils/captainWorkstreamRefs";
import { stripMarkdownToPlainText } from "../utils/stripMarkdown";
import { isMarkdownUserMessage } from "../utils/messageMetadata";
import {
  createOptimisticUserMessage,
  formatOptimisticSendError,
  mergeMessagesWithOptimistic,
  pruneConfirmedOptimisticMessages,
  type OptimisticRetryPayload,
  type OptimisticUserMessage,
} from "../utils/optimisticMessages";
import SentQuoteBadge from "./SentQuoteBadge";
import CollapsibleUserMessage from "./CollapsibleUserMessage";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import {
  addTeamworkNote,
  approveTeamworkRun,
  browserGetState,
  browserOpen,
  screenGetStatus,
  cancelPrompt,
  cancelTeamworkRun,
  checkSessionAgentAuth,
  commitSessionChanges,
  connectAcpSession,
  createMessage,
  generateCommitMessage,
  createSessionWorktree,
  createWorktreeCheckpoint,
  getWorktreeConfig,
  listWorktreeCheckpoints,
  runWorktreeSetupHooks,
  setWorktreeRepoTrust,
  createTeamPreset,
  deleteTeamPreset,
  deleteTeamworkTask,
  enqueuePendingMessage as apiEnqueuePendingMessage,
  forkSession,
  generateSessionHandoffSummary,
  getPendingMessages,
  getProject,
  getPullRequestCheckFeedback,
  getPullRequestReviewThreads,
  getSession,
  getSessionGitBranch,
  getSessionGitDiffView,
  getSessionGitFileDiff,
  getSessionWorktreeGitDiffView,
  getSessionWorktreeGitFileDiff,
  getSessionLiveState,
  getCaptainLiveState,
  resumeCaptainMonitoring,
  clearSessionLogs,
  getSessionStats,
  getTeamworkRunSnapshot,
  handoffSessionWorker,
  revertDiffFile,
  revertDiffHunk,
  listMessagesForSession,
  listAgentConnections,
  listAgentAcpSessions,
  clearCompletedCaptainWorkstreams,
  dismissCaptainWorkstream,
  listCaptainWakeups,
  cancelCaptainWakeup,
  listCaptainPlans,
  listCaptainWorkstreams,
  restoreCaptainWorkstream,
  setCaptainWorkstreamStatus,
  forceStartQueuedWorkstream,
  cancelQueuedWorkstream,
  importAcpSession,
  listMcpServers,
  listProjectNodeMappings,
  readSwarmMembers,
  listSessionAvailableCommands,
  listSessionWorkspaceFiles,
  readSessionWorkspaceFile,
  listTeamPresets,
  listTeamworkRunsForSession,
  listWorkflows,
  listWorkerNodes,
  mergeTeamworkTaskWorktree,
  previewWorkflowRun,
  probeWorkerAgentConfigOptions,
  probeWorkerNode,
  refineTeamworkPlan,
  removePendingMessage as apiRemovePendingMessage,
  respondPermission,
  resolveWorkflowGate,
  resumeTeamworkRun,
  retainMemory,
  retryTeamworkTask,
  sendPendingMessageNow as apiSendPendingMessageNow,
  sendPrompt,
  type PromptExecutionPreference,
  sessionSupportsImages,
  setPendingQueuePaused as apiSetPendingQueuePaused,
  setSessionConfigOption,
  skipTeamworkTask,
  switchSessionContext,
  updateTeamworkRunConfig,
  startTeamworkRun,
  startWorkflowRun,
  updateSessionAgent,
  updateSessionMcpServers,
  updateSessionTitle,
  updateTeamPreset,
  updateTeamworkTask,
  upsertTeamworkTask,
} from "../api";

function resolveActiveBackendId(): string {
  return typeof getActiveBackendId === "function"
    ? getActiveBackendId()
    : "local";
}

function formatMessagesLoadError(err: unknown): string | null {
  if (err instanceof Error) {
    const trimmed = err.message.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof err === "string") {
    const trimmed = err.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (err !== undefined && err !== null) {
    const trimmed = String(err).trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

function mergePersistedMessagesWithStreamingTail(
  prev: Message[],
  nextPersisted: Message[],
  expectedSessionId: string,
): Message[] {
  const tail = prev[prev.length - 1];
  if (
    !tail ||
    !tail.id.startsWith("streaming-") ||
    tail.session_id !== expectedSessionId
  ) {
    return nextPersisted;
  }
  const lastPersisted = nextPersisted[nextPersisted.length - 1];
  if (
    lastPersisted &&
    lastPersisted.role === "assistant" &&
    lastPersisted.content === tail.content
  ) {
    return nextPersisted;
  }
  return [...nextPersisted, tail];
}

function computePersistedMessagesSignature(
  backendId: string,
  sessionId: string,
  messages: Message[],
): string {
  let count = 0;
  let totalContentLen = 0;
  let totalMetaLen = 0;
  let firstId = "";
  let lastId = "";
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.id.startsWith("streaming-") || m.id.startsWith("optimistic-")) continue;
    if (count === 0) firstId = m.id;
    lastId = m.id;
    count += 1;
    totalContentLen += m.content.length;
    if (m.metadata_json) totalMetaLen += m.metadata_json.length;
    if (m.attachments) totalMetaLen += m.attachments.length;
  }
  return `${backendId}::${sessionId}::${count}:${firstId}:${lastId}:${totalContentLen}:${totalMetaLen}`;
}

function isPendingQueueStateResponse(
  value: unknown,
): value is PendingQueueState {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    Array.isArray((value as PendingQueueState).items)
  );
}

function parseMcpIdList(raw?: string | null): string[] | null {
  if (raw === undefined || raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    // ignore invalid JSON
  }
  return [];
}

function findModeConfigOption(
  options: SessionConfigOption[],
): SessionConfigOption | null {
  return (
    options.find((opt) => {
      if (!opt.options || opt.options.length < 2) return false;
      const cat = (opt.category ?? "").toLowerCase();
      const id = opt.id.toLowerCase();
      const name = opt.name.toLowerCase();
      return (
        cat === "mode" ||
        id === "mode" ||
        id === "permission_mode" ||
        id === "approval_policy" ||
        id === "permissions" ||
        name.includes("mode") ||
        name.includes("permission") ||
        name.includes("approval")
      );
    }) ?? null
  );
}

function findReasoningConfigOption(
  options: SessionConfigOption[],
): SessionConfigOption | null {
  return (
    options.find((opt) => {
      if (!opt.options || opt.options.length < 2) return false;
      const cat = (opt.category ?? "").toLowerCase();
      const id = opt.id.toLowerCase();
      const name = opt.name.toLowerCase();
      return (
        cat === "thought_level" ||
        cat === "reasoning" ||
        id === "thought_level" ||
        id === "thinking" ||
        id === "reasoning" ||
        id === "reasoning_effort" ||
        id === "effort" ||
        name.includes("thinking") ||
        name.includes("reasoning") ||
        name.includes("effort")
      );
    }) ?? null
  );
}

function parsePendingContextMode(
  raw?: string | null,
): ContextTransferMode | null {
  if (
    raw === "compacted" ||
    raw === "recent" ||
    raw === "full" ||
    raw === "fresh"
  ) {
    return raw;
  }
  return null;
}

function formatPendingContextNotice(mode: ContextTransferMode): string {
  switch (mode) {
    case "compacted":
      return "Compacted handoff summary queued for next message";
    case "recent":
      return "Recent context transfer queued for next message";
    case "full":
      return "Full context transfer queued for next message";
    case "fresh":
      return "Fresh start queued — next message will start with no prior context";
  }
}

function resolveConfigLabel(
  options: SessionConfigOption[],
  key: "mode" | "model",
): string | null {
  const opt = options.find((o) => o.category === key || o.id === key);
  if (!opt || !opt.currentValue) return null;
  const choice = opt.options.find((c) => c.value === opt.currentValue);
  return choice?.name || opt.currentValue;
}

type PendingContextTransferRequest =
  | {
      kind: "agent";
      targetAgentId: string;
      fromLabel: string;
      toLabel: string;
    }
  | {
      kind: "model";
      configId: string;
      targetValue: string;
      fromLabel: string;
      toLabel: string;
    };

interface ContextTransferNotice {
  summaryDegraded: boolean;
  summaryDegradedReason: string | null;
  pendingRequestDetected: boolean;
  pendingRequestReplayed: boolean;
  pendingRequestReplayReason: string | null;
}

interface SessionViewProps {
  session: Session;
  projects?: Project[];
  onChangeSessionProject?: (
    projectId: string | null,
    opts: { applyDefaultAgent: boolean },
  ) => Promise<Session | void>;
  onRequestCreateProject?: () => void;
  projectName?: string;
  onOpenProject?: () => void;
  onSessionUpdated?: (session: Session) => void;
  onSessionForked?: (result: import("../types").ForkSessionResult) => void;
  scrollToMessageId?: string | null;
  scrollToNotificationId?: string | null;
  scrollToMessageToken?: number;
  onScrollToMessageHandled?: (token: number) => void;
  inboxActionNeededItems?: import("../types").ActionNeededItem[] | null;
  totalPendingAttentionCount?: number;
  onOpenNeedsAttentionDrawer?: () => void;
  onInboxSummaryNeedsRefresh?: () => void;
  onBack?: () => void;
  onClose?: () => void;
  initialIsLoading?: boolean;
  onActivityChange?: (status: {
    isLoading: boolean;
    hasPendingPermission: boolean;
    isPromptLoading?: boolean;
    isTeamworkRunning?: boolean;
    mode?: string | null;
    model?: string | null;
  }) => void;
  compact?: boolean;
  isPlanningDrawer?: boolean;
  inDrawer?: boolean;
  readOnly?: boolean;
  initialAutoSendPrompt?: {
    token: string;
    text: string;
    attachments?: PromptAttachment[];
  } | null;
  onConsumeInitialAutoSendPrompt?: () => void;
  planPrefill?: CaptainPlanPrefill | null;
  onConsumePlanPrefill?: () => void;
  onMessagesChange?: (messages: Message[]) => void;
  hideParentBackButton?: boolean;
  isFocused?: boolean;
  isVisible?: boolean;
  focusRequestToken?: number;
  onExpandTile?: () => void;
  onDetachWindow?: () => void | Promise<unknown>;
  isDetachingWindow?: boolean;
  onDockToMainWindow?: () => void | Promise<unknown>;
  onTileHeaderPointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void;
  settings?: AppSettings;
  onUpdateSettings?: (patch: Partial<AppSettings>) => void;
  onDelegateToAgent?: (
    opts: DelegateTaskOptions,
  ) => Promise<import("../types").DelegateRemoteTaskResult | void>;
  onBtwQuestion?: (opts: {
    question: string;
    agentConnectionId: string | null;
    context?: string;
    quote?: string;
  }) => Promise<void> | void;
  onNewSession?: () => void | Promise<void>;
  resumableSessions?: Session[];
  onResumeSession?: (session: Session) => void;
  initialQuote?: string | null;
  initialParentContext?: { title: string; context: string } | null;
  initialTeamwork?: boolean;
  initialSavedMemories?: CaptainMemorySavedEvent[];
  onConsumeInitialDraft?: () => void;
  onOpenAgents?: () => void;
  onOpenUsageReport?: () => void;
  onOpenSettingsTab?: (tab: "macros" | "skills") => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenPullRequest?: (link: import("../types").SessionSourceControlLink) => void;
  onOpenIssue?: (link: import("../types").SessionSourceControlLink) => void;
  onTeamworkStarted?: () => void;
  onDraftActivity?: () => void;
  workflowsRefreshKey?: number;
  pendingWorkflowToSelect?: {
    workflow: WorkflowSummary;
    nonce: number;
  } | null;
  onConsumePendingWorkflowSelection?: (nonce: number) => void;
  onBrowseWorkflowLibrary?: (projectId: string | null) => void;
  onCreateNewWorkflow?: (projectId: string | null) => void;
  onEditWorkflow?: (workflow: WorkflowSummary) => void | Promise<void>;
  onSaveAsWorkflow?: (snapshot: {
    run: TeamworkRun;
    tasks: TeamworkTask[];
    notes: TeamworkNote[];
    projectId: string | null;
  }) => void;
  onRegisterControlHandle?: (
    sessionId: string,
    handle: SessionControlHandle,
  ) => () => void;
  /** Notifies the shell when the Teamwork Board drawer opens so narrow layouts can reclaim space. */
  onTeamworkDrawerOpened?: () => void;
}

interface PromptUpdatePayload {
  session_id: string;
  type:
    | "delta"
    | "thoughtDelta"
    | "availableCommands"
    | "configOptions"
    | "toolCall"
    | "subagentUpdate"
    | "fileChanges"
    | "plan"
    | "usage"
    | "compactionUpdate"
    | "stop"
    | "done"
    | "error"
    | "modelFallback"
    | "modelFallbackSkipped";
  delta?: string;
  commands?: AvailableCommand[];
  configOptions?: SessionConfigOption[];
  entries?: PlanEntry[];
  subagent?: AcpSubagentState;
  changes?: FileChangeEntry[];
  compaction?: CompactionItem;
  usage?: Record<string, unknown>;
  steps?: number;
  llmMs?: number;
  toolMs?: number;
  ttftMs?: number;
  toolCallId?: string;
  title?: string;
  name?: string;
  status?: string;
  kind?: string;
  command?: string;
  output?: string;
  stop_reason?: string;
  message?: string;
  originalModel?: string | null;
  activeModel?: string;
  reason?: string;
  detail?: string;
  failureCategory?: string;
}

async function downloadAttachment(att: PromptAttachment): Promise<void> {
  if (!att.data && att.id && getAttachmentRemoteUrl(att.id, "full")) {
    try {
      const blob = await fetchRemoteAttachmentBlob(att.id, "full");
      if (!blob) return;
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = att.name ?? "attachment";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch {
      // ignore download error
    }
    return;
  }
  const href = await resolveAttachmentSrc(att, "full");
  if (!href) return;
  const link = document.createElement("a");
  link.href = href;
  link.download = att.name ?? "attachment";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

function parseMessageAttachments(raw?: string): PromptAttachment[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is PromptAttachment =>
          Boolean(item) &&
          (item.kind === "image" || item.kind === "file") &&
          (typeof item.data === "string" || typeof item.id === "string") &&
          typeof item.mimeType === "string" &&
          (item.size === undefined || typeof item.size === "number"),
      );
    }
  } catch {
    // ignore invalid JSON
  }
  return [];
}

function parsePersistedToolCall(raw: string): ToolCallState | null {
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.toolCallId === "string"
    ) {
      const obj = parsed as Record<string, unknown>;
      return capLiveToolCall({
        ...(parsed as ToolCallState),
        title:
          typeof obj.title === "string" && obj.title.length > 0
            ? obj.title
            : typeof obj.name === "string" && obj.name.length > 0
              ? obj.name
              : "Tool call",
        status:
          typeof obj.status === "string" && obj.status.length > 0
            ? obj.status
            : "completed",
        ...(obj.pruned === true ? { pruned: true } : {}),
      });
    }
  } catch {
    // ignore invalid JSON
  }
  return null;
}

const TurnElapsedDuration = memo(function TurnElapsedDuration({
  startedAt,
}: {
  startedAt: number | null;
}) {
  const [elapsedMs, setElapsedMs] = useState(() =>
    startedAt !== null ? Math.max(0, Date.now() - startedAt) : 0,
  );

  useEffect(() => {
    if (startedAt === null) {
      setElapsedMs(0);
      return;
    }
    setElapsedMs(Math.max(0, Date.now() - startedAt));
    const id = window.setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    }, 1000);
    return () => {
      window.clearInterval(id);
    };
  }, [startedAt]);

  return (
    <span className="shrink-0 whitespace-nowrap font-mono tabular-nums text-[11px] text-muted-foreground/80">
      {formatElapsedDuration(elapsedMs)}
    </span>
  );
});

const CaptainWorkingIndicator = memo(function CaptainWorkingIndicator({
  startedAt,
  liveState,
  displayedActivityPhase,
  seed,
}: {
  startedAt: number | null;
  liveState: CaptainLiveState | null;
  displayedActivityPhase: "working" | "thinking" | "tool" | "responding";
  seed: number;
}) {
  const [elapsedMs, setElapsedMs] = useState(() =>
    startedAt !== null ? Math.max(0, Date.now() - startedAt) : 0,
  );

  useEffect(() => {
    if (startedAt === null) {
      setElapsedMs(0);
      return;
    }
    setElapsedMs(Math.max(0, Date.now() - startedAt));
    const id = window.setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    }, 1000);
    return () => {
      window.clearInterval(id);
    };
  }, [startedAt]);

  const captainStatusLabel = getCaptainWorkingPhrase({
    liveState,
    displayedActivityPhase,
    elapsedMs,
    seed,
  });

  return (
    <div
      role="status"
      aria-label="Captain is working"
      data-testid="captain-working-indicator"
      className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border border-border bg-muted/40 text-xs text-muted-foreground"
    >
      <span className="flex items-center gap-1">
        <span className="h-1.5 w-1.5 rounded-full bg-primary animate-bounce" />
        <span
          className="h-1.5 w-1.5 rounded-full bg-primary animate-bounce"
          style={{ animationDelay: "150ms" }}
        />
        <span
          className="h-1.5 w-1.5 rounded-full bg-primary animate-bounce"
          style={{ animationDelay: "300ms" }}
        />
      </span>
      <Compass className="h-3.5 w-3.5 text-primary/80 shrink-0" />
      <span
        key={captainStatusLabel}
        className="transition-opacity duration-300"
      >
        {captainStatusLabel}
      </span>
      <span className="font-mono tabular-nums text-[11px] text-muted-foreground/80">
        {formatElapsedDuration(elapsedMs)}
      </span>
    </div>
  );
});

export default function SessionView({
  session,
  projects,
  onChangeSessionProject,
  onRequestCreateProject,
  projectName,
  onOpenProject,
  onSessionUpdated,
  onSessionForked,
  scrollToMessageId,
  scrollToNotificationId,
  scrollToMessageToken = 0,
  onScrollToMessageHandled,
  inboxActionNeededItems = null,
  totalPendingAttentionCount,
  onOpenNeedsAttentionDrawer,
  onInboxSummaryNeedsRefresh,
  onBack,
  onClose,
  initialIsLoading = false,
  onActivityChange,
  compact = false,
  isPlanningDrawer = false,
  inDrawer = false,
  readOnly = false,
  initialAutoSendPrompt = null,
  onConsumeInitialAutoSendPrompt,
  planPrefill = null,
  onConsumePlanPrefill,
  onMessagesChange,
  hideParentBackButton = false,
  isFocused = true,
  isVisible = true,
  focusRequestToken = 0,
  onExpandTile,
  onDetachWindow,
  isDetachingWindow = false,
  onDockToMainWindow,
  onTileHeaderPointerDown,
  settings,
  onUpdateSettings,
  onDelegateToAgent,
  onBtwQuestion,
  onNewSession,
  resumableSessions = [],
  onResumeSession,
  initialQuote,
  initialParentContext,
  initialTeamwork,
  initialSavedMemories,
  onConsumeInitialDraft,
  onOpenAgents,
  onOpenUsageReport,
  onOpenSettingsTab,
  onOpenSession,
  onOpenPullRequest,
  onOpenIssue,
  onTeamworkStarted,
  onDraftActivity,
  workflowsRefreshKey = 0,
  pendingWorkflowToSelect = null,
  onConsumePendingWorkflowSelection,
  onBrowseWorkflowLibrary,
  onCreateNewWorkflow,
  onEditWorkflow,
  onSaveAsWorkflow,
  onRegisterControlHandle,
  onTeamworkDrawerOpened,
}: SessionViewProps) {
  const { t } = useTranslation([
    "chat",
    "captain",
    "teamwork",
    "workflows",
    "modals",
  ]);
  const activeSettings = settings ?? DEFAULT_SETTINGS;
  const autoOpenBrowserRef = useRef(activeSettings.autoOpenBrowserPanel);
  autoOpenBrowserRef.current = activeSettings.autoOpenBrowserPanel;
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  const [messages, setMessages] = useState<Message[]>(() => {
    const cached = getCachedSessionMessages(
      resolveActiveBackendId(),
      session.id,
    );
    return cached ? cached.messages : [];
  });
  const messagesRef = useRef<Message[]>(messages);
  const [messagesLoadState, setMessagesLoadState] = useState<{
    sessionId: string;
    backendId: string;
    status: "loading" | "ready" | "error";
    error: string | null;
    fromCache: boolean;
  }>(() => {
    const backendId = resolveActiveBackendId();
    const cached = getCachedSessionMessages(backendId, session.id);
    return cached
      ? {
          sessionId: session.id,
          backendId,
          status: "ready",
          error: null,
          fromCache: true,
        }
      : {
          sessionId: session.id,
          backendId,
          status: "loading",
          error: null,
          fromCache: false,
        };
  });
  const isMountedRef = useRef(true);
  const loadMessagesRequestSeqRef = useRef(0);
  const applyHydratedLiveStateRef = useRef<
    ((live: Awaited<ReturnType<typeof getSessionLiveState>> | undefined) => void) | null
  >(null);
  const initializedMessagesKeyRef = useRef<string>(
    `${resolveActiveBackendId()}::${session.id}`,
  );
  const lastCachedPersistedSigRef = useRef<string | null>(
    messagesLoadState.status === "ready"
      ? computePersistedMessagesSignature(
          messagesLoadState.backendId,
          messagesLoadState.sessionId,
          messages,
        )
      : null,
  );
  const [optimisticMessagesBySession, setOptimisticMessagesBySession] =
    useState<Record<string, OptimisticUserMessage[]>>({});
  const optimisticMessagesBySessionRef = useRef<
    Record<string, OptimisticUserMessage[]>
  >(optimisticMessagesBySession);
  optimisticMessagesBySessionRef.current = optimisticMessagesBySession;
  const [copiedOptimisticId, setCopiedOptimisticId] = useState<string | null>(
    null,
  );
  const inFlightOptimisticPendingIdsRef = useRef<Record<string, Set<string>>>(
    {},
  );
  const [
    inFlightOptimisticPendingIdsBySession,
    setInFlightOptimisticPendingIdsBySession,
  ] = useState<Record<string, string[]>>({});
  const syncingPendingIds = useMemo(
    () => new Set(inFlightOptimisticPendingIdsBySession[session.id] ?? []),
    [inFlightOptimisticPendingIdsBySession, session.id],
  );

  const trackInFlightOptimisticPendingId = useCallback(
    (targetSessionId: string, optimisticId: string) => {
      let set = inFlightOptimisticPendingIdsRef.current[targetSessionId];
      if (!set) {
        set = new Set();
        inFlightOptimisticPendingIdsRef.current[targetSessionId] = set;
      }
      set.add(optimisticId);
      setInFlightOptimisticPendingIdsBySession((prev) => {
        const list = prev[targetSessionId] ?? [];
        if (list.includes(optimisticId)) return prev;
        return { ...prev, [targetSessionId]: [...list, optimisticId] };
      });
    },
    [],
  );

  const untrackInFlightOptimisticPendingId = useCallback(
    (targetSessionId: string, optimisticId: string) => {
      const set = inFlightOptimisticPendingIdsRef.current[targetSessionId];
      if (set) {
        set.delete(optimisticId);
        if (set.size === 0) {
          delete inFlightOptimisticPendingIdsRef.current[targetSessionId];
        }
      }
      setInFlightOptimisticPendingIdsBySession((prev) => {
        const list = prev[targetSessionId];
        if (!list || !list.includes(optimisticId)) return prev;
        const nextList = list.filter((id) => id !== optimisticId);
        if (nextList.length === 0) {
          const copy = { ...prev };
          delete copy[targetSessionId];
          return copy;
        }
        return { ...prev, [targetSessionId]: nextList };
      });
    },
    [],
  );

  const applyBackendPendingQueueState = useCallback(
    (targetSessionId: string, backendState: PendingQueueState) => {
      const inFlightSet =
        inFlightOptimisticPendingIdsRef.current[targetSessionId];
      if (!inFlightSet || inFlightSet.size === 0) {
        replacePendingQueueState(targetSessionId, backendState);
        return;
      }
      const currentLocal = getPendingQueueState(targetSessionId).items;
      const stillInFlight = currentLocal.filter(
        (item) =>
          inFlightSet.has(item.id) &&
          !backendState.items.some((srv) => srv.id === item.id),
      );
      if (stillInFlight.length === 0) {
        replacePendingQueueState(targetSessionId, backendState);
        return;
      }
      replacePendingQueueState(targetSessionId, {
        ...backendState,
        items: [...backendState.items, ...stillInFlight],
      });
    },
    [],
  );

  const enqueuePendingWithOptimisticFeedback = useCallback(
    async (queueSessionId: string, queueInput: PendingMessageInput) => {
      const optimisticQueued = enqueuePendingMessage(
        queueSessionId,
        queueInput,
        { optimistic: true },
      );
      trackInFlightOptimisticPendingId(queueSessionId, optimisticQueued.id);
      let rpcResolvedState: PendingQueueState | null = null;
      try {
        const nextState = await apiEnqueuePendingMessage?.(
          queueSessionId,
          queueInput,
        );
        if (isPendingQueueStateResponse(nextState)) {
          rpcResolvedState = nextState;
        }
      } catch {
        // Already enqueued locally above; fall back cleanly without duplicating
      } finally {
        untrackInFlightOptimisticPendingId(queueSessionId, optimisticQueued.id);
        if (rpcResolvedState) {
          backendPendingQueueActiveRef.current = true;
          applyBackendPendingQueueState(queueSessionId, rpcResolvedState);
        }
      }
    },
    [
      applyBackendPendingQueueState,
      trackInFlightOptimisticPendingId,
      untrackInFlightOptimisticPendingId,
    ],
  );
  const sessionOptimisticMessages = useMemo(
    () => optimisticMessagesBySession[session.id] ?? [],
    [optimisticMessagesBySession, session.id],
  );

  const upsertOptimisticMessage = useCallback(
    (targetSessionId: string, entry: OptimisticUserMessage) => {
      setOptimisticMessagesBySession((prev) => {
        const list = prev[targetSessionId] ?? [];
        const idx = list.findIndex((item) => item.clientId === entry.clientId);
        const nextList =
          idx >= 0
            ? list.map((item, i) => (i === idx ? entry : item))
            : [...list, entry];
        return { ...prev, [targetSessionId]: nextList };
      });
    },
    [],
  );

  const updateOptimisticMessage = useCallback(
    (
      targetSessionId: string,
      clientId: string,
      updater: (entry: OptimisticUserMessage) => OptimisticUserMessage,
    ) => {
      setOptimisticMessagesBySession((prev) => {
        const list = prev[targetSessionId];
        if (!list || list.length === 0) return prev;
        let changed = false;
        const nextList = list.map((item) => {
          if (item.clientId !== clientId) return item;
          changed = true;
          return updater(item);
        });
        return changed ? { ...prev, [targetSessionId]: nextList } : prev;
      });
    },
    [],
  );

  const removeOptimisticMessage = useCallback(
    (targetSessionId: string, clientId: string) => {
      setOptimisticMessagesBySession((prev) => {
        const list = prev[targetSessionId];
        if (!list || list.length === 0) return prev;
        const nextList = list.filter((item) => item.clientId !== clientId);
        if (nextList.length === list.length) return prev;
        if (nextList.length === 0) {
          const copy = { ...prev };
          delete copy[targetSessionId];
          return copy;
        }
        return { ...prev, [targetSessionId]: nextList };
      });
    },
    [],
  );
  const [input, setInputState] = useState(() => getSessionDraft(session.id));
  const sessionIdRef = useRef(session.id);
  sessionIdRef.current = session.id;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (
      messagesLoadState.sessionId !== session.id ||
      messagesLoadState.status !== "ready"
    ) {
      return;
    }
    const activeBackendId = resolveActiveBackendId();
    if (messagesLoadState.backendId !== activeBackendId) {
      return;
    }
    const nextSig = computePersistedMessagesSignature(
      activeBackendId,
      session.id,
      messages,
    );
    if (lastCachedPersistedSigRef.current === nextSig) {
      return;
    }
    lastCachedPersistedSigRef.current = nextSig;
    setCachedSessionMessages(activeBackendId, session.id, messages);
  }, [
    messages,
    messagesLoadState.sessionId,
    messagesLoadState.backendId,
    messagesLoadState.status,
    session.id,
  ]);
  const detachingWindowRef = useRef(false);
  const [isDetachingLocal, setIsDetachingLocal] = useState(false);
  const dockingWindowRef = useRef(false);
  const [isDockingLocal, setIsDockingLocal] = useState(false);

  const isDetachButtonDisabled = isDetachingWindow || isDetachingLocal;

  const triggerDetachWindow = () => {
    if (!onDetachWindow || isDetachingWindow || detachingWindowRef.current) {
      return;
    }
    detachingWindowRef.current = true;
    setIsDetachingLocal(true);
    if (showSidePanel && sidePanelTab === "browser") {
      markPendingBrowserTransferOpen(session.id);
    }
    try {
      const result = onDetachWindow();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result)
          .catch(() => {})
          .finally(() => {
            detachingWindowRef.current = false;
            setIsDetachingLocal(false);
          });
      } else {
        detachingWindowRef.current = false;
        setIsDetachingLocal(false);
      }
    } catch {
      detachingWindowRef.current = false;
      setIsDetachingLocal(false);
    }
  };

  const triggerDockToMainWindow = () => {
    if (!onDockToMainWindow || dockingWindowRef.current) {
      return;
    }
    dockingWindowRef.current = true;
    setIsDockingLocal(true);
    if (showSidePanel && sidePanelTab === "browser") {
      markPendingBrowserTransferOpen(session.id);
    }
    try {
      const result = onDockToMainWindow();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result)
          .catch(() => {})
          .finally(() => {
            dockingWindowRef.current = false;
            setIsDockingLocal(false);
          });
      } else {
        dockingWindowRef.current = false;
        setIsDockingLocal(false);
      }
    } catch {
      dockingWindowRef.current = false;
      setIsDockingLocal(false);
    }
  };
  const setInput = useCallback(
    (next: string | ((prev: string) => string)) => {
      setInputState((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        setSessionDraft(sessionIdRef.current, resolved);
        return resolved;
      });
    },
    [],
  );
  const [title, setTitle] = useState(session.title);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState(session.title);
  const isCaptainSession = session.session_kind === "captain";
  const isPlanningSession = session.session_kind === "planning";
  const isSimpleMode = activeSettings.uiMode === "simple";
  const [showSimpleAdvancedControls, setShowSimpleAdvancedControls] =
    useState(false);
  const showFullControls = !isSimpleMode || showSimpleAdvancedControls;
  useEffect(() => {
    setShowSimpleAdvancedControls(false);
  }, [session.id, isSimpleMode]);
  const [captainLiveState, setCaptainLiveState] =
    useState<CaptainLiveState | null>(null);
  const captainLiveStateRef = useRef<CaptainLiveState | null>(null);
  captainLiveStateRef.current = captainLiveState;
  const isCaptainReviewingWakeup =
    isCaptainSession && captainLiveState?.activeTurnKind === "wakeup";
  const [captainWorkstreams, setCaptainWorkstreams] = useState<
    CaptainWorkstreamSummary[]
  >([]);
  const captainWorkstreamsRequestSeqRef = useRef(0);
  const captainWorkstreamsRefreshTimerRef = useRef<number | null>(null);
  const pendingCaptainWorkstreamMutationCountRef = useRef(0);
  const pendingWorkstreamCancelIdsRef = useRef<Set<string>>(new Set());
  const captainPlansRequestSeqRef = useRef(0);
  const captainWakeupsRequestSeqRef = useRef(0);
  const captainInternalLogRequestSeqRef = useRef(0);
  const captainNotificationsRequestSeqRef = useRef(0);
  const [captainPlans, setCaptainPlans] = useState<Session[]>([]);
  const [captainPlansLoading, setCaptainPlansLoading] = useState(false);
  const [showCaptainPlanDrawer, setShowCaptainPlanDrawer] = useState(false);
  const effectiveIsFocused = isFocused && !showCaptainPlanDrawer;
  useEffect(() => {
    setShowCaptainPlanDrawer(false);
    setCaptainPlans([]);
  }, [session.id]);
  useEffect(() => {
    if (!isCaptainSession || isPlanningDrawer || !planPrefill) return;
    setShowCaptainPlanDrawer(true);
  }, [isCaptainSession, isPlanningDrawer, planPrefill, session.id]);
  useEffect(() => {
    onMessagesChange?.(messages);
  }, [messages, onMessagesChange]);
  const [captainWakeups, setCaptainWakeups] = useState<CaptainWakeup[]>([]);
  const captainWakeupsRef = useRef<CaptainWakeup[]>([]);
  useEffect(() => {
    captainWakeupsRef.current = captainWakeups;
  }, [captainWakeups]);
  const [captainWorkstreamsLoading, setCaptainWorkstreamsLoading] =
    useState(false);
  const [captainWorkstreamsLoaded, setCaptainWorkstreamsLoaded] =
    useState(false);
  const [showCaptainWorkstreams, setShowCaptainWorkstreams] = useState(
    () =>
      session.session_kind === "captain" &&
      Boolean(settings?.captainAutoOpenWorkstreams),
  );
  const [captainInternalMessages, setCaptainInternalMessages] = useState<
    CaptainInternalMessageItem[]
  >([]);
  const [captainInternalLogLoading, setCaptainInternalLogLoading] =
    useState(false);
  const [captainInternalLogLoadingMore, setCaptainInternalLogLoadingMore] =
    useState(false);
  const [captainInternalLogHasMore, setCaptainInternalLogHasMore] =
    useState(false);
  const [captainInternalLogTotalCount, setCaptainInternalLogTotalCount] =
    useState<number | null>(null);
  const captainInternalLogCursorRef = useRef<{
    beforeCreatedAt: string | null;
    beforeId: string | null;
  }>({ beforeCreatedAt: null, beforeId: null });
  const captainLogOpenRef = useRef(false);
  const captainLiveTracesRef = useRef<CaptainInternalTraceEvent[]>([]);
  const [captainLiveTraces, setCaptainLiveTraces] = useState<
    CaptainInternalTraceEvent[]
  >([]);
  const activeCaptainWorkstreams = useMemo(
    () =>
      captainWorkstreams.filter(
        (w) => !w.dismissedAt || hasActiveWakeup(w) || isLiveWorkstream(w),
      ),
    [captainWorkstreams],
  );
  const activeWorkstreamCountByProjectId = useMemo(() => {
    const counts = new Map<string, number>();
    for (const w of activeCaptainWorkstreams) {
      if (!w.projectId || !isActiveNonMergedWorkstream(w)) continue;
      counts.set(w.projectId, (counts.get(w.projectId) ?? 0) + 1);
    }
    return counts;
  }, [activeCaptainWorkstreams]);
  const inFlightCaptainWorkstreamCount = useMemo(
    () =>
      activeCaptainWorkstreams.filter((w) => isActiveNonMergedWorkstream(w))
        .length,
    [activeCaptainWorkstreams],
  );
  const runningCaptainWorkstreamCount = useMemo(
    () =>
      activeCaptainWorkstreams.filter(
        (w) => resolveWorkstreamState(w) === "running",
      ).length,
    [activeCaptainWorkstreams],
  );
  const watchingCaptainWorkstreamCount = useMemo(
    () =>
      activeCaptainWorkstreams.filter((w) => isWatchingWorkstream(w)).length,
    [activeCaptainWorkstreams],
  );
  const attentionCaptainWorkstreamCount = useMemo(
    () =>
      activeCaptainWorkstreams.filter(
        (w) => resolveWorkstreamState(w) === "needs_you",
      ).length,
    [activeCaptainWorkstreams],
  );
  const queuedCaptainWorkstreamCount = useMemo(
    () => activeCaptainWorkstreams.filter((w) => w.isQueued).length,
    [activeCaptainWorkstreams],
  );
  useEffect(() => {
    return subscribeSessionDraftUpdate((targetSessionId, nextText) => {
      if (targetSessionId === session.id) {
        setInput(nextText);
        composerInputRef.current?.focus();
      }
    });
  }, [session.id]);

  const refreshCaptainWorkstreams = useCallback(async () => {
    if (!isCaptainSession) return;
    if (pendingCaptainWorkstreamMutationCountRef.current > 0) return;
    if (captainWorkstreamsRefreshTimerRef.current !== null) {
      window.clearTimeout(captainWorkstreamsRefreshTimerRef.current);
      captainWorkstreamsRefreshTimerRef.current = null;
    }
    const targetSessionId = session.id;
    const requestSeq = ++captainWorkstreamsRequestSeqRef.current;
    setCaptainWorkstreamsLoading(true);
    try {
      const list = await listCaptainWorkstreams(targetSessionId);
      if (
        !mountedRef.current ||
        sessionIdRef.current !== targetSessionId ||
        requestSeq !== captainWorkstreamsRequestSeqRef.current ||
        pendingCaptainWorkstreamMutationCountRef.current > 0
      ) {
        return;
      }
      setCaptainWorkstreams(Array.isArray(list) ? list : []);
      setCaptainWorkstreamsLoaded(true);
    } catch {
      // ignore transient errors
    } finally {
      if (
        mountedRef.current &&
        sessionIdRef.current === targetSessionId &&
        requestSeq === captainWorkstreamsRequestSeqRef.current &&
        pendingCaptainWorkstreamMutationCountRef.current === 0
      ) {
        setCaptainWorkstreamsLoading(false);
      }
    }
  }, [isCaptainSession, session.id]);

  const scheduleCaptainWorkstreamsRefresh = useCallback(() => {
    if (!isCaptainSession) return;
    if (pendingCaptainWorkstreamMutationCountRef.current > 0) return;
    if (captainWorkstreamsRefreshTimerRef.current !== null) return;
    captainWorkstreamsRefreshTimerRef.current = window.setTimeout(() => {
      captainWorkstreamsRefreshTimerRef.current = null;
      if (pendingCaptainWorkstreamMutationCountRef.current === 0) {
        void refreshCaptainWorkstreams();
      }
    }, 60);
  }, [isCaptainSession, refreshCaptainWorkstreams]);

  const invalidateCaptainWorkstreamsRefresh = useCallback(() => {
    if (captainWorkstreamsRefreshTimerRef.current !== null) {
      window.clearTimeout(captainWorkstreamsRefreshTimerRef.current);
      captainWorkstreamsRefreshTimerRef.current = null;
    }
    captainWorkstreamsRequestSeqRef.current += 1;
    setCaptainWorkstreamsLoading(false);
  }, []);

  const beginCaptainWorkstreamMutation = useCallback(() => {
    pendingCaptainWorkstreamMutationCountRef.current += 1;
    invalidateCaptainWorkstreamsRefresh();
  }, [invalidateCaptainWorkstreamsRefresh]);

  const finishCaptainWorkstreamMutation = useCallback(() => {
    if (pendingCaptainWorkstreamMutationCountRef.current > 0) {
      pendingCaptainWorkstreamMutationCountRef.current -= 1;
    }
    if (pendingCaptainWorkstreamMutationCountRef.current === 0) {
      void refreshCaptainWorkstreams();
    }
  }, [refreshCaptainWorkstreams]);

  const refreshCaptainPlans = useCallback(async () => {
    if (!isCaptainSession || isPlanningDrawer) return;
    const targetSessionId = session.id;
    const requestSeq = ++captainPlansRequestSeqRef.current;
    setCaptainPlansLoading(true);
    try {
      const list = await listCaptainPlans(targetSessionId);
      if (
        !mountedRef.current ||
        sessionIdRef.current !== targetSessionId ||
        requestSeq !== captainPlansRequestSeqRef.current
      ) {
        return;
      }
      setCaptainPlans(Array.isArray(list) ? list : []);
    } catch {
      // ignore transient errors
    } finally {
      if (
        mountedRef.current &&
        sessionIdRef.current === targetSessionId &&
        requestSeq === captainPlansRequestSeqRef.current
      ) {
        setCaptainPlansLoading(false);
      }
    }
  }, [isCaptainSession, isPlanningDrawer, session.id]);
  const refreshCaptainWakeups = useCallback(async () => {
    const targetSessionId = session.id;
    const requestSeq = ++captainWakeupsRequestSeqRef.current;
    try {
      const list = await listCaptainWakeups(targetSessionId);
      if (
        !mountedRef.current ||
        sessionIdRef.current !== targetSessionId ||
        requestSeq !== captainWakeupsRequestSeqRef.current
      ) {
        return;
      }
      setCaptainWakeups(Array.isArray(list) ? list : []);
    } catch {
      // ignore transient errors
    }
  }, [session.id]);
  const handleCancelCaptainWakeup = useCallback(
    async (wakeupId: string) => {
      captainWakeupsRequestSeqRef.current += 1;
      try {
        await cancelCaptainWakeup(session.id, wakeupId);
      } catch (error) {
        void refreshCaptainWakeups();
        throw error;
      }
      const remaining = captainWakeupsRef.current.filter(
        (w) => w.id !== wakeupId,
      );
      captainWakeupsRef.current = remaining;
      setCaptainWakeups((prev) => prev.filter((w) => w.id !== wakeupId));
      if (remaining.length === 0) {
        // The pill unmounts with the last wakeup; hand focus back to the
        // Captain header so keyboard users are not dropped onto document.body.
        window.requestAnimationFrame(() => {
          document
            .querySelector<HTMLButtonElement>(
              '[data-testid="captain-workstreams-toggle"]',
            )
            ?.focus();
        });
      }
      void refreshCaptainWakeups();
    },
    [session.id, refreshCaptainWakeups],
  );
  const refreshCaptainInternalLog = useCallback(async () => {
    if (!isCaptainSession) return;
    const targetSessionId = session.id;
    const requestSeq = ++captainInternalLogRequestSeqRef.current;
    setCaptainInternalLogLoading(true);
    try {
      const page = await listCaptainInternalMessages(targetSessionId, {
        limit: 100,
      });
      if (
        !mountedRef.current ||
        sessionIdRef.current !== targetSessionId ||
        requestSeq !== captainInternalLogRequestSeqRef.current
      ) {
        return;
      }
      const items = Array.isArray(page?.items) ? page.items : [];
      setCaptainInternalMessages(items);
      setCaptainInternalLogHasMore(Boolean(page?.hasMore));
      setCaptainInternalLogTotalCount(
        typeof page?.totalCount === "number" ? page.totalCount : items.length,
      );
      captainInternalLogCursorRef.current = {
        beforeCreatedAt: page?.nextBeforeCreatedAt ?? null,
        beforeId: page?.nextBeforeId ?? null,
      };
    } catch {
      // ignore transient errors
    } finally {
      if (
        mountedRef.current &&
        sessionIdRef.current === targetSessionId &&
        requestSeq === captainInternalLogRequestSeqRef.current
      ) {
        setCaptainInternalLogLoading(false);
      }
    }
  }, [isCaptainSession, session.id]);

  const loadMoreCaptainInternalLog = useCallback(async () => {
    if (!isCaptainSession || captainInternalLogLoadingMore) return;
    const cursor = captainInternalLogCursorRef.current;
    if (!cursor.beforeCreatedAt) return;
    const targetSessionId = session.id;
    const requestSeq = captainInternalLogRequestSeqRef.current;
    setCaptainInternalLogLoadingMore(true);
    try {
      const page = await listCaptainInternalMessages(targetSessionId, {
        limit: 100,
        beforeCreatedAt: cursor.beforeCreatedAt,
        beforeId: cursor.beforeId,
      });
      if (
        !mountedRef.current ||
        sessionIdRef.current !== targetSessionId ||
        requestSeq !== captainInternalLogRequestSeqRef.current
      ) {
        return;
      }
      const olderItems = Array.isArray(page?.items) ? page.items : [];
      setCaptainInternalMessages((prev) => {
        if (olderItems.length === 0) return prev;
        const existingIds = new Set(prev.map((m) => m.id));
        const uniqueOlder = olderItems.filter((m) => !existingIds.has(m.id));
        return uniqueOlder.length > 0 ? [...uniqueOlder, ...prev] : prev;
      });
      setCaptainInternalLogHasMore(Boolean(page?.hasMore));
      if (typeof page?.totalCount === "number") {
        setCaptainInternalLogTotalCount(page.totalCount);
      }
      captainInternalLogCursorRef.current = {
        beforeCreatedAt: page?.nextBeforeCreatedAt ?? null,
        beforeId: page?.nextBeforeId ?? null,
      };
    } catch {
      // ignore transient errors
    } finally {
      if (mountedRef.current && sessionIdRef.current === targetSessionId) {
        setCaptainInternalLogLoadingMore(false);
      }
    }
  }, [isCaptainSession, session.id, captainInternalLogLoadingMore]);

  const loadFullCaptainInternalMessage = useCallback(
    async (messageId: string): Promise<string | null> => {
      if (!isCaptainSession) return null;
      const full = await getCaptainInternalMessage(session.id, messageId);
      return full?.content ?? null;
    },
    [isCaptainSession, session.id],
  );
  const handleCancelCaptainWorkstream = useCallback(
    async (childSessionId: string) => {
      if (pendingWorkstreamCancelIdsRef.current.has(childSessionId)) return;
      pendingWorkstreamCancelIdsRef.current.add(childSessionId);
      try {
        const target = captainWorkstreams.find(
          (w) => w.sessionId === childSessionId,
        );
        if (target?.isQueued) {
          await cancelQueuedWorkstream(childSessionId);
        } else {
          await cancelPrompt(childSessionId);
        }
      } catch {
        // ignore cancel errors
      } finally {
        pendingWorkstreamCancelIdsRef.current.delete(childSessionId);
        void refreshCaptainWorkstreams();
      }
    },
    [captainWorkstreams, refreshCaptainWorkstreams],
  );
  const handleForceStartCaptainWorkstream = useCallback(
    async (childSessionId: string) => {
      try {
        await forceStartQueuedWorkstream(childSessionId);
      } catch {
        // ignore force-start errors
      } finally {
        void refreshCaptainWorkstreams();
      }
    },
    [refreshCaptainWorkstreams],
  );
  const handleDismissCaptainWorkstream = useCallback(
    async (childSessionId: string) => {
      beginCaptainWorkstreamMutation();
      const nowIso = new Date().toISOString();
      setCaptainWorkstreams((prev) =>
        prev.map((w) =>
          w.sessionId === childSessionId ? { ...w, dismissedAt: nowIso } : w,
        ),
      );
      try {
        await dismissCaptainWorkstream(childSessionId);
      } catch {
        // refresh will reconcile
      } finally {
        finishCaptainWorkstreamMutation();
      }
    },
    [beginCaptainWorkstreamMutation, finishCaptainWorkstreamMutation],
  );
  const handleRestoreCaptainWorkstream = useCallback(
    async (childSessionId: string) => {
      beginCaptainWorkstreamMutation();
      setCaptainWorkstreams((prev) =>
        prev.map((w) =>
          w.sessionId === childSessionId ? { ...w, dismissedAt: null } : w,
        ),
      );
      try {
        await restoreCaptainWorkstream(childSessionId);
      } catch {
        // refresh will reconcile
      } finally {
        finishCaptainWorkstreamMutation();
      }
    },
    [beginCaptainWorkstreamMutation, finishCaptainWorkstreamMutation],
  );
  const handleMarkCaptainWorkstreamMerged = useCallback(
    async (childSessionId: string) => {
      beginCaptainWorkstreamMutation();
      setCaptainWorkstreams((prev) =>
        prev.map((w) =>
          w.sessionId === childSessionId
            ? { ...w, workstreamStatus: "merged", state: "merged" }
            : w,
        ),
      );
      try {
        await setCaptainWorkstreamStatus(childSessionId, "merged");
      } catch {
        // refresh will reconcile
      } finally {
        finishCaptainWorkstreamMutation();
      }
    },
    [beginCaptainWorkstreamMutation, finishCaptainWorkstreamMutation],
  );
  const handleReopenCaptainWorkstream = useCallback(
    async (childSessionId: string) => {
      beginCaptainWorkstreamMutation();
      setCaptainWorkstreams((prev) =>
        prev.map((w) =>
          w.sessionId === childSessionId
            ? { ...w, workstreamStatus: null, state: "ready" }
            : w,
        ),
      );
      try {
        await setCaptainWorkstreamStatus(childSessionId, null);
      } catch {
        // refresh will reconcile
      } finally {
        finishCaptainWorkstreamMutation();
      }
    },
    [beginCaptainWorkstreamMutation, finishCaptainWorkstreamMutation],
  );
  const handleClearCompletedCaptainWorkstreams = useCallback(async () => {
    beginCaptainWorkstreamMutation();
    const nowIso = new Date().toISOString();
    setCaptainWorkstreams((prev) =>
      prev.map((w) => {
        if (w.dismissedAt) return w;
        const st = resolveWorkstreamState(w);
        return st === "ready" || st === "merged"
          ? { ...w, dismissedAt: nowIso }
          : w;
      }),
    );
    try {
      await clearCompletedCaptainWorkstreams(session.id);
    } catch {
      // refresh will reconcile
    } finally {
      finishCaptainWorkstreamMutation();
    }
  }, [
    beginCaptainWorkstreamMutation,
    finishCaptainWorkstreamMutation,
    session.id,
  ]);

  const [captainMemoryGroups, setCaptainMemoryGroups] = useState<
    CaptainMemorySavedGroup[]
  >([]);
  const [undoneCaptainMemoryIds, setUndoneCaptainMemoryIds] = useState<
    Set<string>
  >(() => new Set());
  const [undoingCaptainMemoryIds, setUndoingCaptainMemoryIds] = useState<
    Set<string>
  >(() => new Set());
  const [failedCaptainMemoryUndoIds, setFailedCaptainMemoryUndoIds] =
    useState<Set<string>>(() => new Set());

  const appendCaptainMemorySaved = useCallback(
    (incoming: CaptainMemorySavedEvent) => {
      setCaptainMemoryGroups((prev) => {
        if (
          prev.some((g) =>
            g.items.some((item) => item.memoryId === incoming.memoryId),
          )
        ) {
          return prev;
        }
        const last = prev[prev.length - 1];
        const canGroupWithLast =
          last &&
          last.items.length > 0 &&
          last.items[last.items.length - 1].source === incoming.source;
        if (canGroupWithLast) {
          return [
            ...prev.slice(0, -1),
            { ...last, items: [...last.items, incoming] },
          ];
        }
        return [
          ...prev,
          {
            id: `${incoming.source}-${incoming.memoryId}`,
            items: [incoming],
          },
        ];
      });
    },
    [],
  );

  const handleUndoCaptainMemory = useCallback(
    async (item: CaptainMemorySavedEvent) => {
      setFailedCaptainMemoryUndoIds((prev) => {
        if (!prev.has(item.memoryId)) return prev;
        const next = new Set(prev);
        next.delete(item.memoryId);
        return next;
      });
      setUndoingCaptainMemoryIds((prev) => {
        const next = new Set(prev);
        next.add(item.memoryId);
        return next;
      });
      try {
        await forgetMemory(item.scope, item.memoryId);
        setUndoneCaptainMemoryIds((prev) => {
          const next = new Set(prev);
          next.add(item.memoryId);
          return next;
        });
      } catch (err) {
        console.error("Failed to undo Captain memory:", err);
        setFailedCaptainMemoryUndoIds((prev) => {
          const next = new Set(prev);
          next.add(item.memoryId);
          return next;
        });
      } finally {
        setUndoingCaptainMemoryIds((prev) => {
          const next = new Set(prev);
          next.delete(item.memoryId);
          return next;
        });
      }
    },
    [],
  );

  const [captainNotifications, setCaptainNotifications] = useState<Notification[]>([]);
  const [captainNotificationsLoaded, setCaptainNotificationsLoaded] = useState(false);
  const [dismissedActionItemIds, setDismissedActionItemIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [checkedCaptainNotificationIds, setCheckedCaptainNotificationIds] = useState<
    Set<string>
  >(() => new Set());
  const captainNotifSessionIdRef = useRef(session.id);
  captainNotifSessionIdRef.current = session.id;
  const knownMessageNotifIdsRef = useRef<Set<string>>(new Set());
  const requestedCaptainNotifIdsRef = useRef<Set<string>>(new Set());

  const refreshCaptainNotifications = useCallback(
    async (extraNotificationIds?: string[]) => {
      if (!isCaptainSession) return;
      const targetSessionId = session.id;
      const requestSeq = ++captainNotificationsRequestSeqRef.current;
      const snapshotIds = new Set<string>(knownMessageNotifIdsRef.current);
      if (extraNotificationIds) {
        for (const id of extraNotificationIds) {
          if (id) {
            snapshotIds.add(id);
            knownMessageNotifIdsRef.current.add(id);
          }
        }
      }
      for (const id of snapshotIds) {
        requestedCaptainNotifIdsRef.current.add(id);
      }
      try {
        const [notifs, dismissed, actedRecords] = await Promise.all([
          typeof listNotifications === "function"
            ? listNotifications({
                sessionId: targetSessionId,
                includeDismissed: true,
                includeSnoozed: true,
                limit: 200,
              })
            : Promise.resolve([]),
          typeof listDismissedInboxActionItems === "function"
            ? listDismissedInboxActionItems().catch(() => [])
            : Promise.resolve([]),
          typeof listActedCaptainCards === "function"
            ? listActedCaptainCards(targetSessionId).catch(() => [])
            : Promise.resolve([]),
        ]);
        if (
          captainNotifSessionIdRef.current !== targetSessionId ||
          requestSeq !== captainNotificationsRequestSeqRef.current
        ) {
          return;
        }
        if (Array.isArray(notifs)) {
          setCaptainNotifications(notifs);
        }
        if (Array.isArray(dismissed)) {
          setDismissedActionItemIds(new Set(dismissed));
        }
        if (Array.isArray(actedRecords)) {
          setActedCaptainCards(
            mergeActedCaptainCards(targetSessionId, actedRecords),
          );
        }
        if (snapshotIds.size > 0) {
          setCheckedCaptainNotificationIds((prev) => {
            let changed = false;
            for (const id of snapshotIds) {
              if (!prev.has(id)) {
                changed = true;
                break;
              }
            }
            if (!changed) return prev;
            const next = new Set(prev);
            for (const id of snapshotIds) {
              next.add(id);
            }
            return next;
          });
        }
        setCaptainNotificationsLoaded(true);
      } catch {
        // Allow retry for IDs whose refresh failed
        if (
          captainNotifSessionIdRef.current === targetSessionId &&
          requestSeq === captainNotificationsRequestSeqRef.current
        ) {
          for (const id of snapshotIds) {
            requestedCaptainNotifIdsRef.current.delete(id);
          }
        }
      }
    },
    [isCaptainSession, session.id],
  );

  const captainNotificationLookup = useMemo(() => {
    const byId = new Map<string, Notification>();
    const byMessageId = new Map<string, Notification>();
    for (const notif of captainNotifications) {
      byId.set(notif.id, notif);
      if (notif.actionPayloadJson) {
        try {
          const payload = JSON.parse(notif.actionPayloadJson) as Record<string, unknown>;
          if (typeof payload.messageId === "string" && payload.messageId.trim()) {
            byMessageId.set(payload.messageId.trim(), notif);
          }
        } catch {
          // Ignore malformed payload
        }
      }
    }
    return { byId, byMessageId };
  }, [captainNotifications]);

  useEffect(() => {
    if (!isCaptainSession) return;
    const unrequestedMissingIds: string[] = [];
    for (const msg of messages) {
      const meta = parseCaptainMessageMetadata(msg.metadata_json);
      if (
        (meta?.captainMessageKind === "milestone" ||
          meta?.captainMessageKind === "alert" ||
          meta?.captainMessageKind === "question") &&
        meta.notificationId
      ) {
        const notifId = meta.notificationId;
        knownMessageNotifIdsRef.current.add(notifId);
        if (
          !captainNotificationLookup.byId.has(notifId) &&
          !checkedCaptainNotificationIds.has(notifId) &&
          !requestedCaptainNotifIdsRef.current.has(notifId)
        ) {
          unrequestedMissingIds.push(notifId);
        }
      }
    }
    if (unrequestedMissingIds.length > 0) {
      void refreshCaptainNotifications(unrequestedMissingIds);
    }
  }, [
    isCaptainSession,
    messages,
    captainNotificationLookup,
    checkedCaptainNotificationIds,
    refreshCaptainNotifications,
  ]);

  const [actedCaptainCards, setActedCaptainCards] = useState<ActedCaptainCardsMap>(
    () => loadActedCaptainCards(session.id),
  );

  useEffect(() => {
    return subscribeActedCaptainCards(session.id, (next) => {
      setActedCaptainCards(next);
    });
  }, [session.id]);

  const markCaptainCardActed = useCallback(
    (messageId: string, selectedLabel?: string) => {
      if (!messageId) return;
      const next = markActedCaptainCard(session.id, messageId, selectedLabel);
      setActedCaptainCards(next);
    },
    [session.id],
  );

  const resolveCaptainCardNotification = useCallback(
    (
      msg: Message,
    ): { notificationId: string | null; status: "active" | "acknowledged" | null } => {
      const meta = parseCaptainMessageMetadata(msg.metadata_json);
      const kind = meta?.captainMessageKind;
      if (kind !== "milestone" && kind !== "alert" && kind !== "question") {
        return { notificationId: null, status: null };
      }
      const matched =
        (meta?.notificationId
          ? captainNotificationLookup.byId.get(meta.notificationId)
          : undefined) ?? captainNotificationLookup.byMessageId.get(msg.id);
      const isCardDismissed =
        dismissedActionItemIds.has(`captain-card:${msg.id}`) ||
        Boolean(actedCaptainCards[msg.id]);
      if (matched) {
        const isDismissed = Boolean(matched.dismissedAt);
        const isActionNeeded = matched.urgency === "action_needed";
        const isActionDismissed =
          dismissedActionItemIds.has(`notif:${matched.id}`) || isCardDismissed;
        const isUnread = !matched.readAt;
        const isActive = !isDismissed && !isActionDismissed && (isActionNeeded || isUnread);
        return {
          notificationId: matched.id,
          status: isActive ? "active" : "acknowledged",
        };
      }
      if (
        (meta?.notificationId &&
          dismissedActionItemIds.has(`notif:${meta.notificationId}`)) ||
        isCardDismissed
      ) {
        return {
          notificationId: meta?.notificationId ?? null,
          status: "acknowledged",
        };
      }
      if (meta?.notificationId) {
        if (
          !captainNotificationsLoaded ||
          !checkedCaptainNotificationIds.has(meta.notificationId)
        ) {
          return { notificationId: meta.notificationId, status: null };
        }
        return { notificationId: meta.notificationId, status: "acknowledged" };
      }
      return { notificationId: null, status: null };
    },
    [
      captainNotificationLookup,
      captainNotificationsLoaded,
      checkedCaptainNotificationIds,
      dismissedActionItemIds,
      actedCaptainCards,
    ],
  );

  const handleAcknowledgeCaptainNotification = useCallback(
    async (notificationId: string, messageId?: string) => {
      if (!notificationId) return;
      captainNotificationsRequestSeqRef.current += 1;
      const nowIso = new Date().toISOString();
      setCaptainNotifications((prev) =>
        prev.map((n) =>
          n.id === notificationId
            ? { ...n, readAt: n.readAt ?? nowIso, dismissedAt: n.dismissedAt ?? nowIso }
            : n,
        ),
      );
      try {
        await dismissNotification(notificationId);
        if (messageId) {
          markCaptainCardActed(messageId);
        }
      } catch (err) {
        void refreshCaptainNotifications();
        throw err;
      }
    },
    [markCaptainCardActed, refreshCaptainNotifications],
  );

  useEffect(() => {
    setCaptainLiveState(null);
    setCaptainWorkstreams([]);
    setCaptainWorkstreamsLoaded(false);
    setCaptainWakeups([]);
    captainLiveTracesRef.current = [];
    setCaptainLiveTraces([]);
    setCaptainInternalMessages([]);
    setCaptainInternalLogHasMore(false);
    setCaptainInternalLogTotalCount(null);
    captainInternalLogCursorRef.current = {
      beforeCreatedAt: null,
      beforeId: null,
    };
    setCaptainNotifications([]);
    setCaptainNotificationsLoaded(false);
    setDismissedActionItemIds(new Set());
    setCheckedCaptainNotificationIds(new Set());
    setActedCaptainCards(loadActedCaptainCards(session.id));
    knownMessageNotifIdsRef.current = new Set();
    requestedCaptainNotifIdsRef.current = new Set();
    setCaptainMemoryGroups(
      isCaptainSession && initialSavedMemories && initialSavedMemories.length > 0
        ? [
            {
              id: `initial-${session.id}`,
              items: [...initialSavedMemories],
            },
          ]
        : [],
    );
    setUndoneCaptainMemoryIds(new Set());
    setUndoingCaptainMemoryIds(new Set());
    if (!isCaptainSession) {
      setShowCaptainWorkstreams(false);
      let active = true;
      let unlistenWakeups: (() => void) | null = null;
      void refreshCaptainWakeups();
      listen<CaptainWakeupsUpdatedEvent>("captain-wakeups-updated", (event) => {
        if (!active || event.payload.sessionId !== session.id) return;
        void refreshCaptainWakeups();
      }).then((fn) => {
        if (!active) fn();
        else unlistenWakeups = fn;
      });
      return () => {
        active = false;
        if (unlistenWakeups) {
          try {
            unlistenWakeups();
          } catch {
            // ignore cleanup errors
          }
        }
      };
    }

    let active = true;
    const unlisteners: Array<() => void> = [];

    const hydrateCaptainState = () => {
      void Promise.resolve(getCaptainLiveState?.(session.id))
        .then((live) => {
          if (!active || !live) return;
          captainLiveStateRef.current = live;
          setCaptainLiveState(live);
          if (live.activeTurnKind && !isLoadingRef.current) {
            isLoadingRef.current = true;
            setIsLoading(true);
          }
          if (Array.isArray(live.recentTraces)) {
            captainLiveTracesRef.current = live.recentTraces.slice(-200);
            if (captainLogOpenRef.current) {
              setCaptainLiveTraces(captainLiveTracesRef.current);
            }
          }
        })
        .catch(() => {});
      void refreshCaptainWorkstreams();
      void refreshCaptainPlans();
      void refreshCaptainWakeups();
      void refreshCaptainNotifications();
    };

    hydrateCaptainState();

    const handleAppControlChanged = (event: Event) => {
      if (!active) return;
      const detail = (event as CustomEvent<{ scope?: string }>).detail;
      if (detail?.scope === "sessions") {
        scheduleCaptainWorkstreamsRefresh();
      }
    };
    window.addEventListener(
      "helix-app-control-changed",
      handleAppControlChanged,
    );

    listen("ws-reconnected", () => {
      if (!active) return;
      hydrateCaptainState();
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<Session>("session-updated", (event) => {
      if (!active || !event.payload?.id) return;
      const updated = event.payload;
      setCaptainPlans((prev) => {
        const idx = prev.findIndex((p) => p.id === updated.id);
        if (idx === -1) return prev;
        const existing = prev[idx];
        if (
          existing.title === updated.title &&
          existing.updated_at === updated.updated_at &&
          existing.agent_connection_id === updated.agent_connection_id &&
          existing.project_id === updated.project_id
        ) {
          return prev;
        }
        return prev.map((p) =>
          p.id === updated.id ? { ...p, ...updated } : p,
        );
      });
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<CaptainMessageEvent>("captain-message", (event) => {
      if (!active || event.payload.sessionId !== session.id) return;
      const incoming = event.payload.message;
      if (!incoming) return;
      setMessages((prev) => {
        if (prev.some((m) => m.id === incoming.id)) return prev;
        return [...prev, incoming];
      });
      if (incoming.role === "user") {
        setOptimisticMessagesBySession((prev) => {
          const list = prev[session.id];
          if (!list || list.length === 0) return prev;
          const nextList = pruneConfirmedOptimisticMessages(list, [incoming]);
          if (nextList === list) return prev;
          if (nextList.length === 0) {
            const copy = { ...prev };
            delete copy[session.id];
            return copy;
          }
          return { ...prev, [session.id]: nextList };
        });
      }
      const meta = parseCaptainMessageMetadata(incoming.metadata_json);
      if (meta?.captainMessageKind === "milestone" || meta?.captainMessageKind === "alert") {
        void refreshCaptainNotifications(
          meta.notificationId ? [meta.notificationId] : undefined,
        );
      }
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen("inbox:updated", () => {
      if (!active) return;
      void refreshCaptainNotifications();
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<ActedCaptainCardRecord>("captain-card-acted", (event) => {
      if (!active || !event.payload?.sessionId || !event.payload?.messageId) return;
      const merged = applyActedCaptainCardRecord(event.payload);
      if (event.payload.sessionId === session.id) {
        setActedCaptainCards(merged);
      }
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<Notification>("notification:created", (event) => {
      if (!active) return;
      if (!event.payload?.sessionId || event.payload.sessionId === session.id) {
        void refreshCaptainNotifications();
      }
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<Notification>("notification:updated", (event) => {
      if (!active) return;
      const updated = event.payload;
      if (!updated) return;
      if (!updated.sessionId || updated.sessionId === session.id) {
        captainNotificationsRequestSeqRef.current += 1;
        setCaptainNotifications((prev) => {
          const exists = prev.some((n) => n.id === updated.id);
          if (!exists) return [updated, ...prev];
          return prev.map((n) => (n.id === updated.id ? updated : n));
        });
      }
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<CaptainStatusEvent>("captain-status", (event) => {
      if (!active || event.payload.sessionId !== session.id) return;
      const nextLiveState: CaptainLiveState = {
        sessionId: event.payload.sessionId,
        state: event.payload.state,
        summary: event.payload.summary,
        activeChildCount: event.payload.activeChildCount,
        activeTurnKind: event.payload.activeTurnKind,
        consecutiveWakeups: event.payload.consecutiveWakeups,
        loopGuardPaused: event.payload.loopGuardPaused,
        recentTraces: captainLiveStateRef.current?.recentTraces ?? [],
        updatedAt: event.payload.updatedAt,
      };
      captainLiveStateRef.current = nextLiveState;
      setCaptainLiveState(nextLiveState);
      if (event.payload.activeTurnKind) {
        if (!isLoadingRef.current) {
          isLoadingRef.current = true;
          setIsLoading(true);
        }
      } else if (!isLocalSendInFlightRef.current && isLoadingRef.current) {
        backendDispatchedTurnRef.current = false;
        isLoadingRef.current = false;
        setIsLoading(false);
        isStoppingRef.current = false;
        setIsStopping(false);
      }
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<CaptainInternalTraceEvent>("captain-internal-trace", (event) => {
      if (!active || event.payload.sessionId !== session.id) return;
      const next = [...captainLiveTracesRef.current, event.payload];
      captainLiveTracesRef.current =
        next.length > 200 ? next.slice(next.length - 200) : next;
      if (captainLogOpenRef.current) {
        setCaptainLiveTraces(captainLiveTracesRef.current);
      }
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<CaptainChildEventPayload>("captain-child-event", (event) => {
      if (!active || event.payload.captainSessionId !== session.id) return;
      scheduleCaptainWorkstreamsRefresh();
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen("workstream-queue-updated", () => {
      if (!active) return;
      scheduleCaptainWorkstreamsRefresh();
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<TeamworkRun>("teamwork:run_updated", () => {
      if (!active) return;
      scheduleCaptainWorkstreamsRefresh();
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<TeamworkTask>("teamwork:task_updated", () => {
      if (!active) return;
      scheduleCaptainWorkstreamsRefresh();
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<CaptainMemorySavedEvent>("captain-memory-saved", (event) => {
      if (!active || event.payload.sessionId !== session.id) return;
      appendCaptainMemorySaved(event.payload);
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    listen<CaptainWakeupsUpdatedEvent>("captain-wakeups-updated", (event) => {
      if (!active) return;
      if (event.payload.sessionId === session.id) {
        void refreshCaptainWakeups();
      }
      scheduleCaptainWorkstreamsRefresh();
    }).then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    return () => {
      active = false;
      window.removeEventListener(
        "helix-app-control-changed",
        handleAppControlChanged,
      );
      if (captainWorkstreamsRefreshTimerRef.current !== null) {
        window.clearTimeout(captainWorkstreamsRefreshTimerRef.current);
        captainWorkstreamsRefreshTimerRef.current = null;
      }
      for (const unlisten of unlisteners) {
        try {
          unlisten();
        } catch {
          // ignore cleanup errors
        }
      }
    };
  }, [
    isCaptainSession,
    session.id,
    refreshCaptainWorkstreams,
    refreshCaptainPlans,
    refreshCaptainWakeups,
    refreshCaptainNotifications,
    scheduleCaptainWorkstreamsRefresh,
  ]);

  useEffect(() => {
    if (!isCaptainSession || !initialSavedMemories || initialSavedMemories.length === 0) {
      return;
    }
    for (const item of initialSavedMemories) {
      appendCaptainMemorySaved(item);
    }
  }, [isCaptainSession, initialSavedMemories, appendCaptainMemorySaved]);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const composerMenuRef = useRef<HTMLDivElement>(null);
  const composerColumnRef = useRef<HTMLDivElement>(null);
  const paneRootRef = useRef<HTMLDivElement>(null);
  const contentColumnRef = useRef<HTMLDivElement>(null);
  const [isNarrowPane, setIsNarrowPane] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(max-width: 767px)").matches;
  });
  const [isMobileComposerExpanded, setIsMobileComposerExpanded] = useState(false);
  const [showHeaderOverflowMenu, setShowHeaderOverflowMenu] = useState(false);
  const headerOverflowRef = useRef<HTMLDivElement>(null);
  const headerOverflowPopoverRef = useRef<HTMLDivElement>(null);
  const headerOverflowPosition = useAnchoredPopoverPosition({
    open: showHeaderOverflowMenu,
    anchorRef: headerOverflowRef,
    popoverRef: headerOverflowPopoverRef,
    preferredWidth: 192,
    align: "end",
    offset: 4,
    margin: 8,
  });
  const isInactiveTile = Boolean(compact && !isFocused);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(max-width: 767px)");
    setIsMobileViewport(mq.matches);
    const handler = (e: MediaQueryListEvent) => setIsMobileViewport(e.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
    mq.addListener(handler);
    return () => mq.removeListener(handler);
  }, []);
  const [agentConnections, setAgentConnections] = useState<AgentConnection[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    session.agent_connection_id,
  );
  const [pendingContextMode, setPendingContextMode] =
    useState<ContextTransferMode | null>(() =>
      parsePendingContextMode(session.pending_context_mode),
    );
  const [dismissedPendingNotice, setDismissedPendingNotice] = useState(false);
  const [localTransferDefault, setLocalTransferDefault] =
    useState<ContextTransferDefault | null>(null);
  const [contextTransferRequest, setContextTransferRequest] =
    useState<PendingContextTransferRequest | null>(null);
  const [contextTransferNotice, setContextTransferNotice] =
    useState<ContextTransferNotice | null>(null);
  const [isSwitchingContext, setIsSwitchingContext] = useState(false);
  const [switchingContextLabel, setSwitchingContextLabel] = useState<
    string | null
  >(null);

  useEffect(() => {
    setPendingContextMode(parsePendingContextMode(session.pending_context_mode));
    setDismissedPendingNotice(false);
  }, [session.id, session.pending_context_mode]);

  useEffect(() => {
    setContextTransferNotice(null);
  }, [session.id]);

  useEffect(() => {
    setLocalTransferDefault(null);
  }, [settings?.contextTransferDefault]);

  const conversationStats = useMemo(() => {
    let messageCount = 0;
    let chars = 0;
    for (const msg of messages) {
      if (
        (msg.role === "user" || msg.role === "assistant") &&
        msg.content.trim().length > 0
      ) {
        messageCount += 1;
        chars += msg.content.trim().length;
      }
    }
    const estimatedTokens = chars === 0 ? 0 : Math.ceil(chars / 4);
    return { messageCount, estimatedTokens };
  }, [messages]);
  const pendingTurnPreflight = useMemo(
    () => detectPendingTurnPreflight(session, messages),
    [session, messages],
  );
  const [isLoading, setIsLoading] = useState(initialIsLoading);
  const [isStopping, setIsStopping] = useState(false);
  const isStoppingRef = useRef(false);
  useEffect(() => {
    if (!isLoading) {
      isStoppingRef.current = false;
      setIsStopping(false);
    }
  }, [isLoading, session.id]);
  const [captainPhraseSeed, setCaptainPhraseSeed] = useState<number>(() =>
    Math.floor(Math.random() * 100),
  );
  const prevCaptainLoadingRef = useRef<boolean>(false);
  useEffect(() => {
    if (isCaptainSession && isLoading && !prevCaptainLoadingRef.current) {
      setCaptainPhraseSeed(Math.floor(Math.random() * 100));
    }
    prevCaptainLoadingRef.current = isLoading;
  }, [isCaptainSession, isLoading]);
  const pendingQueue = usePendingMessages(session.id);
  const mountedRef = useRef(true);
  const sidePanelResizingRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isLoadingRef = useRef(isLoading);
  isLoadingRef.current = isLoading;
  const drainPendingRef = useRef<(options: { allowAutoDrain: boolean }) => void>(
    () => {},
  );
  const [teamworkRunsLoaded, setTeamworkRunsLoaded] = useState(false);
  const [parentTeamworkContext, setParentTeamworkContext] = useState<{
    parentSessionId: string;
    parentSessionTitle: string | null;
    run: TeamworkRun | null;
    task: TeamworkTask | null;
    loaded: boolean;
  } | null>(null);

  const cachedParentSessionTitle = session.parent_session_id
    ? (resumableSessions.find((s) => s.id === session.parent_session_id)?.title ??
      null)
    : null;

  useEffect(() => {
    const parentId = session.parent_session_id ?? null;
    if (!parentId) {
      setParentTeamworkContext(null);
      return;
    }

    let active = true;
    setParentTeamworkContext((prev) =>
      prev && prev.parentSessionId === parentId
        ? {
            ...prev,
            parentSessionTitle:
              prev.parentSessionTitle ?? cachedParentSessionTitle,
          }
        : {
            parentSessionId: parentId,
            parentSessionTitle: cachedParentSessionTitle,
            run: null,
            task: null,
            loaded: false,
          },
    );

    const parentSessionPromise =
      cachedParentSessionTitle || typeof getSession !== "function"
        ? Promise.resolve<Session | null>(null)
        : Promise.resolve(getSession(parentId)).catch(() => null);

    const parentRunsPromise =
      typeof listTeamworkRunsForSession === "function"
        ? Promise.resolve(listTeamworkRunsForSession(parentId)).catch(
            () => [] as TeamworkRun[],
          )
        : Promise.resolve([] as TeamworkRun[]);

    void Promise.all([parentSessionPromise, parentRunsPromise])
      .then(async ([parentSess, runs]) => {
        if (!active) return;
        const resolvedTitle =
          parentSess?.title ?? cachedParentSessionTitle ?? null;
        let matchedRun: TeamworkRun | null = null;
        let matchedTask: TeamworkTask | null = null;

        if (Array.isArray(runs) && runs.length > 0) {
          matchedRun = runs[0];
          if (typeof getTeamworkRunSnapshot === "function") {
            for (const run of runs.slice(0, 3)) {
              try {
                const snap = await getTeamworkRunSnapshot(run.id);
                if (!active) return;
                const foundTask = snap?.tasks?.find(
                  (t) => t.worker_session_id === session.id,
                );
                if (foundTask) {
                  matchedRun = snap.run ?? run;
                  matchedTask = foundTask;
                  break;
                }
              } catch {
                // ignore snapshot lookup errors for individual runs
              }
            }
          }
        }

        if (!active) return;
        setParentTeamworkContext({
          parentSessionId: parentId,
          parentSessionTitle: resolvedTitle,
          run: matchedRun,
          task: matchedTask,
          loaded: true,
        });
      })
      .catch(() => {
        if (!active) return;
        setParentTeamworkContext((prev) =>
          prev ? { ...prev, loaded: true } : null,
        );
      });

    return () => {
      active = false;
    };
  }, [session.id, session.parent_session_id, cachedParentSessionTitle]);
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);
  const turnStartedAtRef = useRef<number | null>(null);
  const [responseDurations, setResponseDurations] = useState<
    Record<string, number>
  >({});
  const [sessionStats, setSessionStats] = useState<SessionStats>(() =>
    createEmptySessionStats(),
  );
  const [devinSessionInfo, setDevinSessionInfo] =
    useState<DevinSessionInfo | null>(null);
  const [devinRefreshTrigger, setDevinRefreshTrigger] = useState(0);
  const prevLoadingForDevinRef = useRef(false);
  const prevConnectingForDevinRef = useRef(false);

  const isDevinCloudSession =
    agentConnections.find((a) => a.id === selectedAgentId)?.transport ===
    "devin-cloud";
  const turnTimingRef = useRef<{
    turnStartMs: number | null;
    firstTokenRecorded: boolean;
    turnTtftMs: number | null;
    turnSteps: number;
    turnToolMs: number;
    activeToolStarts: Map<string, number>;
    seenToolIds: Set<string>;
  }>({
    turnStartMs: null,
    firstTokenRecorded: false,
    turnTtftMs: null,
    turnSteps: 0,
    turnToolMs: 0,
    activeToolStarts: new Map(),
    seenToolIds: new Set(),
  });
  const isLocalSendInFlightRef = useRef(false);
  const [isLocalSendInFlight, setIsLocalSendInFlight] = useState(false);
  const [liveStateHydratedSessionId, setLiveStateHydratedSessionId] = useState<
    string | null
  >(null);
  const backendPendingQueueActiveRef = useRef(false);
  const backendDispatchedTurnRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [showAgents, setShowAgents] = useState(false);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [projectMcpIds, setProjectMcpIds] = useState<string[] | null>(null);
  const [projectWorkingDir, setProjectWorkingDir] = useState<string | null>(
    null,
  );
  const [workspaceFileRequest, setWorkspaceFileRequest] = useState<{
    path: string;
    startLine?: number;
    endLine?: number;
    nonce: number;
  } | null>(null);
  const [modifiedFilesByPath, setModifiedFilesByPath] = useState<
    Record<string, ModifiedFileBadge>
  >({});
  const [sessionMcpOverride, setSessionMcpOverride] = useState<string[] | null>(
    () => parseMcpIdList(session.enabled_mcp_server_ids),
  );
  const [showDelegateModal, setShowDelegateModal] = useState(false);
  const [isCreatingWorktree, setIsCreatingWorktree] = useState(false);
  const [worktreeConfig, setWorktreeConfig] =
    useState<WorktreeConfigStatus | null>(null);
  const [worktreeSetupState, setWorktreeSetupState] =
    useState<WorktreeSetupState>({
      status: "idle",
      copiedFiles: [],
      blockedPaths: [],
      logs: [],
    });
  const [worktreeSetupDismissed, setWorktreeSetupDismissed] = useState(false);
  const [trustModalOpen, setTrustModalOpen] = useState(false);
  const [isRunningWorktreeSetup, setIsRunningWorktreeSetup] = useState(false);
  const [checkpoints, setCheckpoints] = useState<WorktreeCheckpoint[]>([]);
  const [restoringCheckpoint, setRestoringCheckpoint] =
    useState<WorktreeCheckpoint | null>(null);
  const [hasManuallyChangedAgent, setHasManuallyChangedAgent] = useState(false);
  const [projectGitBranches, setProjectGitBranches] =
    useState<ProjectGitBranches | null>(null);
  const [loadingProjectBranches, setLoadingProjectBranches] = useState(false);
  const [projectDefaultUseWorktree, setProjectDefaultUseWorktree] = useState<
    boolean | null
  >(null);
  const [projectInfoLoadedForId, setProjectInfoLoadedForId] = useState<
    string | null
  >(null);
  const [projectBranchesLoadedForId, setProjectBranchesLoadedForId] = useState<
    string | null
  >(null);
  const hasManualWorktreeChoiceRef = useRef(false);
  const [pendingWorktree, setPendingWorktree] = useState(false);
  const [switchingProject, setSwitchingProject] = useState(false);
  const [switchingBranch, setSwitchingBranch] = useState(false);
  const [branchSwitchError, setBranchSwitchError] = useState<string | null>(null);
  const [liveGitBranch, setLiveGitBranch] = useState<string | null>(
    () => session.worktree_branch ?? null,
  );
  const [liveGitBranchLoadedForSessionId, setLiveGitBranchLoadedForSessionId] =
    useState<string | null>(null);
  const gitBranchFetchSeqRef = useRef(0);

  const refreshSessionGitBranch = useCallback(
    async (targetSessionId: string = session.id): Promise<string | null> => {
      if (typeof getSessionGitBranch !== "function") {
        return null;
      }
      const seq = ++gitBranchFetchSeqRef.current;
      try {
        const branch = await getSessionGitBranch(targetSessionId);
        if (
          !mountedRef.current ||
          seq !== gitBranchFetchSeqRef.current ||
          sessionIdRef.current !== targetSessionId
        ) {
          return null;
        }
        const normalized =
          typeof branch === "string" && branch.trim().length > 0
            ? branch.trim()
            : null;
        setLiveGitBranch(normalized);
        setLiveGitBranchLoadedForSessionId(targetSessionId);
        return normalized;
      } catch {
        return null;
      }
    },
    [session.id],
  );
  const refreshSessionGitBranchRef = useRef(refreshSessionGitBranch);
  refreshSessionGitBranchRef.current = refreshSessionGitBranch;

  useEffect(() => {
    setLiveGitBranch(session.worktree_branch ?? null);
    setLiveGitBranchLoadedForSessionId(null);
    void refreshSessionGitBranch(session.id);
    return () => {
      gitBranchFetchSeqRef.current += 1;
    };
  }, [
    session.id,
    session.project_id,
    session.worktree_path,
    session.worktree_branch,
    session.worker_node_id,
    session.remote_working_dir,
    refreshSessionGitBranch,
  ]);
  const [reviewChanges, setReviewChanges] = useState<FileChangeEntry[]>([]);
  const [reviewDiffView, setReviewDiffView] = useState<SessionGitDiffView | null>(
    null,
  );
  const [reviewDiffScope, setReviewDiffScope] =
    useState<SessionGitDiffScope>("auto");
  const [selectedReviewWorktreeTaskId, setSelectedReviewWorktreeTaskId] =
    useState<string | null>(null);
  const [reviewDiffError, setReviewDiffError] = useState<string | null>(null);
  const [isRefreshingDiff, setIsRefreshingDiff] = useState(false);
  const diffFetchSeqRef = useRef(0);
  const reviewPanelActiveRef = useRef(false);
  const reviewDiffScopeRef = useRef<SessionGitDiffScope>("auto");
  reviewDiffScopeRef.current = reviewDiffScope;
  const selectedReviewWorktreeTaskIdRef = useRef<string | null>(null);
  selectedReviewWorktreeTaskIdRef.current = selectedReviewWorktreeTaskId;
  const turnScopedChangesRef = useRef<FileChangeEntry[]>([]);

  const refreshSessionDiff = useCallback(
    async (
      targetSessionId: string = session.id,
      requestedScope?: SessionGitDiffScope,
      options?: {
        preserveTurnChanges?: boolean;
        worktreeTaskId?: string | null;
      },
    ): Promise<SessionGitDiffView | null> => {
      const scope = requestedScope ?? reviewDiffScopeRef.current;
      const worktreeTaskId =
        options && "worktreeTaskId" in options
          ? (options.worktreeTaskId ?? null)
          : selectedReviewWorktreeTaskIdRef.current;
      const seq = ++diffFetchSeqRef.current;
      setIsRefreshingDiff(true);
      try {
        if (typeof getSessionGitDiffView !== "function") {
          throw new Error("Git diff view is unavailable");
        }
        const ignoreWhitespaceLoaded = loadHideWhitespace();
        const view =
          worktreeTaskId &&
          typeof getSessionWorktreeGitDiffView === "function"
            ? ignoreWhitespaceLoaded
              ? await getSessionWorktreeGitDiffView(
                  targetSessionId,
                  worktreeTaskId,
                  scope,
                )
              : await getSessionWorktreeGitDiffView(
                  targetSessionId,
                  worktreeTaskId,
                  scope,
                  false,
                )
            : ignoreWhitespaceLoaded
              ? await getSessionGitDiffView(targetSessionId, scope)
              : await getSessionGitDiffView(targetSessionId, scope, false);
        if (!view || typeof view !== "object" || !Array.isArray(view.files)) {
          throw new Error("Git diff view returned an invalid response");
        }
        if (
          !mountedRef.current ||
          seq !== diffFetchSeqRef.current ||
          sessionIdRef.current !== targetSessionId
        ) {
          return null;
        }
        setReviewDiffView(view);
        if (view.isGit !== false) {
          const preserveTurnChanges = options?.preserveTurnChanges !== false;
          const turnChanges = preserveTurnChanges
            ? turnScopedChangesRef.current
            : [];
          setReviewChanges(view.files.length > 0 ? view.files : turnChanges);
          if (!preserveTurnChanges) {
            turnScopedChangesRef.current = [];
          }
        }
        setReviewDiffError(null);
        return view;
      } catch (err) {
        if (
          mountedRef.current &&
          seq === diffFetchSeqRef.current &&
          sessionIdRef.current === targetSessionId
        ) {
          setReviewDiffError(err instanceof Error ? err.message : String(err));
        }
        return null;
      } finally {
        if (seq === diffFetchSeqRef.current) {
          setIsRefreshingDiff(false);
        }
      }
    },
    [session.id],
  );
  const refreshSessionDiffRef = useRef(refreshSessionDiff);
  refreshSessionDiffRef.current = refreshSessionDiff;
  const refreshSessionDiffIfActive = useCallback(
    (targetSessionId: string = session.id, requestedScope?: SessionGitDiffScope) => {
      if (!reviewPanelActiveRef.current) return;
      void refreshSessionDiffRef.current(targetSessionId, requestedScope);
    },
    [session.id],
  );
  const selectReviewWorktree = useCallback(
    (taskId: string | null) => {
      selectedReviewWorktreeTaskIdRef.current = taskId;
      setSelectedReviewWorktreeTaskId(taskId);
      turnScopedChangesRef.current = [];
      void refreshSessionDiffRef.current(
        session.id,
        reviewDiffScopeRef.current,
        { preserveTurnChanges: false, worktreeTaskId: taskId },
      );
    },
    [session.id],
  );
  useEffect(() => {
    if (!selectedReviewWorktreeTaskId) return;
    const worktrees = reviewDiffView?.worktrees;
    if (!worktrees) return;
    if (worktrees.some((wt) => wt.taskId === selectedReviewWorktreeTaskId)) {
      return;
    }
    selectedReviewWorktreeTaskIdRef.current = null;
    setSelectedReviewWorktreeTaskId(null);
    turnScopedChangesRef.current = [];
    void refreshSessionDiffRef.current(session.id, reviewDiffScopeRef.current, {
      preserveTurnChanges: false,
      worktreeTaskId: null,
    });
  }, [reviewDiffView, selectedReviewWorktreeTaskId, session.id]);

  useEffect(() => {
    diffFetchSeqRef.current += 1;
    setReviewChanges([]);
    setReviewDiffView(null);
    reviewDiffScopeRef.current = "auto";
    setReviewDiffScope("auto");
    selectedReviewWorktreeTaskIdRef.current = null;
    setSelectedReviewWorktreeTaskId(null);
    setReviewDiffError(null);
    setIsRefreshingDiff(false);
    turnScopedChangesRef.current = [];
  }, [session.id]);
  const [configOptions, setConfigOptions] = useState<SessionConfigOption[]>([]);
  const [liveFallbackState, setLiveFallbackState] = useState<{
    activeModel: string;
    originalModel?: string | null;
    reason: string;
  } | null>(null);
  const [fallbackToast, setFallbackToast] = useState<{
    activeModel: string;
    reason: string;
  } | null>(null);
  const [liveFallbackSkipped, setLiveFallbackSkipped] = useState<{
    reason: string;
    detail?: string | null;
  } | null>(() =>
    session.fallback_skipped_reason
      ? {
          reason: session.fallback_skipped_reason,
          detail: session.fallback_skipped_detail ?? null,
        }
      : null,
  );

  useEffect(() => {
    setLiveFallbackState(null);
    setFallbackToast(null);
    setLiveFallbackSkipped(
      session.fallback_skipped_reason
        ? {
            reason: session.fallback_skipped_reason,
            detail: session.fallback_skipped_detail ?? null,
          }
        : null,
    );
  }, [session.id]);

  const prevSessionFallbackSkippedRef = useRef({
    reason: session.fallback_skipped_reason ?? null,
    detail: session.fallback_skipped_detail ?? null,
    sessionId: session.id,
  });
  useEffect(() => {
    const reason = session.fallback_skipped_reason ?? null;
    const detail = session.fallback_skipped_detail ?? null;
    const previous = prevSessionFallbackSkippedRef.current;
    const changed =
      previous.sessionId !== session.id ||
      previous.reason !== reason ||
      previous.detail !== detail;
    if (changed) {
      setLiveFallbackSkipped(
        reason ? { reason, detail } : null,
      );
    }
    if (session.fallback_used) {
      setLiveFallbackSkipped(null);
    }
    prevSessionFallbackSkippedRef.current = {
      reason,
      detail,
      sessionId: session.id,
    };
  }, [
    session.id,
    session.fallback_skipped_reason,
    session.fallback_skipped_detail,
    session.fallback_used,
  ]);

  const prevSessionFallbackUsedRef = useRef(session.fallback_used);
  useEffect(() => {
    const transitionedOff =
      prevSessionFallbackUsedRef.current === true &&
      session.fallback_used === false;
    const externallySwitchedModel =
      session.fallback_used === false &&
      Boolean(session.active_model) &&
      liveFallbackState !== null &&
      session.active_model !== liveFallbackState.activeModel;
    if (transitionedOff || externallySwitchedModel) {
      setLiveFallbackState(null);
      setFallbackToast(null);
    }
    prevSessionFallbackUsedRef.current = session.fallback_used;
  }, [session.fallback_used, session.active_model, liveFallbackState]);

  useEffect(() => {
    if (!fallbackToast) return;
    const timer = window.setTimeout(() => setFallbackToast(null), 8000);
    return () => window.clearTimeout(timer);
  }, [fallbackToast]);

  const effectiveFallbackState = useMemo(() => {
    if (liveFallbackState) return liveFallbackState;
    if (session.fallback_used) {
      const model = session.active_model || session.resolved_model;
      if (model) {
        return {
          activeModel: model,
          originalModel: session.original_model ?? null,
          reason: session.fallback_reason || "provider_unavailable",
        };
      }
    }
    return null;
  }, [
    liveFallbackState,
    session.fallback_used,
    session.active_model,
    session.resolved_model,
    session.original_model,
    session.fallback_reason,
  ]);

  const formatFallbackReason = useCallback(
    (reason: string): string => {
      switch (reason) {
        case "credits":
          return t("chat:fallback.reasons.credits");
        case "quota":
          return t("chat:fallback.reasons.quota");
        case "rate_limit":
          return t("chat:fallback.reasons.rateLimit");
        case "provider_unavailable":
          return t("chat:fallback.reasons.providerUnavailable");
        case "model_error":
          return t("chat:fallback.reasons.modelError");
        case "auth":
          return t("chat:fallback.reasons.auth");
        default:
          return reason;
      }
    },
    [t],
  );

  const effectiveFallbackSkipped = useMemo(() => {
    if (effectiveFallbackState) return null;
    return liveFallbackSkipped;
  }, [effectiveFallbackState, liveFallbackSkipped]);

  const sessionFallbackDisabled = session.fallback_disabled === true;

  const formatFallbackSkipReason = useCallback(
    (reason: string): string => {
      switch (reason) {
        case "auto_fallback_disabled":
          return t("chat:fallback.skipReasons.autoFallbackDisabled");
        case "session_fallback_disabled":
          return t("chat:fallback.skipReasons.sessionFallbackDisabled");
        case "no_chain_for_agent":
          return t("chat:fallback.skipReasons.noChainForAgent");
        case "trigger_disabled":
          return t("chat:fallback.skipReasons.triggerDisabled");
        case "failure_not_classified":
          return t("chat:fallback.skipReasons.failureNotClassified");
        case "remote_worker_session":
          return t("chat:fallback.skipReasons.remoteWorkerSession");
        case "handoff_failed":
          return t("chat:fallback.skipReasons.handoffFailed");
        case "candidates_exhausted":
          return t("chat:fallback.skipReasons.candidatesExhausted");
        case "initial_connect_failed":
          return t("chat:fallback.skipReasons.initialConnectFailed");
        default:
          return reason;
      }
    },
    [t],
  );
  const [supportsImages, setSupportsImages] = useState(true);
  const [isConnectingAgent, setIsConnectingAgent] = useState(false);

  const checkpointsByMessageId = useMemo(() => {
    const map = new Map<string, WorktreeCheckpoint>();
    for (const cp of checkpoints) {
      if (cp.messageId && !map.has(cp.messageId)) {
        map.set(cp.messageId, cp);
      }
    }
    return map;
  }, [checkpoints]);

  const refreshWorktreeState = useCallback(async () => {
    if (!session.worktree_path) {
      setWorktreeConfig(null);
      setCheckpoints([]);
      return;
    }
    try {
      const [cfg, cps] = await Promise.all([
        typeof getWorktreeConfig === "function"
          ? getWorktreeConfig({ sessionId: session.id }).catch(() => null)
          : Promise.resolve(null),
        typeof listWorktreeCheckpoints === "function"
          ? listWorktreeCheckpoints(session.id).catch(() => [])
          : Promise.resolve([]),
      ]);
      if (cfg) {
        setWorktreeConfig(cfg);
        if (
          (cfg.trustStatus === "untrusted" || cfg.trustStatus === "changed") &&
          cfg.setupCommands.length > 0
        ) {
          setWorktreeSetupState((prev) =>
            prev.status === "idle"
              ? {
                  ...prev,
                  status: "awaiting_trust",
                  repoRoot: cfg.repoRoot,
                  hooksHash: cfg.hooksHash,
                  setupCommands: cfg.setupCommands,
                  teardownCommands: cfg.teardownCommands,
                }
              : prev,
          );
        }
      }
      if (Array.isArray(cps)) {
        setCheckpoints(cps);
      }
    } catch {
      // ignore non-fatal worktree metadata errors
    }
  }, [session.id, session.worktree_path]);

  useEffect(() => {
    setWorktreeSetupState({
      status: "idle",
      copiedFiles: [],
      blockedPaths: [],
      logs: [],
    });
    setWorktreeSetupDismissed(false);
    setTrustModalOpen(false);
    setRestoringCheckpoint(null);
    void refreshWorktreeState();
  }, [session.id, session.worktree_path, refreshWorktreeState]);

  useEffect(() => {
    let active = true;
    const unlisteners: UnlistenFn[] = [];

    const hookPromise = listen<WorktreeHookEvent>(
      "worktree-hook-event",
      (event) => {
        const p = event.payload;
        if (!p || p.sessionId !== session.id) return;
        setWorktreeSetupDismissed(false);
        setWorktreeSetupState((prev) => {
          const nextCopied =
            p.copiedFiles && p.copiedFiles.length > 0
              ? Array.from(new Set([...prev.copiedFiles, ...p.copiedFiles]))
              : prev.copiedFiles;
          const nextBlocked =
            p.blockedPaths && p.blockedPaths.length > 0
              ? [...prev.blockedPaths, ...p.blockedPaths]
              : prev.blockedPaths;
          const nextLogs = [...prev.logs];
          if (p.status === "running" && p.command) {
            nextLogs.push({
              phase: p.phase,
              commandIndex: p.commandIndex ?? 0,
              command: p.command,
              stream: "command",
              line: p.command,
              timestamp: p.timestamp,
            });
          } else if (p.status === "output" && p.line !== undefined) {
            nextLogs.push({
              phase: p.phase,
              commandIndex: p.commandIndex ?? 0,
              command: p.command ?? "",
              stream: p.stream ?? "stdout",
              line: p.line,
              timestamp: p.timestamp,
            });
          }
          const nextStatus: WorktreeSetupState["status"] =
            p.status === "awaiting_trust"
              ? "awaiting_trust"
              : p.status === "failed"
                ? "failed"
                : p.status === "running" || p.status === "output"
                  ? "running"
                  : p.status === "completed"
                    ? "completed"
                    : prev.status;
          return {
            ...prev,
            status: nextStatus,
            phase: p.phase,
            copiedFiles: nextCopied,
            blockedPaths: nextBlocked,
            logs: nextLogs,
            exitCode: p.exitCode ?? prev.exitCode,
            repoRoot: p.repoRoot || prev.repoRoot,
            hooksHash: p.hooksHash || prev.hooksHash,
            setupCommands: p.setupCommands ?? prev.setupCommands,
            teardownCommands: p.teardownCommands ?? prev.teardownCommands,
          };
        });
        if (p.status === "awaiting_trust") {
          setTrustModalOpen(true);
        }
      },
    );
    hookPromise?.then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    const cpCreatedPromise = listen<WorktreeCheckpoint>(
      "worktree-checkpoint-created",
      (event) => {
        const cp = event.payload;
        if (!cp || cp.sessionId !== session.id) return;
        setCheckpoints((prev) => {
          if (prev.some((existing) => existing.id === cp.id)) return prev;
          return [cp, ...prev];
        });
      },
    );
    cpCreatedPromise?.then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    const cpRestoredPromise = listen<CheckpointRestoreResult>(
      "worktree-checkpoint-restored",
      (event) => {
        const res = event.payload;
        if (!res?.checkpoint || res.checkpoint.sessionId !== session.id) return;
        void refreshWorktreeState();
        void refreshSessionGitBranchRef.current(session.id);
        refreshSessionDiffIfActive(session.id);
      },
    );
    cpRestoredPromise?.then((fn) => {
      if (!active) fn();
      else unlisteners.push(fn);
    });

    return () => {
      active = false;
      for (const fn of unlisteners) {
        try {
          fn();
        } catch {
          // ignore cleanup errors
        }
      }
    };
  }, [session.id, refreshWorktreeState]);

  const handleApproveWorktreeTrust = useCallback(async () => {
    const repoRoot = worktreeSetupState.repoRoot ?? worktreeConfig?.repoRoot;
    const configHash =
      worktreeSetupState.hooksHash ?? worktreeConfig?.hooksHash;
    await setWorktreeRepoTrust({
      sessionId: session.id,
      repoRoot: repoRoot ?? null,
      trusted: true,
      configHash: configHash ?? null,
    });
    setTrustModalOpen(false);
    setIsRunningWorktreeSetup(true);
    setWorktreeSetupState((prev) => ({
      ...prev,
      status: "running",
      error: null,
    }));
    try {
      const result = await runWorktreeSetupHooks(session.id);
      setWorktreeSetupState((prev) => ({
        ...prev,
        status:
          result.status === "failed"
            ? "failed"
            : result.status === "awaiting_trust"
              ? "awaiting_trust"
              : "completed",
        exitCode: result.exitCode,
        error: result.error,
        logs: result.logs.length > 0 ? result.logs : prev.logs,
      }));
      await refreshWorktreeState();
    } catch (err) {
      setWorktreeSetupState((prev) => ({
        ...prev,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setIsRunningWorktreeSetup(false);
    }
  }, [
    session.id,
    worktreeSetupState.repoRoot,
    worktreeSetupState.hooksHash,
    worktreeConfig?.repoRoot,
    worktreeConfig?.hooksHash,
    refreshWorktreeState,
  ]);

  const handleRerunWorktreeSetup = useCallback(async () => {
    setIsRunningWorktreeSetup(true);
    setWorktreeSetupState((prev) => ({
      ...prev,
      status: "running",
      error: null,
      logs: [],
    }));
    try {
      const result = await runWorktreeSetupHooks(session.id);
      setWorktreeSetupState((prev) => ({
        ...prev,
        status:
          result.status === "failed"
            ? "failed"
            : result.status === "awaiting_trust"
              ? "awaiting_trust"
              : "completed",
        exitCode: result.exitCode,
        error: result.error,
        logs: result.logs.length > 0 ? result.logs : prev.logs,
      }));
      if (result.status === "awaiting_trust") {
        setTrustModalOpen(true);
      }
      await refreshWorktreeState();
    } catch (err) {
      setWorktreeSetupState((prev) => ({
        ...prev,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setIsRunningWorktreeSetup(false);
    }
  }, [session.id, refreshWorktreeState]);

  const handleCreateManualCheckpoint = useCallback(async () => {
    const cp = await createWorktreeCheckpoint({
      sessionId: session.id,
      promptPreview: "Manual snapshot",
    });
    setCheckpoints((prev) =>
      prev.some((existing) => existing.id === cp.id) ? prev : [cp, ...prev],
    );
  }, [session.id]);

  useEffect(() => {
    if (!isDevinCloudSession) {
      setDevinSessionInfo(null);
      prevLoadingForDevinRef.current = isLoading;
      prevConnectingForDevinRef.current = isConnectingAgent;
      return;
    }
    if (
      (prevLoadingForDevinRef.current && !isLoading) ||
      (prevConnectingForDevinRef.current && !isConnectingAgent)
    ) {
      setDevinRefreshTrigger((n) => n + 1);
    }
    prevLoadingForDevinRef.current = isLoading;
    prevConnectingForDevinRef.current = isConnectingAgent;
  }, [isDevinCloudSession, isLoading, isConnectingAgent]);

  useEffect(() => {
    if (!isDevinCloudSession || !isLoading) return;
    const timer = window.setInterval(() => {
      setDevinRefreshTrigger((n) => n + 1);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [isDevinCloudSession, isLoading]);
  const [pendingPermissions, setPendingPermissions] = useState<
    PermissionRequestEvent[]
  >([]);
  const [toolCalls, setToolCalls] = useState<ToolCallState[]>([]);
  const [liveSubagents, setLiveSubagents] = useState<AcpSubagentState[]>([]);
  const captainSubagentCompletedAtRef = useRef<Map<string, number>>(new Map());
  const [captainSubagentNowMs, setCaptainSubagentNowMs] = useState<number>(() =>
    Date.now(),
  );
  const prevCaptainSubagentLoadingRef = useRef<boolean>(false);
  const [remoteWorkerRuns, setRemoteWorkerRuns] = useState<
    RemoteDelegationSnapshot[]
  >([]);
  const [liveCompactions, setLiveCompactions] = useState<CompactionItem[]>([]);
  const [swarmMembers, setSwarmMembers] = useState<SwarmMemberSnapshot[]>([]);
  const [planEntries, setPlanEntries] = useState<PlanEntry[]>([]);
  const [expandedToolCalls, setExpandedToolCalls] = useState<
    Record<string, boolean>
  >({});
  const [expandedToolCallGroups, setExpandedToolCallGroups] = useState<
    Record<string, boolean>
  >({});
  const [answeredInlineQuestions, setAnsweredInlineQuestions] = useState<
    Record<string, string>
  >({});
  useEffect(() => {
    setAnsweredInlineQuestions({});
  }, [session.id]);
  const [streamingThought, setStreamingThought] = useState("");
  const [showThought, setShowThought] = useState(false);
  const [liveActivityPhase, setLiveActivityPhase] =
    useState<LiveActivityDisplayPhase>("working");
  const hasRunningTool = toolCalls.some((tc) =>
    ["pending", "in_progress", "running"].includes(tc.status.toLowerCase()),
  );
  const rawDisplayPhase: LiveActivityDisplayPhase = hasRunningTool
    ? "tool"
    : liveActivityPhase === "thinking" && toolCalls.length === 0
      ? "thinking"
      : liveActivityPhase === "responding"
        ? "responding"
        : "working";
  const displayedActivityPhase = useStabilizedActivityPhase(
    rawDisplayPhase,
    isLoading,
  );
  const liveToolGroupItems = useMemo(
    () => toolCalls.map((tc) => ({ key: tc.toolCallId, toolCall: tc })),
    [toolCalls],
  );
  const [teamworkEnabled, setTeamworkEnabled] = useState(false);
  const [teamPresets, setTeamPresets] = useState<TeamPreset[]>([]);
  const [availableWorkflows, setAvailableWorkflows] = useState<WorkflowSummary[]>([]);
  const [selectedWorkflow, setSelectedWorkflow] = useState<WorkflowSummary | null>(
    null,
  );
  const [workflowInputs, setWorkflowInputs] = useState<Record<string, unknown>>(
    {},
  );
  const [workflowPresetOverrideId, setWorkflowPresetOverrideId] = useState<
    string | null
  >(null);
  const [workflowMissingKeys, setWorkflowMissingKeys] = useState<string[]>([]);
  const [showWorkflowValidation, setShowWorkflowValidation] = useState(false);
  const [isLaunchingWorkflow, setIsLaunchingWorkflow] = useState(false);
  const [workflowPreviewError, setWorkflowPreviewError] = useState<string | null>(
    null,
  );
  const [workflowPresetUnavailableReasons, setWorkflowPresetUnavailableReasons] =
    useState<Record<string, string>>({});
  const [workflowPreflight, setWorkflowPreflight] = useState<{
    payload: StartWorkflowRunInput;
    preview: WorkflowBindingPreview;
    confirmedFallback: boolean;
    resetOnceDispatch: boolean;
  } | null>(null);
  const workflowLaunchBarRef = useRef<WorkflowLaunchBarHandle | null>(null);
  const selectedWorkflowPrimaryInput = useMemo(
    () => findPrimaryWorkflowInput(selectedWorkflow),
    [selectedWorkflow],
  );
  const activeWorkflowValidation = useMemo(
    () =>
      selectedWorkflow
        ? validateWorkflowInputs(selectedWorkflow, workflowInputs, input)
        : null,
    [selectedWorkflow, workflowInputs, input],
  );
  const workflowValidationMessage = useMemo(() => {
    if (
      !showWorkflowValidation ||
      !selectedWorkflow ||
      !activeWorkflowValidation
    ) {
      return null;
    }
    if (activeWorkflowValidation.missingKeys.length > 0) {
      const missingLabels = activeWorkflowValidation.missingKeys.map((key) => {
        const spec = selectedWorkflow.inputs?.[key];
        return formatWorkflowInputLabel(
          spec?.label?.trim() || key.replace(/_/g, " "),
        );
      });
      return t("workflows:composer.validationMissingFields", {
        fields: missingLabels.join(", "),
      });
    }
    if (activeWorkflowValidation.missingPrimary) {
      const primaryLabel = formatWorkflowInputLabel(
        selectedWorkflowPrimaryInput?.spec.label?.trim() ||
          selectedWorkflowPrimaryInput?.key ||
          selectedWorkflow.name,
      );
      return t("workflows:composer.validationMissingPrimary", {
        field: primaryLabel,
      });
    }
    return null;
  }, [
    activeWorkflowValidation,
    selectedWorkflow,
    selectedWorkflowPrimaryInput,
    showWorkflowValidation,
    t,
  ]);
  const clearSelectedWorkflow = useCallback(() => {
    setSelectedWorkflow((prev) => (prev === null ? prev : null));
    setWorkflowInputs((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setWorkflowPresetOverrideId((prev) => (prev === null ? prev : null));
    setWorkflowMissingKeys((prev) => (prev.length === 0 ? prev : []));
    setShowWorkflowValidation((prev) => (prev ? false : prev));
    setWorkflowPreflight((prev) => (prev === null ? prev : null));
    setWorkflowPreviewError((prev) => (prev === null ? prev : null));
    setWorkflowPresetUnavailableReasons((prev) =>
      Object.keys(prev).length === 0 ? prev : {},
    );
  }, []);
  const lastSelectedWorkflowIdRef = useRef<string | null>(null);
  const selectWorkflowForComposer = useCallback(
    (wf: WorkflowSummary) => {
      const previousWorkflowId = lastSelectedWorkflowIdRef.current;
      lastSelectedWorkflowIdRef.current = wf.workflowId;
      if (
        previousWorkflowId !== null &&
        previousWorkflowId !== wf.workflowId
      ) {
        setInput("");
      }
      setSelectedWorkflow(wf);
      setWorkflowInputs(buildInitialWorkflowInputs(wf));
      setWorkflowPresetOverrideId(null);
      setWorkflowMissingKeys([]);
      setShowWorkflowValidation(false);
      setWorkflowPreflight((prev) => (prev === null ? prev : null));
      setWorkflowPreviewError((prev) => (prev === null ? prev : null));
      setWorkflowPresetUnavailableReasons((prev) =>
        Object.keys(prev).length === 0 ? prev : {},
      );
      setTeamworkEnabled(false);
      setTeamPresetModalState(null);
      setOpenMenu((prev) => (prev === "teamwork" ? null : prev));
      if (isMobileViewport && !isInactiveTile) {
        setIsMobileComposerExpanded(true);
      }
    },
    [isInactiveTile, isMobileViewport],
  );
  const handleWorkflowInputChange = useCallback(
    (key: string, value: unknown) => {
      setWorkflowInputs((prev) => ({ ...prev, [key]: value }));
      setWorkflowPreflight((prev) => (prev === null ? prev : null));
      setWorkflowPreviewError((prev) => (prev === null ? prev : null));
    },
    [],
  );
  const [captainDispatchTarget, setCaptainDispatchTarget] =
    useState<CaptainDispatchTargetDraft>(() =>
      createDefaultDispatchTargetDraft(),
    );
  const [captainDispatchResolvedCtx, setCaptainDispatchResolvedCtx] =
    useState<CaptainDispatchResolvedContext>({
      remoteAgents: [],
      configOptions: [],
    });
  const [workerNodes, setWorkerNodes] = useState<
    import("../types").WorkerNode[]
  >([]);
  const [selectedWorkerNodeId, setSelectedWorkerNodeId] = useState<
    string | null
  >(() => session.worker_node_id ?? null);
  // Any edit to the launch payload invalidates a pending binding preflight.
  useEffect(() => {
    setWorkflowPreflight((prev) => (prev === null ? prev : null));
    setWorkflowPreviewError((prev) => (prev === null ? prev : null));
  }, [
    input,
    workflowInputs,
    workflowPresetOverrideId,
    selectedWorkflow?.workflowId,
    captainDispatchTarget,
    selectedWorkerNodeId,
  ]);
  const [pendingRemoteWorkingDir, setPendingRemoteWorkingDir] = useState<
    string | null
  >(() => session.remote_working_dir ?? null);
  const [pendingRemoteSyncMode, setPendingRemoteSyncMode] = useState<
    import("../types").RemoteSyncMode | null
  >(
    () =>
      (session.remote_sync_mode as import("../types").RemoteSyncMode | null) ??
      null,
  );
  const [projectNodeMappings, setProjectNodeMappings] = useState<
    import("../types").ProjectNodeMapping[]
  >([]);
  const [remoteWorkerAgents, setRemoteWorkerAgents] = useState<
    import("../types").RemoteAgentSummary[]
  >([]);
  const [isLoadingRemoteAgents, setIsLoadingRemoteAgents] = useState(false);
  const [selectedRemoteAgentId, setSelectedRemoteAgentId] = useState<string>(
    () => session.remote_agent_connection_id ?? "",
  );
  const [hasExplicitRemoteAgentChoice, setHasExplicitRemoteAgentChoice] =
    useState<boolean>(() => Boolean(session.remote_agent_connection_id));
  const [remoteWorkerAgentsNodeId, setRemoteWorkerAgentsNodeId] = useState<
    string | null
  >(null);
  const [remoteConfigOptions, setRemoteConfigOptions] = useState<
    SessionConfigOption[]
  >([]);
  const [remoteConfigProbeError, setRemoteConfigProbeError] = useState<
    string | null
  >(null);
  const [remoteConfigProbeTrigger, setRemoteConfigProbeTrigger] = useState(0);
  const [isLoadingRemoteConfigOptions, setIsLoadingRemoteConfigOptions] =
    useState(false);
  const [workerReachability, setWorkerReachability] =
    useState<WorkerReachability>("checking");
  const [workerProbeTrigger, setWorkerProbeTrigger] = useState(0);
  const [workerPillOpenToken, setWorkerPillOpenToken] = useState(0);
  const [pendingCancelError, setPendingCancelError] = useState<string | null>(
    null,
  );
  const SEND_NOW_WATCHDOG_MS = 15_000;
  const sendNowWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearSendNowWatchdog = () => {
    if (sendNowWatchdogRef.current) {
      clearTimeout(sendNowWatchdogRef.current);
      sendNowWatchdogRef.current = null;
    }
  };
  const armBackendSendNowWatchdogRef = useRef<
    (targetSessionId: string, messageId: string) => void
  >(() => {});

  const effectiveWorkerNodeId =
    session.worker_node_id ?? selectedWorkerNodeId ?? null;
  const activeWorkerNode = useMemo(
    () =>
      effectiveWorkerNodeId
        ? workerNodes.find((n) => n.id === effectiveWorkerNodeId) ?? null
        : null,
    [workerNodes, effectiveWorkerNodeId],
  );
  const activeProjectNodeMapping = useMemo(
    () =>
      effectiveWorkerNodeId
        ? projectNodeMappings.find(
            (m) =>
              m.projectId === session.project_id &&
              m.nodeId === effectiveWorkerNodeId,
          ) ?? null
        : null,
    [projectNodeMappings, session.project_id, effectiveWorkerNodeId],
  );
  const effectiveRemoteWorkingDir = useMemo(() => {
    const candidates = [
      pendingRemoteWorkingDir,
      session.remote_working_dir,
      activeProjectNodeMapping?.remoteWorkingDir,
    ];
    for (const candidate of candidates) {
      const trimmed = candidate?.trim();
      if (trimmed) return trimmed;
    }
    return null;
  }, [
    pendingRemoteWorkingDir,
    session.remote_working_dir,
    activeProjectNodeMapping,
  ]);
  const isProjectScopedCaptain = Boolean(isCaptainSession && session.project_id);
  const isWorkspaceCaptain = Boolean(isCaptainSession && !session.project_id);
  const targetedProject = useMemo(
    () =>
      isWorkspaceCaptain && captainDispatchTarget.projectId
        ? (projects?.find((p) => p.id === captainDispatchTarget.projectId) ?? null)
        : null,
    [isWorkspaceCaptain, captainDispatchTarget.projectId, projects],
  );
  const activeCaptainDispatchOverride = useMemo(
    () =>
      isCaptainSession
        ? buildDispatchTargetOverride(captainDispatchTarget, {
            projects: projects ?? [],
            agents: agentConnections,
            workerNodes: workerNodes.filter((n) => n.enabled !== false),
            remoteAgents: captainDispatchResolvedCtx.remoteAgents,
            configOptions: captainDispatchResolvedCtx.configOptions,
            isProjectScopedCaptain,
          })
        : null,
    [
      isCaptainSession,
      captainDispatchTarget,
      projects,
      agentConnections,
      workerNodes,
      captainDispatchResolvedCtx,
      isProjectScopedCaptain,
    ],
  );
  const isCaptainDispatchIncompatibleWithTeamwork = useMemo(
    () =>
      isCaptainSession &&
      (!isDispatchTargetTeamworkCompatible(
        captainDispatchTarget,
        agentConnections,
        captainDispatchResolvedCtx.remoteAgents,
      ) ||
        !isDispatchOverrideTeamworkCompatible(activeCaptainDispatchOverride)),
    [
      isCaptainSession,
      captainDispatchTarget,
      agentConnections,
      captainDispatchResolvedCtx.remoteAgents,
      activeCaptainDispatchOverride,
    ],
  );
  useEffect(() => {
    if (!isCaptainDispatchIncompatibleWithTeamwork) return;
    setTeamworkEnabled(false);
    clearSelectedWorkflow();
    setTeamworkConfig((prev) => ({
      ...prev,
      presetId: null,
      autoRoles: true,
    }));
    setTeamPresetModalState(null);
  }, [isCaptainDispatchIncompatibleWithTeamwork, clearSelectedWorkflow]);
  const handleCaptainDispatchTargetChange = useCallback(
    (nextDraft: CaptainDispatchTargetDraft) => {
      setCaptainDispatchTarget(nextDraft);
      if (
        isCaptainSession &&
        !isDispatchTargetTeamworkCompatible(
          nextDraft,
          agentConnections,
          captainDispatchResolvedCtx.remoteAgents,
        )
      ) {
        setTeamworkEnabled(false);
        clearSelectedWorkflow();
        setTeamworkConfig((prev) => ({
          ...prev,
          presetId: null,
          autoRoles: true,
        }));
        setTeamPresetModalState(null);
      }
    },
    [
      isCaptainSession,
      agentConnections,
      captainDispatchResolvedCtx.remoteAgents,
      clearSelectedWorkflow,
    ],
  );
  useEffect(() => {
    setCaptainDispatchTarget(createDefaultDispatchTargetDraft());
    setCaptainDispatchResolvedCtx({ remoteAgents: [], configOptions: [] });
    clearSelectedWorkflow();
    setIsLaunchingWorkflow(false);
  }, [session.id, clearSelectedWorkflow]);
  const [teamworkConfig, setTeamworkConfig] = useState<TeamworkDraftConfig>(() => ({
    presetId: null,
    roles: buildDefaultTeamRoles(session.agent_connection_id),
    maxParallelWorkers: 3,
    maxRetries: 10,
    autoRunPlan: false,
    autoApproveWorkers: true,
    autoMergeWorktrees: true,
    autoRoles: true,
  }));
  const [activeTeamworkRun, setActiveTeamworkRunState] = useState<TeamworkRun | null>(null);
  const activeTeamworkRunIdRef = useRef<string | null>(null);
  // Keep the run id ref synchronous with selection so broadcast events can be
  // filtered against the current run even before React commits the render.
  const setActiveTeamworkRun = useCallback((run: TeamworkRun | null) => {
    activeTeamworkRunIdRef.current = run?.id ?? null;
    setActiveTeamworkRunState(run);
  }, []);
  const [teamworkTasksRaw, setTeamworkTasks] = useState<TeamworkTask[]>([]);
  const [teamworkNotesRaw, setTeamworkNotes] = useState<TeamworkNote[]>([]);
  const [teamworkStatsRaw, setTeamworkStats] = useState<TeamworkRunStats | null>(
    null,
  );
  const [teamworkArtifacts, setTeamworkArtifacts] = useState<
    TeamworkArtifactFile[]
  >([]);
  const activeTeamworkRunId = activeTeamworkRun?.id ?? null;
  // Broadcast events and stale snapshots can carry data from concurrent runs.
  // Scope every consumer (DAG, board, mission card, badge counts, effects) to
  // the active run id instead of trusting raw state.
  const teamworkTasks = useMemo(
    () =>
      activeTeamworkRunId
        ? teamworkTasksRaw.filter((t) => t.run_id === activeTeamworkRunId)
        : [],
    [teamworkTasksRaw, activeTeamworkRunId],
  );
  const teamworkNotes = useMemo(
    () =>
      activeTeamworkRunId
        ? teamworkNotesRaw.filter((n) => n.run_id === activeTeamworkRunId)
        : [],
    [teamworkNotesRaw, activeTeamworkRunId],
  );
  const teamworkStats = useMemo(
    () =>
      activeTeamworkRunId && teamworkStatsRaw?.runId === activeTeamworkRunId
        ? teamworkStatsRaw
        : null,
    [teamworkStatsRaw, activeTeamworkRunId],
  );
  const applyTeamworkSnapshot = useCallback(
    (snap: TeamworkRunSnapshot | null | undefined, expectedRunId: string) => {
      if (!mountedRef.current) return false;
      const run = snap?.run;
      if (!run || run.id !== expectedRunId) return false;
      if (run.session_id !== sessionIdRef.current) return false;
      if (activeTeamworkRunIdRef.current !== run.id) return false;
      setActiveTeamworkRun(run);
      setTeamworkTasks(
        (snap?.tasks ?? []).filter((t) => t.run_id === run.id),
      );
      setTeamworkNotes(
        (snap?.notes ?? []).filter((n) => n.run_id === run.id),
      );
      setTeamworkStats(
        snap?.stats && snap.stats.runId === run.id ? snap.stats : null,
      );
      setTeamworkArtifacts(snap?.artifacts ?? []);
      return true;
    },
    [setActiveTeamworkRun],
  );
  const [showTeamworkDrawer, setShowTeamworkDrawer] = useState(false);
  useEffect(() => {
    if (!showTeamworkDrawer || !onTeamworkDrawerOpened) return;
    onTeamworkDrawerOpened();
    const onResize = () => onTeamworkDrawerOpened();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [showTeamworkDrawer, onTeamworkDrawerOpened]);
  const [teamPresetModalState, setTeamPresetModalState] = useState<{
    mode: "create" | "edit";
    preset: TeamPreset | null;
    seedConfig?: TeamworkDraftConfig | null;
    initialExpandedRoleIdx?: number | null;
  } | null>(null);
  const [pendingTeamworkGoal, setPendingTeamworkGoal] = useState<string | null>(
    null,
  );
  useEffect(() => {
    if (pendingTeamworkGoal === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setInput(pendingTeamworkGoal);
        setPendingTeamworkGoal(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingTeamworkGoal]);

  const applyTeamPresetToConfig = useCallback(
    (preset: TeamPreset) => {
      let parsedRoles: TeamRoleConfig[] = buildDefaultTeamRoles(selectedAgentId);
      try {
        const arr = JSON.parse(preset.roles_json);
        if (Array.isArray(arr) && arr.length > 0) {
          parsedRoles = arr;
        }
      } catch {
        // keep default roles
      }
      clearSelectedWorkflow();
      setTeamworkEnabled(true);
      setTeamworkConfig({
        presetId: preset.id,
        roles: parsedRoles,
        maxParallelWorkers: preset.max_parallel_workers,
        maxRetries: preset.max_retries,
        autoRunPlan: preset.auto_run_plan,
        autoApproveWorkers: preset.auto_approve_workers,
        autoMergeWorktrees: preset.auto_merge_worktrees ?? true,
        autoRoles: false,
      });
    },
    [selectedAgentId, clearSelectedWorkflow],
  );

  const openCreateTeamPresetModal = useCallback(
    (
      seedConfig?: TeamworkDraftConfig | null,
      initialExpandedRoleIdx?: number | null,
    ) => {
      setTeamPresetModalState({
        mode: "create",
        preset: null,
        seedConfig: seedConfig ?? null,
        initialExpandedRoleIdx: initialExpandedRoleIdx ?? null,
      });
    },
    [],
  );

  const openEditTeamPresetModal = useCallback(
    (preset: TeamPreset, initialExpandedRoleIdx?: number | null) => {
      setTeamPresetModalState({
        mode: "edit",
        preset,
        seedConfig: null,
        initialExpandedRoleIdx: initialExpandedRoleIdx ?? null,
      });
    },
    [],
  );

  const openCurrentTeamModal = useCallback(
    (initialExpandedRoleIdx?: number | null) => {
      const activePreset =
        teamPresets.find((p) => p.id === teamworkConfig.presetId) ?? null;
      if (activePreset) {
        openEditTeamPresetModal(activePreset, initialExpandedRoleIdx);
      } else {
        openCreateTeamPresetModal(teamworkConfig, initialExpandedRoleIdx);
      }
    },
    [
      teamPresets,
      teamworkConfig,
      openEditTeamPresetModal,
      openCreateTeamPresetModal,
    ],
  );
  const teamworkCanvasTabSessionIdRef = useRef(session.id);
  const [teamworkCanvasTab, setTeamworkCanvasTab] = useState<TeamworkCanvasTab>(
    () => getSessionTeamworkCanvasTab(session.id) ?? "chat",
  );
  useEffect(() => {
    if (teamworkCanvasTabSessionIdRef.current !== session.id) return;
    setSessionTeamworkCanvasTab(session.id, teamworkCanvasTab);
  }, [session.id, teamworkCanvasTab]);
  const isReadOnlyChildSession =
    Boolean(readOnly) ||
    (Boolean(session.parent_session_id) && !isPlanningSession);
  const readOnlyChildAgentName = useMemo(
    () =>
      session.agent_connection_id &&
      agentConnections.find((c) => c.id === session.agent_connection_id)?.name,
    [session.agent_connection_id, agentConnections],
  );
  const readOnlyChildModel = useMemo(
    () => resolveConfigLabel(configOptions, "model"),
    [configOptions],
  );
  const readOnlyChildThinking = useMemo(() => {
    const reasoningOpt = findReasoningConfigOption(configOptions);
    const currentValue = reasoningOpt?.currentValue?.trim();
    if (reasoningOpt && currentValue) {
      const choice = reasoningOpt.options.find(
        (c) => c.value === reasoningOpt.currentValue,
      );
      const label = choice?.name?.trim() || currentValue;
      if (label) return label;
    }
    const persisted =
      session.resolved_thought_level?.trim() ||
      session.resolved_effort_level?.trim() ||
      "";
    return persisted || null;
  }, [
    configOptions,
    session.resolved_thought_level,
    session.resolved_effort_level,
  ]);
  const readOnlyChildFooterTooltip = useMemo(
    () =>
      [
        "Read-only subtask output — control this run from the parent session",
        readOnlyChildAgentName
          ? t("teamwork:readOnlyFooter.agent", { name: readOnlyChildAgentName })
          : "",
        readOnlyChildModel
          ? t("teamwork:readOnlyFooter.model", { name: readOnlyChildModel })
          : "",
        readOnlyChildThinking
          ? t("teamwork:readOnlyFooter.thinking", {
              level: readOnlyChildThinking,
            })
          : "",
        !readOnlyChildAgentName &&
        !readOnlyChildModel &&
        !readOnlyChildThinking
          ? "."
          : "",
      ].join(""),
    [readOnlyChildAgentName, readOnlyChildModel, readOnlyChildThinking, t],
  );
  const readOnlyChildFooterMetaItems = useMemo(() => {
    const items: string[] = [];
    if (readOnlyChildAgentName) {
      items.push(
        t("teamwork:readOnlyFooter.agentMeta", {
          name: readOnlyChildAgentName,
        }),
      );
    }
    if (readOnlyChildModel) {
      items.push(
        t("teamwork:readOnlyFooter.modelMeta", {
          name: readOnlyChildModel,
        }),
      );
    }
    if (readOnlyChildThinking) {
      items.push(
        t("teamwork:readOnlyFooter.thinkingMeta", {
          level: readOnlyChildThinking,
        }),
      );
    }
    return items;
  }, [
    readOnlyChildAgentName,
    readOnlyChildModel,
    readOnlyChildThinking,
    t,
  ]);
  const activeBackendIdForMessages = resolveActiveBackendId();
  const isMessagesForCurrentContext =
    messagesLoadState.sessionId === session.id &&
    messagesLoadState.backendId === activeBackendIdForMessages;
  const fallbackCachedEntryForContext = useMemo(
    () =>
      isMessagesForCurrentContext
        ? undefined
        : getCachedSessionMessages(activeBackendIdForMessages, session.id),
    [activeBackendIdForMessages, session.id, isMessagesForCurrentContext],
  );
  const displayMessages = isMessagesForCurrentContext
    ? messages
    : (fallbackCachedEntryForContext?.messages ?? []);
  messagesRef.current = displayMessages;
  const isMessagesReady = isMessagesForCurrentContext
    ? messagesLoadState.status === "ready"
    : Boolean(fallbackCachedEntryForContext);
  const isMessagesError =
    isMessagesForCurrentContext && messagesLoadState.status === "error";
  const isMessagesLoading = isMessagesForCurrentContext
    ? messagesLoadState.status === "loading"
    : !fallbackCachedEntryForContext;
  const isCenteredEmptyChat =
    isMessagesReady &&
    displayMessages.length === 0 &&
    sessionOptimisticMessages.length === 0 &&
    !isLoading &&
    !activeTeamworkRun &&
    !isInactiveTile &&
    !isReadOnlyChildSession &&
    teamworkCanvasTab === "chat";
  const [hasOpenedFilesView, setHasOpenedFilesView] = useState(false);
  const [hasOpenedTerminalPanel, setHasOpenedTerminalPanel] = useState(false);
  const [hasOpenedScreenPanel, setHasOpenedScreenPanel] = useState(false);
  const [activeTerminalCount, setActiveTerminalCount] = useState(0);
  const [screenStatus, setScreenStatus] = useState<ScreenStatus | null>(null);
  const showScreenPanelOption = Boolean(
    screenStatus?.available ||
      screenStatus?.active ||
      effectiveWorkerNodeId ||
      (typeof navigator !== "undefined" &&
        /linux/i.test(navigator.userAgent) &&
        !/android/i.test(navigator.userAgent)),
  );
  const [teamworkDrawerTab, setTeamworkDrawerTab] = useState<
    "board" | "workers" | "feed"
  >("board");
  const [selectedWorkerTaskId, setSelectedWorkerTaskId] = useState<
    string | null
  >(null);
  const [mergingTaskIds, setMergingTaskIds] = useState<Set<string>>(
    () => new Set(),
  );
  const mergingTaskIdsRef = useRef<Set<string>>(new Set());
  const [mergeErrorsByTaskId, setMergeErrorsByTaskId] = useState<
    Record<string, string>
  >({});

  useEffect(() => {
    mergingTaskIdsRef.current.clear();
    setMergingTaskIds(new Set());
    setMergeErrorsByTaskId({});
  }, [activeTeamworkRun?.id]);

  const handleMergeWorktree = useCallback(
    async (taskId: string) => {
      if (mergingTaskIdsRef.current.has(taskId)) return;
      mergingTaskIdsRef.current.add(taskId);
      setMergingTaskIds(new Set(mergingTaskIdsRef.current));
      setMergeErrorsByTaskId((prev) => {
        if (!(taskId in prev)) return prev;
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
      try {
        const updated = await mergeTeamworkTaskWorktree(taskId);
        if (updated && updated.run_id === activeTeamworkRunIdRef.current) {
          setTeamworkTasks((prev) =>
            prev.map((t) => (t.id === updated.id ? updated : t)),
          );
        }
        const runId = updated?.run_id ?? activeTeamworkRunIdRef.current;
        if (runId && runId === activeTeamworkRunIdRef.current) {
          try {
            const snap = await getTeamworkRunSnapshot?.(runId);
            applyTeamworkSnapshot(snap, runId);
          } catch {
            // ignore transient snapshot refresh errors after successful merge
          }
        }
        void refreshSessionGitBranchRef.current(sessionIdRef.current);
      } catch (e) {
        const message = formatWorktreeMergeError(e);
        setMergeErrorsByTaskId((prev) => ({ ...prev, [taskId]: message }));
        setError(message);
      } finally {
        mergingTaskIdsRef.current.delete(taskId);
        setMergingTaskIds(new Set(mergingTaskIdsRef.current));
      }
    },
    [applyTeamworkSnapshot],
  );

  const handleResumeTeamworkRun = useCallback(async (runId: string) => {
    try {
      const updated = await resumeTeamworkRun(runId);
      if (
        updated &&
        sessionIdRef.current === updated.session_id &&
        activeTeamworkRunIdRef.current === runId
      ) {
        setActiveTeamworkRun(updated);
        setTeamworkEnabled(true);
      }
      try {
        const snap = await getTeamworkRunSnapshot?.(runId);
        applyTeamworkSnapshot(snap, runId);
      } catch {
        // ignore transient snapshot refresh errors after successful resume
      }
    } catch (e) {
      setError(String(e));
    }
  }, [applyTeamworkSnapshot]);
  const [availableCommands, setAvailableCommands] = useState<AvailableCommand[]>([]);
  const [externalAcpSessions, setExternalAcpSessions] = useState<
    AcpListedSession[]
  >([]);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const slashWorkflowListRef = useRef<HTMLDivElement | null>(null);
  const [slashWorkflowMoreBelow, setSlashWorkflowMoreBelow] = useState(false);
  const [linkableItems, setLinkableItems] = useState<
    LinkableSourceControlItem[]
  >([]);
  const [linkableBinding, setLinkableBinding] =
    useState<ProjectSourceControl | null>(null);
  const [linkableLoading, setLinkableLoading] = useState(false);
  const linkableLoadedProjectRef = useRef<string | null>(null);
  const [chatMacros, setChatMacros] = useState<ChatMacro[]>([]);
  const [agentSkills, setAgentSkills] = useState<AgentSkill[]>([]);
  const [attachedMacros, setAttachedMacros] = useState<ChatMacro[]>([]);
  const [attachedSkill, setAttachedSkill] = useState<AgentSkill | null>(null);
  const [attachedSlashCommand, setAttachedSlashCommand] =
    useState<SlashCommandItem | null>(null);
  const [attachedWorkstreams, setAttachedWorkstreams] = useState<
    CaptainWorkstreamRef[]
  >([]);
  const [selectedWorkstreamIndex, setSelectedWorkstreamIndex] = useState(0);
  const [workstreamDismissed, setWorkstreamDismissed] = useState(false);
  const workstreamItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const workerNodeNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of workerNodes) {
      if (node.id && node.name) {
        map.set(node.id, node.name);
      }
    }
    return map;
  }, [workerNodes]);
  const attachedWorkstreamIds = useMemo(
    () => new Set(attachedWorkstreams.map((w) => w.sessionId)),
    [attachedWorkstreams],
  );
  const attachWorkstreamRef = useCallback(
    (ws: CaptainWorkstreamSummary | CaptainWorkstreamRef) => {
      if (!isCaptainSession) return;
      const ref: CaptainWorkstreamRef =
        "agentConnectionId" in ws
          ? toWorkstreamRef(ws, {
              workerNodeName: ws.workerNodeId
                ? (workerNodeNamesById.get(ws.workerNodeId) ?? null)
                : null,
            })
          : ws;
      setAttachedWorkstreams((prev) =>
        prev.some((item) => item.sessionId === ref.sessionId)
          ? prev
          : [...prev, ref],
      );
    },
    [isCaptainSession, workerNodeNamesById],
  );
  const [selectedMacroIndex, setSelectedMacroIndex] = useState(0);
  const [macroDismissed, setMacroDismissed] = useState(false);
  const [selectedSkillIndex, setSelectedSkillIndex] = useState(0);
  const [skillDismissed, setSkillDismissed] = useState(false);
  const [composerCursor, setComposerCursor] = useState(0);
  useEffect(() => {
    if (input.length > 0) return;
    setComposerCursor((prev) => (prev === 0 ? prev : 0));
  }, [input]);
  const macroItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const skillItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [expandedSentMacros, setExpandedSentMacros] = useState<
    Record<string, boolean>
  >({});
  const [composerNotice, setComposerNotice] = useState<{
    message: string;
    url?: string;
  } | null>(null);
  const [fileResults, setFileResults] = useState<string[]>([]);
  const [selectedFileIndex, setSelectedFileIndex] = useState(0);
  const [fileSearchFilter, setFileSearchFilter] = useState("");
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const composerInputRef = useRef<HTMLTextAreaElement>(null);
  const lastAutocompleteTabAcceptAtRef = useRef<number>(0);
  const promptHistoryIndexRef = useRef<number>(-1);
  const promptHistoryDraftRef = useRef<string>("");
  const promptHistorySnapshotRef = useRef<string[]>([]);
  const pendingHistoryCursorRef = useRef<number | null>(null);
  const resetPromptHistoryNavigation = useCallback(() => {
    promptHistoryIndexRef.current = -1;
    promptHistoryDraftRef.current = "";
    promptHistorySnapshotRef.current = [];
    pendingHistoryCursorRef.current = null;
  }, []);
  const handleWorkflowPrimaryInputChange = useCallback(
    (next: string) => {
      resetPromptHistoryNavigation();
      setInput(next);
      setComposerCursor(next.length);
      if (next.trim().length > 0) {
        onDraftActivity?.();
      }
      setMentionDismissed(false);
      setSlashDismissed(false);
      setMacroDismissed(false);
      setSkillDismissed(false);
      setWorkstreamDismissed(false);
      setWorkflowPreflight((prev) => (prev === null ? prev : null));
      setWorkflowPreviewError((prev) => (prev === null ? prev : null));
    },
    [
      onDraftActivity,
      resetPromptHistoryNavigation,
      setInput,
      setComposerCursor,
      setMentionDismissed,
      setSlashDismissed,
      setMacroDismissed,
      setSkillDismissed,
      setWorkstreamDismissed,
    ],
  );
  useLayoutEffect(() => {
    const cursorPos = pendingHistoryCursorRef.current;
    if (cursorPos === null) return;
    pendingHistoryCursorRef.current = null;
    const el = composerInputRef.current;
    if (!el) return;
    try {
      el.setSelectionRange(cursorPos, cursorPos);
    } catch {
      // ignore selection errors on non-selectable inputs
    }
  }, [input]);
  const isDesktopVoiceEnv = isTauriEnv();
  const [remoteVoiceEnabled, setRemoteVoiceEnabled] = useState(false);
  const voiceSupported = isDesktopVoiceEnv || remoteVoiceEnabled;
  const voicePrewarmedRef = useRef(false);
  const voiceInputRef = useRef<VoiceInputHandle>(null);
  const [voiceState, setVoiceState] = useState<VoiceInputState>({
    phase: "idle",
    levels: [],
    durationMs: 0,
    downloadPercent: 0,
    committedText: "",
    tentativeText: "",
    streaming: false,
  });
  const isVoiceActive = voiceState.phase !== "idle";
  const showLiveTranscriptPreview =
    !isInactiveTile &&
    (voiceState.phase === "recording" ||
      (voiceState.phase === "transcribing" &&
        (voiceState.committedText.trim().length > 0 ||
          voiceState.tentativeText.trim().length > 0)));

  // Unlock voice dictation on Mobile/Web PWA when browser microphone capture
  // is available and the connected backend exposes voice support.
  useEffect(() => {
    if (isDesktopVoiceEnv) return;
    if (!hasBrowserMicrophoneSupport()) {
      setRemoteVoiceEnabled(false);
      return;
    }
    let active = true;
    void getVoiceStatus()
      .then((status) => {
        if (!active) return;
        setRemoteVoiceEnabled(Boolean(status && status.modelId));
      })
      .catch(() => {
        if (!active) return;
        setRemoteVoiceEnabled(false);
      });
    return () => {
      active = false;
    };
  }, [isDesktopVoiceEnv]);

  // Preload the local Parakeet model only when the user opted in via Voice
  // Settings (installed-only on backend; never downloads or touches the mic).
  useEffect(() => {
    if (!activeSettings.voicePrewarmModel) return;
    if (!isDesktopVoiceEnv || !voiceSupported || isInactiveTile) return;
    if (voicePrewarmedRef.current) return;
    voicePrewarmedRef.current = true;
    void voicePrewarm().catch(() => {});
  }, [
    activeSettings.voicePrewarmModel,
    isDesktopVoiceEnv,
    voiceSupported,
    isInactiveTile,
  ]);

  const fileItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [attachments, setAttachmentsState] = useState<PromptAttachment[]>(() =>
    getSessionDraftAttachments(session.id),
  );
  const setAttachments = useCallback(
    (
      next:
        | PromptAttachment[]
        | ((prev: PromptAttachment[]) => PromptAttachment[]),
    ) => {
      setAttachmentsState((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        setSessionDraftAttachments(sessionIdRef.current, resolved);
        return resolved;
      });
    },
    [],
  );
  const [browserComments, setBrowserComments] = useState<
    BrowserElementComment[]
  >([]);
  const [viewingComments, setViewingComments] = useState<{
    comments: BrowserElementComment[];
    editable?: boolean;
  } | null>(null);
  const [diffComments, setDiffComments] = useState<DiffLineComment[]>([]);
  const [viewingDiffComments, setViewingDiffComments] = useState<{
    comments: DiffLineComment[];
    editable?: boolean;
  } | null>(null);
  useEffect(() => {
    if (!viewingDiffComments) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setViewingDiffComments(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewingDiffComments]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [previewImage, setPreviewImage] = useState<{
    src: string;
    alt: string;
  } | null>(null);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const [forkingMessageId, setForkingMessageId] = useState<string | null>(null);
  const [highlightedMessageId, setHighlightedMessageId] = useState<
    string | null
  >(null);
  const lastScrolledTokenRef = useRef<number>(0);

  const handleForkFromMessage = useCallback(
    async (messageId: string) => {
      if (isReadOnlyChildSession || forkingMessageId) return;
      setForkingMessageId(messageId);
      try {
        const result = await forkSession(session.id, messageId);
        onSessionForked?.(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setComposerNotice({ message: `Failed to fork session: ${msg}` });
      } finally {
        setForkingMessageId((curr) => (curr === messageId ? null : curr));
      }
    },
    [forkingMessageId, isReadOnlyChildSession, onSessionForked, session.id],
  );
  const [rememberedMessageId, setRememberedMessageId] = useState<string | null>(
    null,
  );
  const [rememberingMessageId, setRememberingMessageId] = useState<
    string | null
  >(null);
  const rememberingMessageIdRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const autoLoginTriggeredRef = useRef<string | null>(null);
  const [acpLogs, setAcpLogs] = useState<AcpLogEntry[]>([]);
  const [consoleEntries, setConsoleEntries] = useState<AcpConsoleEntry[]>([]);
  const initialSidePanelState = getSessionSidePanelState(session.id);
  const sidePanelSessionIdRef = useRef(session.id);
  const [showSidePanel, setShowSidePanel] = useState(
    () => initialSidePanelState?.showSidePanel ?? false,
  );
  const [isResizingSidePanel, setIsResizingSidePanel] = useState(false);
  const sidePanelPresence = useAnimatedPresence(showSidePanel, 400);
  const [sidePanelWidth, setSidePanelWidth] = useState<number>(() => {
    if (typeof window === "undefined") return 420;
    const saved = Number(localStorage.getItem("helix_side_panel_width"));
    return Number.isFinite(saved) && saved >= 300 && saved <= 960 ? saved : 420;
  });
  const [openSidePanelTabs, setOpenSidePanelTabs] = useState<SidePanelTabId[]>(
    () => initialSidePanelState?.openSidePanelTabs ?? [],
  );
  const [sidePanelTab, setSidePanelTab] = useState<
    SidePanelTabId | "launcher"
  >(() => initialSidePanelState?.sidePanelTab ?? "launcher");
  reviewPanelActiveRef.current = showSidePanel && sidePanelTab === "changes";
  const historyOverlayEnabled = isVisible && !isPlanningDrawer;
  useHistoryOverlay(
    `session:${session.id}:captain-workstreams`,
    isCaptainSession && !isPlanningDrawer && showCaptainWorkstreams,
    () => setShowCaptainWorkstreams(false),
    { enabled: historyOverlayEnabled },
  );
  useHistoryOverlay(
    `session:${session.id}:side-panel`,
    showSidePanel,
    () => setShowSidePanel(false),
    { enabled: historyOverlayEnabled },
  );
  useHistoryOverlay(
    `session:${session.id}:teamwork-drawer`,
    showTeamworkDrawer && Boolean(activeTeamworkRun),
    () => setShowTeamworkDrawer(false),
    { enabled: historyOverlayEnabled },
  );
  useHistoryOverlay(
    `session:${session.id}:captain-plan-drawer`,
    isCaptainSession && !isPlanningDrawer && showCaptainPlanDrawer,
    () => setShowCaptainPlanDrawer(false),
    { enabled: historyOverlayEnabled },
  );
  useHistoryOverlay(
    `session:${session.id}:delegate-modal`,
    showDelegateModal,
    () => setShowDelegateModal(false),
    { enabled: historyOverlayEnabled },
  );
  useHistoryOverlay(
    `session:${session.id}:team-preset-modal`,
    Boolean(teamPresetModalState),
    () => setTeamPresetModalState(null),
    { enabled: historyOverlayEnabled },
  );
  useHistoryOverlay(
    `session:${session.id}:context-transfer-modal`,
    Boolean(contextTransferRequest),
    () => setContextTransferRequest(null),
    { enabled: historyOverlayEnabled },
  );
  useHistoryOverlay(
    `session:${session.id}:worktree-trust-modal`,
    trustModalOpen,
    () => setTrustModalOpen(false),
    { enabled: historyOverlayEnabled },
  );
  useHistoryOverlay(
    `session:${session.id}:checkpoint-restore-modal`,
    !isReadOnlyChildSession && Boolean(restoringCheckpoint),
    () => setRestoringCheckpoint(null),
    { enabled: historyOverlayEnabled },
  );
  const isCaptainLogPanelOpen =
    isCaptainSession && showSidePanel && sidePanelTab === "captain-log";
  captainLogOpenRef.current = isCaptainLogPanelOpen;
  useEffect(() => {
    if (isCaptainLogPanelOpen) {
      setCaptainLiveTraces([...captainLiveTracesRef.current]);
      void refreshCaptainInternalLog();
    } else {
      // Release persisted internal log entries from renderer RAM when panel closes
      captainInternalLogRequestSeqRef.current += 1;
      setCaptainInternalMessages([]);
      setCaptainInternalLogHasMore(false);
      setCaptainInternalLogTotalCount(null);
      setCaptainInternalLogLoading(false);
      setCaptainInternalLogLoadingMore(false);
      captainInternalLogCursorRef.current = {
        beforeCreatedAt: null,
        beforeId: null,
      };
    }
  }, [isCaptainLogPanelOpen, refreshCaptainInternalLog]);
  useEffect(() => {
    if (sidePanelSessionIdRef.current !== session.id) return;
    setSessionSidePanelState(session.id, {
      showSidePanel,
      openSidePanelTabs,
      sidePanelTab,
    });
  }, [session.id, showSidePanel, openSidePanelTabs, sidePanelTab]);
  const openSidePanelTab = useCallback((tab: SidePanelTabId) => {
    if (tab === "files") {
      setHasOpenedFilesView(true);
    } else if (tab === "terminal") {
      setHasOpenedTerminalPanel(true);
    } else if (tab === "screen") {
      setHasOpenedScreenPanel(true);
    }
    setOpenSidePanelTabs((prev) =>
      prev.includes(tab) ? prev : [...prev, tab],
    );
    setSidePanelTab(tab);
    setShowSidePanel(true);
  }, []);

  useEffect(() => {
    if (isVisible && showSidePanel && sidePanelTab === "browser") {
      notifyNativeBrowserLayoutChanged({ animateMs: 420, force: true });
    }
  }, [isVisible, showSidePanel, sidePanelTab]);

  useEffect(() => {
    if (!showSidePanel || (sidePanelTab !== "log" && sidePanelTab !== "console")) {
      return;
    }
    let cancelled = false;
    void Promise.resolve(getSessionLiveState?.(session.id))
      .then((live) => {
        if (cancelled || !live) return;
        if (live.consoleEntries && live.consoleEntries.length > 0) {
          setConsoleEntries((prev) =>
            prev.length === 0 || live.consoleEntries!.length > prev.length
              ? normalizeConsoleEntries(live.consoleEntries!)
              : prev,
          );
        }
        if (live.acpLogs && live.acpLogs.length > 0) {
          setAcpLogs((prev) =>
            prev.length === 0 || live.acpLogs!.length > prev.length
              ? normalizeAcpLogEntries(live.acpLogs!)
              : prev,
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session.id, showSidePanel, sidePanelTab]);
  const closeSidePanelTab = (tab: SidePanelTabId) => {
    if (tab === "browser") {
      closeNativeBrowserForSession(session.id);
    }
    setOpenSidePanelTabs((prev) => {
      const idx = prev.indexOf(tab);
      const next = prev.filter((t) => t !== tab);
      if (next.length === 0 && (inDrawer || isSimpleMode)) {
        setSidePanelTab("launcher");
        setShowSidePanel(false);
      } else if (sidePanelTab === tab) {
        const fallback = next[Math.max(0, idx - 1)] ?? "launcher";
        setSidePanelTab(fallback);
      }
      return next;
    });
  };
  const openWorkspaceFile = useCallback(
    (
      filePath: string,
      range?: { startLine: number; endLine?: number },
    ) => {
      setWorkspaceFileRequest({
        path: filePath,
        startLine: range?.startLine,
        endLine: range?.endLine,
        nonce: Date.now(),
      });
      openSidePanelTab("files");
    },
    [openSidePanelTab],
  );
  const [browserState, setBrowserState] = useState<BrowserState>({
    url: "",
    title: "",
    screenshotBase64: null,
    elements: [],
    logs: [],
    isOpen: false,
    headless: true,
  });
  const [selectedSubagentId, setSelectedSubagentId] = useState<string | null>(
    null,
  );
  const [showSubagentPopover, setShowSubagentPopover] = useState(false);
  const [focusedDiffPath, setFocusedDiffPath] = useState<string | null>(null);
  const [focusedDiffRequestId, setFocusedDiffRequestId] = useState(0);

  const sessionControlHandleRef = useRef<SessionControlHandle | null>(null);
  sessionControlHandleRef.current = {
    getSidePanelState: () => ({
      sessionId: session.id,
      open: showSidePanel,
      activeTab: sidePanelTab,
      openTabs: [...openSidePanelTabs],
      width: sidePanelWidth,
    }),
    setSidePanel: ({ open, toggle, tab, closeTab, width }) => {
      let nextOpenTabs = [...openSidePanelTabs];
      let nextActiveTab: SidePanelTabId | "launcher" = sidePanelTab;
      let nextOpen = showSidePanel;
      let nextWidth = sidePanelWidth;

      if (width !== undefined) {
        nextWidth = width;
        setSidePanelWidth(width);
        try {
          localStorage.setItem("helix_side_panel_width", String(width));
        } catch {
          // ignore storage errors
        }
      }

      if (closeTab !== undefined) {
        if (closeTab === "browser") {
          closeNativeBrowserForSession(session.id);
        }
        const idx = nextOpenTabs.indexOf(closeTab);
        nextOpenTabs = nextOpenTabs.filter((t) => t !== closeTab);
        if (nextActiveTab === closeTab) {
          nextActiveTab = nextOpenTabs[Math.max(0, idx - 1)] ?? "launcher";
        }
        setOpenSidePanelTabs(nextOpenTabs);
        setSidePanelTab(nextActiveTab);
      }

      if (tab !== undefined) {
        if (tab === "files") {
          setHasOpenedFilesView(true);
        } else if (tab === "terminal") {
          setHasOpenedTerminalPanel(true);
        } else if (tab === "screen") {
          setHasOpenedScreenPanel(true);
        }
        if (tab !== "launcher" && !nextOpenTabs.includes(tab)) {
          nextOpenTabs = [...nextOpenTabs, tab];
          setOpenSidePanelTabs(nextOpenTabs);
        }
        nextActiveTab = tab;
        setSidePanelTab(nextActiveTab);
        if (open === undefined && toggle !== true) {
          nextOpen = true;
          setShowSidePanel(true);
        }
      }

      if (open !== undefined) {
        nextOpen = open;
        setShowSidePanel(open);
      } else if (toggle === true) {
        nextOpen = !nextOpen;
        setShowSidePanel(nextOpen);
      }

      return {
        sessionId: session.id,
        open: nextOpen,
        activeTab: nextActiveTab,
        openTabs: nextOpenTabs,
        width: nextWidth,
      };
    },
    openFile: async ({ path, startLine, endLine }) => {
      try {
        await readSessionWorkspaceFile(session.id, path);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new AppControlActionError(
          "NOT_FOUND",
          `File '${path}' could not be opened: ${detail}`,
        );
      }
      openWorkspaceFile(
        path,
        startLine !== undefined ? { startLine, endLine } : undefined,
      );
      return {
        sessionId: session.id,
        path,
        ...(startLine !== undefined ? { startLine } : {}),
        ...(endLine !== undefined ? { endLine } : {}),
      };
    },
    openDiff: ({ path }) => {
      openSidePanelTab("changes");
      if (path !== undefined) {
        setFocusedDiffPath(path);
        setFocusedDiffRequestId((n) => n + 1);
      }
      return {
        sessionId: session.id,
        ...(path !== undefined ? { path } : {}),
      };
    },
    setTeamworkView: ({ drawerOpen, drawerTab, canvasTab }) => {
      const nextDrawerOpen =
        drawerOpen !== undefined ? drawerOpen : showTeamworkDrawer;
      const nextDrawerTab =
        drawerTab !== undefined ? drawerTab : teamworkDrawerTab;
      const nextCanvasTab =
        canvasTab !== undefined ? canvasTab : teamworkCanvasTab;
      if (drawerOpen !== undefined) setShowTeamworkDrawer(drawerOpen);
      if (drawerTab !== undefined) setTeamworkDrawerTab(drawerTab);
      if (canvasTab !== undefined) setTeamworkCanvasTab(canvasTab);
      return {
        sessionId: session.id,
        drawerOpen: nextDrawerOpen,
        drawerTab: nextDrawerTab,
        canvasTab: nextCanvasTab,
      };
    },
  };

  useEffect(() => {
    if (!onRegisterControlHandle) return;
    const proxyHandle: SessionControlHandle = {
      getSidePanelState: () => sessionControlHandleRef.current!.getSidePanelState(),
      setSidePanel: (params) => sessionControlHandleRef.current!.setSidePanel(params),
      openFile: (params) => sessionControlHandleRef.current!.openFile(params),
      openDiff: (params) => sessionControlHandleRef.current!.openDiff(params),
      setTeamworkView: (params) =>
        sessionControlHandleRef.current!.setTeamworkView(params),
    };
    return onRegisterControlHandle(session.id, proxyHandle);
  }, [session.id, onRegisterControlHandle]);
  const [expandedChangeCards, setExpandedChangeCards] = useState<
    Record<string, boolean>
  >({});
  const bottomRef = useRef<HTMLDivElement>(null);
  const INITIAL_VISIBLE_MESSAGES = 80;
  const savedScrollOnInit = getSessionScrollState(session.id);
  const isNearBottomRef = useRef(savedScrollOnInit?.isNearBottom ?? true);
  const hasInitialScrolledRef = useRef(false);
  const pendingForceScrollToBottomRef = useRef(false);
  // Follow is only re-enabled by reaching the true bottom (small epsilon) or
  // an explicit force-to-bottom action; the 96px "near bottom" threshold is
  // ignored while userPausedFollowRef is set.
  const userPausedFollowRef = useRef(false);
  const pointerInteractingRef = useRef(false);
  const touchStartYRef = useRef<number | null>(null);
  const lastKnownScrollTopRef = useRef(0);
  const interactionStartScrollTopRef = useRef(0);
  const interactionMovedTowardBottomRef = useRef(false);
  const interactionStartedPausedRef = useRef(false);
  const autoScrollChatRef = useRef(activeSettings.autoScrollChat);
  autoScrollChatRef.current = activeSettings.autoScrollChat;
  const SCROLL_BOTTOM_EPSILON_PX = 8;
  const SCROLL_UP_DETECT_PX = 2;
  const pendingScrollRestoreRef = useRef<number | null>(
    savedScrollOnInit && !savedScrollOnInit.isNearBottom
      ? savedScrollOnInit.scrollTop
      : null,
  );
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [visibleMessageCount, setVisibleMessageCount] = useState(
    savedScrollOnInit && !savedScrollOnInit.isNearBottom
      ? Math.max(
          INITIAL_VISIBLE_MESSAGES,
          savedScrollOnInit.visibleMessageCount ?? 0,
        )
      : INITIAL_VISIBLE_MESSAGES,
  );
  const visibleMessageCountRef = useRef(visibleMessageCount);
  visibleMessageCountRef.current = visibleMessageCount;

  const lastPinnedScrollHeightRef = useRef(-1);
  const scrollToBottomInstant = useCallback(() => {
    const el = messagesContainerRef.current;
    if (el && el.scrollHeight > el.clientHeight) {
      const heightChanged =
        el.scrollHeight !== lastPinnedScrollHeightRef.current;
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      // Skip redundant writes while already pinned to the bottom so 60 Hz
      // streaming commits that don't change layout don't thrash scrollTop or
      // emit extra scroll events. A height change means the bottom moved.
      if (heightChanged || distance > 0.5) {
        el.scrollTop = el.scrollHeight;
      }
      lastPinnedScrollHeightRef.current = el.scrollHeight;
    } else {
      lastPinnedScrollHeightRef.current = -1;
      bottomRef.current?.scrollIntoView({ behavior: "auto" });
    }
    if (el) {
      lastKnownScrollTopRef.current = el.scrollTop;
    }
  }, []);

  const pauseFollowForUser = useCallback(() => {
    // When auto-follow is disabled, keep the legacy behavior untouched.
    if (!autoScrollChatRef.current) return;
    userPausedFollowRef.current = true;
    isNearBottomRef.current = false;
    const el = messagesContainerRef.current;
    if (el && hasScrollOverflow(el)) {
      setShowJumpToLatest(true);
    }
  }, []);

  const clearUserFollowPause = useCallback(() => {
    userPausedFollowRef.current = false;
    pointerInteractingRef.current = false;
    touchStartYRef.current = null;
    interactionMovedTowardBottomRef.current = false;
    interactionStartedPausedRef.current = false;
  }, []);

  const openTeamworkDagView = useCallback(() => {
    setTeamworkCanvasTab("dag");
    if (showTeamworkDrawer && teamworkDrawerTab === "board") {
      if (teamworkTasks.some((t) => Boolean(t.worker_session_id))) {
        setTeamworkDrawerTab("workers");
      } else {
        setShowTeamworkDrawer(false);
      }
    }
  }, [showTeamworkDrawer, teamworkDrawerTab, teamworkTasks]);

  const handleJumpToLatest = useCallback(() => {
    pendingScrollRestoreRef.current = null;
    clearUserFollowPause();
    isNearBottomRef.current = true;
    setShowJumpToLatest(false);
    setHasUnreadBelow(false);
    const el = messagesContainerRef.current;
    setSessionScrollState(sessionIdRef.current, {
      scrollTop: el?.scrollHeight ?? 0,
      isNearBottom: true,
      visibleMessageCount: visibleMessageCountRef.current,
    });
    if (el && typeof el.scrollTo === "function" && el.scrollHeight > el.clientHeight) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      lastKnownScrollTopRef.current = el.scrollTop;
    } else if (el && el.scrollHeight > el.clientHeight) {
      el.scrollTop = el.scrollHeight;
      lastKnownScrollTopRef.current = el.scrollTop;
    } else {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
      if (el) {
        lastKnownScrollTopRef.current = el.scrollTop;
      }
    }
  }, [clearUserFollowPause]);

  const handleMessagesScroll = useCallback(() => {
    setSelectionAction(null);
    const el = messagesContainerRef.current;
    if (!el) return;
    pendingScrollRestoreRef.current = null;
    const previousScrollTop = lastKnownScrollTopRef.current;
    lastKnownScrollTopRef.current = el.scrollTop;
    const movedTowardBottom = el.scrollTop > previousScrollTop;
    const atBottom =
      distanceFromBottom(el) <= SCROLL_BOTTOM_EPSILON_PX;
    const interacting = pointerInteractingRef.current;
    if (
      autoScrollChatRef.current &&
      interacting &&
      el.scrollTop !== previousScrollTop
    ) {
      interactionMovedTowardBottomRef.current = movedTowardBottom;
    }
    if (autoScrollChatRef.current && userPausedFollowRef.current) {
      // Only a downward move that lands at the true bottom resumes follow,
      // and never while a drag/touch interaction is still active (it may be
      // passing through the bottom on its way somewhere else).
      if (atBottom && movedTowardBottom && !interacting) {
        userPausedFollowRef.current = false;
        isNearBottomRef.current = true;
        interactionMovedTowardBottomRef.current = false;
      } else {
        isNearBottomRef.current = false;
      }
    } else {
      isNearBottomRef.current = isElementNearBottom(el);
    }
    const nearBottom = isNearBottomRef.current;
    const hasOverflow = hasScrollOverflow(el);
    setShowJumpToLatest(!nearBottom && hasOverflow);
    if (nearBottom) {
      setHasUnreadBelow(false);
    }
    setSessionScrollState(sessionIdRef.current, {
      scrollTop: el.scrollTop,
      isNearBottom: nearBottom,
      visibleMessageCount: visibleMessageCountRef.current,
    });
  }, []);

  const handleTranscriptWheel = useCallback(
    (e: ReactWheelEvent<HTMLDivElement>) => {
      // Ignore zoom gestures and horizontal-dominant trackpad scrolls.
      if (e.ctrlKey || e.metaKey) return;
      if (e.deltaY >= 0) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const el = messagesContainerRef.current;
      if (!el || el.scrollTop <= 0) return;
      pauseFollowForUser();
    },
    [pauseFollowForUser],
  );

  const handleTranscriptPointerDown = useCallback(() => {
    pointerInteractingRef.current = true;
    interactionStartedPausedRef.current = userPausedFollowRef.current;
    interactionMovedTowardBottomRef.current = false;
    interactionStartScrollTopRef.current =
      messagesContainerRef.current?.scrollTop ?? 0;
  }, []);

  const handleTranscriptTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      pointerInteractingRef.current = true;
      interactionStartedPausedRef.current = userPausedFollowRef.current;
      interactionMovedTowardBottomRef.current = false;
      interactionStartScrollTopRef.current =
        messagesContainerRef.current?.scrollTop ?? 0;
      const touch = e.touches[0];
      touchStartYRef.current = touch ? touch.clientY : null;
    },
    [],
  );

  const handleTranscriptTouchMove = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      if (!pointerInteractingRef.current) {
        interactionStartedPausedRef.current = userPausedFollowRef.current;
        interactionMovedTowardBottomRef.current = false;
        interactionStartScrollTopRef.current =
          messagesContainerRef.current?.scrollTop ?? 0;
      }
      pointerInteractingRef.current = true;
      const startY = touchStartYRef.current;
      const touch = e.touches[0];
      const movedVertically =
        startY !== null &&
        touch != null &&
        Math.abs(touch.clientY - startY) >= SCROLL_UP_DETECT_PX;
      const el = messagesContainerRef.current;
      const scrolledUp =
        el != null &&
        el.scrollTop < lastKnownScrollTopRef.current - SCROLL_UP_DETECT_PX;
      if (movedVertically || scrolledUp) {
        pauseFollowForUser();
      }
    },
    [pauseFollowForUser],
  );

  const endPointerInteraction = useCallback(() => {
    if (!pointerInteractingRef.current && touchStartYRef.current === null) {
      return;
    }
    pointerInteractingRef.current = false;
    touchStartYRef.current = null;
    const el = messagesContainerRef.current;
    if (!el) return;
    lastKnownScrollTopRef.current = el.scrollTop;
    const wasUserPaused = userPausedFollowRef.current;
    const pausePreExisted = interactionStartedPausedRef.current;
    const startedTop = interactionStartScrollTopRef.current;
    const movedTowardBottom =
      interactionMovedTowardBottomRef.current || el.scrollTop > startedTop;
    const movedAwayFromStart = el.scrollTop < startedTop;
    interactionMovedTowardBottomRef.current = false;
    interactionStartedPausedRef.current = false;
    if (!autoScrollChatRef.current) {
      isNearBottomRef.current = isElementNearBottom(el);
      return;
    }
    const atBottom = distanceFromBottom(el) <= SCROLL_BOTTOM_EPSILON_PX;
    if (wasUserPaused) {
      // An interaction-created pause (thumb/track click, touch jitter) resumes
      // on release unless the interaction actually moved the viewport upward
      // away from where it started. A pause that predated the interaction
      // still requires a downward move into the true bottom to clear.
      const shouldResume = pausePreExisted
        ? atBottom && movedTowardBottom
        : !movedAwayFromStart;
      if (shouldResume) {
        userPausedFollowRef.current = false;
        const nearBottom = isElementNearBottom(el);
        isNearBottomRef.current = nearBottom;
        setShowJumpToLatest(!nearBottom && hasScrollOverflow(el));
        if (nearBottom) {
          setHasUnreadBelow(false);
        }
      } else {
        isNearBottomRef.current = false;
        setShowJumpToLatest(hasScrollOverflow(el));
      }
      return;
    }
    const nearBottom = isElementNearBottom(el);
    isNearBottomRef.current = nearBottom;
    if (nearBottom) {
      setShowJumpToLatest(false);
      setHasUnreadBelow(false);
    } else {
      setShowJumpToLatest(hasScrollOverflow(el));
    }
  }, []);

  const handleScrollbarInteractStart = useCallback(() => {
    pointerInteractingRef.current = true;
    interactionStartedPausedRef.current = userPausedFollowRef.current;
    interactionMovedTowardBottomRef.current = false;
    interactionStartScrollTopRef.current =
      messagesContainerRef.current?.scrollTop ?? 0;
    pauseFollowForUser();
  }, [pauseFollowForUser]);

  const handleScrollbarInteractEnd = useCallback(() => {
    endPointerInteraction();
  }, [endPointerInteraction]);

  useEffect(() => {
    const handlePointerEnd = () => {
      endPointerInteraction();
    };
    window.addEventListener("pointerup", handlePointerEnd);
    window.addEventListener("pointercancel", handlePointerEnd);
    window.addEventListener("touchend", handlePointerEnd);
    window.addEventListener("touchcancel", handlePointerEnd);
    window.addEventListener("blur", handlePointerEnd);
    return () => {
      window.removeEventListener("pointerup", handlePointerEnd);
      window.removeEventListener("pointercancel", handlePointerEnd);
      window.removeEventListener("touchend", handlePointerEnd);
      window.removeEventListener("touchcancel", handlePointerEnd);
      window.removeEventListener("blur", handlePointerEnd);
    };
  }, [endPointerInteraction]);

  useEffect(() => {
    if (activeSettings.autoScrollChat) return;
    userPausedFollowRef.current = false;
    const el = messagesContainerRef.current;
    if (!el) return;
    const nearBottom = isElementNearBottom(el);
    isNearBottomRef.current = nearBottom;
    setShowJumpToLatest(!nearBottom && hasScrollOverflow(el));
    if (nearBottom) {
      setHasUnreadBelow(false);
    }
  }, [activeSettings.autoScrollChat]);

  const messagesContainerRef = useRef<HTMLDivElement>(null);

  const [messagesLoadedForSessionId, setMessagesLoadedForSessionId] = useState<
    string | null
  >(null);
  const highlightClearTimerRef = useRef<number | null>(null);
  const suppressedAutoScrollForTokenRef = useRef<number | null>(null);
  const onScrollToMessageHandledRef = useRef(onScrollToMessageHandled);
  onScrollToMessageHandledRef.current = onScrollToMessageHandled;

  const [internalScrollTarget, setInternalScrollTarget] = useState<{
    messageId: string;
    token: number;
  } | null>(null);
  const internalScrollTokenRef = useRef(0);
  const lastHandledInternalScrollTokenRef = useRef(0);

  const scrollToMessageInTimeline = useCallback((targetMessageId: string) => {
    if (!targetMessageId) return;
    internalScrollTokenRef.current += 1;
    setInternalScrollTarget({
      messageId: targetMessageId,
      token: internalScrollTokenRef.current,
    });
  }, []);

  const findScrollTargetIndex = useCallback(
    (
      timeline: Message[],
      targetMsgId?: string | null,
      targetNotifId?: string | null,
    ): number => {
      if (targetMsgId) {
        const byMsgId = timeline.findIndex((m) => m.id === targetMsgId);
        if (byMsgId !== -1) return byMsgId;
      }
      if (targetNotifId) {
        return timeline.findIndex(
          (m) =>
            parseCaptainMessageMetadata(m.metadata_json)?.notificationId ===
            targetNotifId,
        );
      }
      return -1;
    },
    [],
  );

  const focusAndHighlightMessageElement = useCallback(
    (resolvedMessageId: string, fallbackNotificationId?: string | null) => {
      const container = messagesContainerRef.current ?? document;
      const escapeAttr = (val: string) =>
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(val)
          : val.replace(/"/g, '\\"');
      let el = container.querySelector<HTMLElement>(
        `[data-message-id="${escapeAttr(resolvedMessageId)}"]`,
      );
      if (!el && fallbackNotificationId) {
        el = container.querySelector<HTMLElement>(
          `[data-notification-id="${escapeAttr(fallbackNotificationId)}"]`,
        );
      }
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      setHighlightedMessageId(resolvedMessageId);
      if (highlightClearTimerRef.current !== null) {
        window.clearTimeout(highlightClearTimerRef.current);
      }
      highlightClearTimerRef.current = window.setTimeout(() => {
        highlightClearTimerRef.current = null;
        setHighlightedMessageId((curr) =>
          curr === resolvedMessageId ? null : curr,
        );
      }, 2000);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (highlightClearTimerRef.current !== null) {
        window.clearTimeout(highlightClearTimerRef.current);
        highlightClearTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if ((!scrollToMessageId && !scrollToNotificationId) || scrollToMessageToken === 0) {
      return;
    }
    if (lastScrolledTokenRef.current === scrollToMessageToken) return;

    const timelineMessages = buildTimelineMessagesWithTeamworkPrompt(
      messages,
      activeTeamworkRun,
    );
    const targetIdx = findScrollTargetIndex(
      timelineMessages,
      scrollToMessageId,
      scrollToNotificationId,
    );
    if (targetIdx === -1) {
      if (messagesLoadedForSessionId !== session.id) {
        // Wait for the current session's messages to finish loading before concluding the target is absent.
        return;
      }
      // Target message does not exist in this session: mark handled so we don't wedge scroll-to-bottom.
      lastScrolledTokenRef.current = scrollToMessageToken;
      if (suppressedAutoScrollForTokenRef.current === scrollToMessageToken) {
        suppressedAutoScrollForTokenRef.current = null;
        const savedScroll = getSessionScrollState(session.id);
        isNearBottomRef.current = savedScroll?.isNearBottom ?? true;
        userPausedFollowRef.current =
          activeSettings.autoScrollChat && !isNearBottomRef.current;
        lastKnownScrollTopRef.current = messagesContainerRef.current?.scrollTop ?? 0;
        if (activeSettings.autoScrollChat && isNearBottomRef.current) {
          scrollToBottomInstant();
        }
      }
      onScrollToMessageHandledRef.current?.(scrollToMessageToken);
      return;
    }

    const resolvedMsg = timelineMessages[targetIdx];
    const resolvedMessageId = resolvedMsg.id;

    // Prevent initial/streaming auto-scroll-to-bottom from overriding the jump.
    hasInitialScrolledRef.current = true;
    isNearBottomRef.current = false;
    userPausedFollowRef.current = activeSettings.autoScrollChat;
    pointerInteractingRef.current = false;
    touchStartYRef.current = null;
    pendingScrollRestoreRef.current = null;
    pendingForceScrollToBottomRef.current = false;
    suppressedAutoScrollForTokenRef.current = null;

    // Expand the windowed chat slice if the target message is older than the currently mounted slice.
    const requiredVisibleCount = timelineMessages.length - targetIdx;
    if (requiredVisibleCount > visibleMessageCount) {
      setVisibleMessageCount(Math.max(requiredVisibleCount + 10, visibleMessageCount));
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      if (lastScrolledTokenRef.current === scrollToMessageToken) return;
      lastScrolledTokenRef.current = scrollToMessageToken;
      focusAndHighlightMessageElement(resolvedMessageId, scrollToNotificationId);
      onScrollToMessageHandledRef.current?.(scrollToMessageToken);
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [
    session.id,
    messagesLoadedForSessionId,
    scrollToMessageId,
    scrollToNotificationId,
    scrollToMessageToken,
    messages,
    activeTeamworkRun,
    visibleMessageCount,
    activeSettings.autoScrollChat,
    scrollToBottomInstant,
    findScrollTargetIndex,
    focusAndHighlightMessageElement,
  ]);

  useEffect(() => {
    if (!internalScrollTarget) return;
    if (lastHandledInternalScrollTokenRef.current === internalScrollTarget.token) {
      return;
    }

    const timelineMessages = buildTimelineMessagesWithTeamworkPrompt(
      messages,
      activeTeamworkRun,
    );
    const targetIdx = findScrollTargetIndex(
      timelineMessages,
      internalScrollTarget.messageId,
    );
    if (targetIdx === -1) {
      lastHandledInternalScrollTokenRef.current = internalScrollTarget.token;
      return;
    }

    const resolvedMessageId = timelineMessages[targetIdx].id;

    hasInitialScrolledRef.current = true;
    isNearBottomRef.current = false;
    userPausedFollowRef.current = activeSettings.autoScrollChat;
    pointerInteractingRef.current = false;
    touchStartYRef.current = null;
    pendingScrollRestoreRef.current = null;
    pendingForceScrollToBottomRef.current = false;

    const requiredVisibleCount = timelineMessages.length - targetIdx;
    if (requiredVisibleCount > visibleMessageCount) {
      const nextVisibleCount = Math.max(
        requiredVisibleCount + 10,
        visibleMessageCount,
      );
      setVisibleMessageCount(nextVisibleCount);
      setSessionScrollState(sessionIdRef.current, {
        scrollTop: messagesContainerRef.current?.scrollTop ?? 0,
        isNearBottom: false,
        visibleMessageCount: nextVisibleCount,
      });
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      if (lastHandledInternalScrollTokenRef.current === internalScrollTarget.token) {
        return;
      }
      lastHandledInternalScrollTokenRef.current = internalScrollTarget.token;
      focusAndHighlightMessageElement(resolvedMessageId);
    });
    return () => {
      window.cancelAnimationFrame(frame);
    };
  }, [
    internalScrollTarget,
    messages,
    activeTeamworkRun,
    visibleMessageCount,
    findScrollTargetIndex,
    focusAndHighlightMessageElement,
  ]);
  const [selectionAction, setSelectionAction] = useState<{
    text: string;
    left: number;
    top: number;
  } | null>(null);
  const [quotedSnippets, setQuotedSnippets] = useState<string[]>([]);
  const hasComposerDraft = Boolean(
    input.trim() ||
      attachments.length > 0 ||
      quotedSnippets.length > 0 ||
      attachedMacros.length > 0 ||
      attachedSkill !== null ||
      attachedSlashCommand !== null ||
      attachedWorkstreams.length > 0 ||
      browserComments.length > 0 ||
      diffComments.length > 0,
  );
  const hasComposerContent = Boolean(
    input.trim() ||
      attachments.length > 0 ||
      quotedSnippets.length > 0 ||
      attachedMacros.length > 0 ||
      attachedSkill !== null ||
      attachedSlashCommand !== null ||
      browserComments.length > 0 ||
      diffComments.length > 0,
  );
  const showDockedWorkingBar = isLoading && !isReadOnlyChildSession;
  const isProjectTargetChipVisible = Boolean(
    isWorkspaceCaptain && targetedProject,
  );
  const hasWorkerDispatchDestination =
    isCaptainSession && isDraftDestinationValid(captainDispatchTarget);
  const captainDispatchSummary = useMemo(() => {
    if (
      !isCaptainSession ||
      !isDispatchOverrideActive(captainDispatchTarget) ||
      !activeCaptainDispatchOverride
    ) {
      return null;
    }
    if (isProjectTargetChipVisible && !hasWorkerDispatchDestination) {
      return null;
    }
    const overrideForChip = isProjectTargetChipVisible
      ? {
          ...activeCaptainDispatchOverride,
          projectId: null,
          projectName: null,
        }
      : activeCaptainDispatchOverride;
    return formatDispatchTargetSummary(overrideForChip, {
      local: t("captain:dispatchTarget.tabs.local"),
      remote: t("captain:dispatchTarget.tabs.remote"),
      cloudAcp: t("captain:dispatchTarget.tabs.cloudAcp"),
    });
  }, [
    isCaptainSession,
    captainDispatchTarget,
    activeCaptainDispatchOverride,
    isProjectTargetChipVisible,
    hasWorkerDispatchDestination,
    t,
  ]);
  const isTeamworkControlVisible = !(
    (!showFullControls && !isCaptainSession) ||
    isPlanningDrawer ||
    isPlanningSession
  );
  const isWorkflowActiveChipVisible = Boolean(
    isTeamworkControlVisible &&
      selectedWorkflow &&
      !isCaptainDispatchIncompatibleWithTeamwork,
  );
  const isTeamworkActiveChipVisible = Boolean(
    isTeamworkControlVisible &&
      teamworkEnabled &&
      !selectedWorkflow &&
      !isCaptainDispatchIncompatibleWithTeamwork,
  );
  const hasActiveComposerModifier = Boolean(
    isProjectTargetChipVisible ||
      captainDispatchSummary ||
      isTeamworkActiveChipVisible ||
      isWorkflowActiveChipVisible,
  );
  const isMobileCompactComposer =
    isMobileViewport &&
    !isInactiveTile &&
    !isMobileComposerExpanded &&
    !hasComposerDraft &&
    !hasActiveComposerModifier &&
    !isVoiceActive &&
    openMenu === null;
  const [pendingParentContext, setPendingParentContext] = useState<{
    title: string;
    context: string;
  } | null>(null);

  useEffect(() => {
    const onPrefillPrompt = (e: Event) => {
      const detail = (
        e as CustomEvent<{ sessionId?: string; prompt?: string }>
      ).detail;
      if (!detail || detail.sessionId !== session.id || !detail.prompt) return;
      setInput(detail.prompt);
      composerInputRef.current?.focus();
    };
    window.addEventListener("helix:session-prefill-prompt", onPrefillPrompt);
    return () => {
      window.removeEventListener(
        "helix:session-prefill-prompt",
        onPrefillPrompt,
      );
    };
  }, [session.id, setInput]);

  const handleFixFailingChecks = useCallback(
    async (prNumber?: number | null): Promise<string> => {
      if (!session.project_id) {
        throw new Error("This session is not linked to a project.");
      }
      const feedback = await getPullRequestCheckFeedback({
        projectId: session.project_id,
        number: prNumber ?? null,
        branch: session.worktree_branch ?? null,
        sessionId: session.id,
      });
      if (feedback.failingCount === 0 && feedback.failingChecks.length === 0) {
        return `No failing CI checks found on PR #${feedback.prNumber}.`;
      }
      const prompt = formatFailingChecksPrompt(feedback);
      setInput(prompt);
      composerInputRef.current?.focus();
      return `Loaded ${feedback.failingCount} failing ${feedback.failingCount === 1 ? "check" : "checks"} from PR #${feedback.prNumber} into composer.`;
    },
    [session.id, session.project_id, session.worktree_branch, setInput],
  );

  const handleAddressPrReviewComments = useCallback(
    async (prNumber?: number | null): Promise<string> => {
      if (!session.project_id) {
        throw new Error("This session is not linked to a project.");
      }
      const response = await getPullRequestReviewThreads({
        projectId: session.project_id,
        number: prNumber ?? null,
        branch: session.worktree_branch ?? null,
        sessionId: session.id,
      });
      if (response.unresolvedCount === 0 && response.threads.length === 0) {
        return `No unresolved PR review comments found on PR #${response.prNumber}.`;
      }
      const prompt = formatPrReviewThreadsPrompt(response);
      setInput(prompt);
      composerInputRef.current?.focus();
      return `Loaded ${response.unresolvedCount} unresolved review ${response.unresolvedCount === 1 ? "thread" : "threads"} from PR #${response.prNumber} into composer.`;
    },
    [session.id, session.project_id, session.worktree_branch, setInput],
  );

  useEffect(() => {
    setPerfContext(`chat:${session.id} (${session.title})`);
    let active = true;
    let liveStatsUpdated = false;
    backendPendingQueueActiveRef.current = false;
    backendDispatchedTurnRef.current = false;
    isLocalSendInFlightRef.current = false;
    setIsLocalSendInFlight(false);
    setLiveStateHydratedSessionId(null);
    setMessagesLoadedForSessionId(null);
    setActiveTeamworkRun(null);
    setTeamworkTasks((prev) => (prev.length === 0 ? prev : []));
    setTeamworkNotes((prev) => (prev.length === 0 ? prev : []));
    setTeamworkStats((prev) => (prev === null ? prev : null));
    setTeamworkArtifacts((prev) => (prev.length === 0 ? prev : []));
    const currentBackendId = resolveActiveBackendId();
    const nextMessagesKey = `${currentBackendId}::${session.id}`;
    if (initializedMessagesKeyRef.current !== nextMessagesKey) {
      initializedMessagesKeyRef.current = nextMessagesKey;
      const cached = getCachedSessionMessages(currentBackendId, session.id);
      if (cached) {
        lastCachedPersistedSigRef.current = computePersistedMessagesSignature(
          currentBackendId,
          session.id,
          cached.messages,
        );
        setMessages(cached.messages);
        setMessagesLoadState({
          sessionId: session.id,
          backendId: currentBackendId,
          status: "ready",
          error: null,
          fromCache: true,
        });
      } else {
        lastCachedPersistedSigRef.current = null;
        setMessages([]);
        setMessagesLoadState({
          sessionId: session.id,
          backendId: currentBackendId,
          status: "loading",
          error: null,
          fromCache: false,
        });
      }
    }
    suppressedAutoScrollForTokenRef.current = null;
    setInputState(getSessionDraft(session.id));
    setAttachmentsState(getSessionDraftAttachments(session.id));
    resetPromptHistoryNavigation();
    setError(null);
    setDiffComments([]);
    setResponseDurations({});
    setPlanEntries([]);
    setLiveSubagents([]);
    setLiveCompactions([]);
    setAcpLogs([]);
    setConsoleEntries([]);
    setSwarmMembers([]);
    const savedScroll = getSessionScrollState(session.id);
    isNearBottomRef.current = savedScroll?.isNearBottom ?? true;
    hasInitialScrolledRef.current = false;
    pendingForceScrollToBottomRef.current = false;
    userPausedFollowRef.current = false;
    pointerInteractingRef.current = false;
    touchStartYRef.current = null;
    lastKnownScrollTopRef.current = 0;
    pendingScrollRestoreRef.current =
      savedScroll && !savedScroll.isNearBottom ? savedScroll.scrollTop : null;
    setShowJumpToLatest(false);
    setHasUnreadBelow(false);
    setVisibleMessageCount(
      savedScroll && !savedScroll.isNearBottom
        ? Math.max(
            INITIAL_VISIBLE_MESSAGES,
            savedScroll.visibleMessageCount ?? 0,
          )
        : INITIAL_VISIBLE_MESSAGES,
    );

    const applyHydratedLiveState = (
      liveState: Awaited<ReturnType<typeof getSessionLiveState>> | undefined,
    ) => {
      if (!active) return;
      if (liveState?.consoleEntries && liveState.consoleEntries.length > 0) {
        setConsoleEntries(normalizeConsoleEntries(liveState.consoleEntries));
      }
      if (liveState?.acpLogs && liveState.acpLogs.length > 0) {
        setAcpLogs(normalizeAcpLogEntries(liveState.acpLogs));
      }
      if (liveState?.isRunning) {
        isLoadingRef.current = true;
        setIsLoading(true);
        setError(null);
        setStreamingThought(liveState.streamingThought ?? "");
        const hydratedTools = (liveState.toolCalls ?? []).map(capLiveToolCall);
        setToolCalls(hydratedTools);
        const hydratedRunningTool = hydratedTools.some((tc) =>
          ["pending", "in_progress", "running"].includes(tc.status.toLowerCase()),
        );
        setLiveActivityPhase(
          hydratedRunningTool
            ? "tool"
            : liveState.streamingText
              ? "responding"
              : liveState.streamingThought && hydratedTools.length === 0
                ? "thinking"
                : "working",
        );
        setPlanEntries(liveState.plan ?? []);
        setLiveSubagents(normalizeLiveSubagents(liveState.subagents ?? []));
        setLiveCompactions(liveState.compactions ?? []);
        setPendingPermissions(liveState.pendingPermissions ?? []);
        if (liveState.streamingText) {
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.id.startsWith("streaming-")) {
              return [
                ...prev.slice(0, -1),
                { ...last, content: liveState.streamingText },
              ];
            }
            if (
              last &&
              last.role === "assistant" &&
              last.content === liveState.streamingText
            ) {
              return prev;
            }
            return [
              ...prev,
              {
                id: "streaming-hydrated",
                session_id: session.id,
                role: "assistant",
                content: liveState.streamingText,
                created_at: new Date().toISOString(),
              },
            ];
          });
        }
      } else {
        if ((liveState?.pendingPermissions?.length ?? 0) > 0) {
          setPendingPermissions(liveState!.pendingPermissions!);
        } else if (!isLocalSendInFlightRef.current) {
          setPendingPermissions([]);
        }
        if (!isLocalSendInFlightRef.current && !backendDispatchedTurnRef.current) {
          isLoadingRef.current = false;
          setIsLoading(false);
          setStreamingThought("");
          setLiveActivityPhase("working");
          setToolCalls([]);
          setLiveSubagents([]);
          setLiveCompactions([]);
          setPlanEntries([]);
          setMessages((prev) =>
            prev.some((m) => m.id.startsWith("streaming-"))
              ? prev.filter((m) => !m.id.startsWith("streaming-"))
              : prev,
          );
        }
      }
    };
    applyHydratedLiveStateRef.current = applyHydratedLiveState;

    const hydratePendingMessages = async () => {
      try {
        const pendingState = await getPendingMessages?.(session.id);
        if (!active) return;
        if (isPendingQueueStateResponse(pendingState)) {
          backendPendingQueueActiveRef.current = true;
          applyBackendPendingQueueState(session.id, pendingState);
          const hydratedPriorityId = getPendingQueueState(session.id).priorityId;
          if (hydratedPriorityId) {
            armBackendSendNowWatchdogRef.current(session.id, hydratedPriorityId);
          } else {
            clearSendNowWatchdog();
          }
        }
      } catch {
        // Keep local fallback queue when backend RPC is unavailable
      }
    };

    const syncSessionState = async () => {
      try {
        await loadMessages({ preserveStreaming: true });
        await hydratePendingMessages();
        const runs = await listTeamworkRunsForSession?.(session.id);
        if (active && Array.isArray(runs) && runs.length > 0) {
          const latest = runs[0];
          const isTerminal =
            latest.status === "completed" ||
            latest.status === "failed" ||
            latest.status === "cancelled";
          setActiveTeamworkRun(latest);
          setTeamworkEnabled(!isTerminal);
          const snap = await getTeamworkRunSnapshot?.(latest.id);
          if (active && snap) {
            applyTeamworkSnapshot(snap, latest.id);
          }
        }
        const live = await getSessionLiveState?.(session.id);
        applyHydratedLiveState(live);
        if (active) {
          setLiveStateHydratedSessionId(session.id);
        }
      } catch {
        // ignore transient sync failures
      }
    };

    void Promise.all([
      loadMessages({ preserveStreaming: true })
        .then(() => {
          if (!active || sessionIdRef.current !== session.id) return;
          return getSessionLiveState?.(session.id)
            .then((live) => {
              if (
                live?.isRunning ||
                (live?.pendingPermissions?.length ?? 0) > 0 ||
                (live?.consoleEntries?.length ?? 0) > 0 ||
                (live?.acpLogs?.length ?? 0) > 0
              ) {
                applyHydratedLiveState(live);
              }
            })
            .catch(() => {});
        })
        .catch((err) => {
          if (!active || sessionIdRef.current !== session.id) return;
          const errMsg = formatMessagesLoadError(err);
          const backendId = resolveActiveBackendId();
          setMessagesLoadState((prev) => {
            if (
              prev.sessionId === session.id &&
              prev.backendId === backendId &&
              prev.status === "ready"
            ) {
              return prev;
            }
            return {
              sessionId: session.id,
              backendId,
              status: "error",
              error: errMsg,
              fromCache: false,
            };
          });
        }),
      hydratePendingMessages(),
    ]).finally(() => {
      if (active) {
        setLiveStateHydratedSessionId(session.id);
      }
    });
    loadAgents();
    setSessionStats(createEmptySessionStats());
    getSessionStats(session.id)
      .then((stats) => {
        if (active && !liveStatsUpdated && stats) {
          setSessionStats(stats);
        }
      })
      .catch(() => {});
    turnTimingRef.current = {
      turnStartMs: null,
      firstTokenRecorded: false,
      turnTtftMs: null,
      turnSteps: 0,
      turnToolMs: 0,
      activeToolStarts: new Map(),
      seenToolIds: new Set(),
    };
    setSessionMcpOverride(parseMcpIdList(session.enabled_mcp_server_ids));
    listMcpServers()
      .then((servers) => {
        if (active) setMcpServers(servers);
      })
      .catch(() => {
        if (active) setMcpServers([]);
      });
    setBrowserState({
      url: "",
      title: "",
      screenshotBase64: null,
      elements: [],
      logs: [],
      cursor: null,
      isOpen: false,
      headless: true,
    });
    browserGetState(session.id)
      .then((state) => {
        if (active) setBrowserState(normalizeBrowserState(state));
      })
      .catch(() => {});
    screenGetStatus(session.id)
      .then((st) => {
        if (active && st && typeof st.available === "boolean") {
          setScreenStatus(st);
        }
      })
      .catch(() => {
        if (active) setScreenStatus(null);
      });
    if (session.project_id) {
      getProject(session.project_id)
        .then((proj) => {
          if (!active) return;
          setProjectMcpIds(parseMcpIdList(proj.enabled_mcp_server_ids));
          setProjectWorkingDir(proj.working_dir || null);
        })
        .catch(() => {
          if (!active) return;
          setProjectMcpIds(null);
          setProjectWorkingDir(null);
        });
    } else {
      setProjectMcpIds(null);
      setProjectWorkingDir(null);
    }

    let unlistenPrompt: UnlistenFn | undefined;
    let unlistenPerm: UnlistenFn | undefined;
    let unlistenLog: UnlistenFn | undefined;
    let unlistenConsole: UnlistenFn | undefined;
    let unlistenBrowser: UnlistenFn | undefined;
    let unlistenNativeAgentOpen: UnlistenFn | undefined;
    let unlistenConnected: UnlistenFn | undefined;
    let unlistenReconnect: UnlistenFn | undefined;
    let unlistenPendingMessages: UnlistenFn | undefined;

    const syncRemoteTurnStart = () => {
      if (isLoadingRef.current || isLocalSendInFlightRef.current) return;
      isLoadingRef.current = true;
      setIsLoading(true);
      setError(null);
      const requestedSessionId = session.id;
      const requestedBackendId = resolveActiveBackendId();
      const requestSeq = ++loadMessagesRequestSeqRef.current;
      void listMessagesForSession(requestedSessionId)
        .then((data) => {
          if (
            !active ||
            sessionIdRef.current !== requestedSessionId ||
            resolveActiveBackendId() !== requestedBackendId ||
            requestSeq < loadMessagesRequestSeqRef.current
          ) {
            return;
          }
          const safeData = Array.isArray(data) ? data : [];
          lastCachedPersistedSigRef.current = computePersistedMessagesSignature(
            requestedBackendId,
            requestedSessionId,
            safeData,
          );
          setCachedSessionMessages(
            requestedBackendId,
            requestedSessionId,
            safeData,
          );
          setMessages((prev) =>
            mergePersistedMessagesWithStreamingTail(
              prev,
              safeData,
              requestedSessionId,
            ),
          );
          setMessagesLoadedForSessionId(requestedSessionId);
          setMessagesLoadState({
            sessionId: requestedSessionId,
            backendId: requestedBackendId,
            status: "ready",
            error: null,
            fromCache: false,
          });
        })
        .catch(() => {});
    };

    listen("ws-connected", () => {
      void syncSessionState();
    }).then((fn) => {
      if (!active) fn();
      else unlistenConnected = fn;
    });

    listen("ws-reconnected", () => {
      void syncSessionState();
    }).then((fn) => {
      if (!active) fn();
      else unlistenReconnect = fn;
    });

    listen<PromptUpdatePayload>("prompt-update", (event) => {
      if (event.payload.session_id !== session.id) return;
      if (
        isCaptainSession &&
        (event.payload.type === "delta" ||
          event.payload.type === "thoughtDelta" ||
          event.payload.type === "toolCall" ||
          event.payload.type === "plan" ||
          event.payload.type === "subagentUpdate")
      ) {
        return;
      }
      if (event.payload.type === "delta" && event.payload.delta) {
        syncRemoteTurnStart();
        setIsLoading(true);
        setLiveActivityPhase("responding");
        const timing = turnTimingRef.current;
        if (timing.turnStartMs !== null && !timing.firstTokenRecorded) {
          timing.firstTokenRecorded = true;
          const ttft = Math.max(0, Date.now() - timing.turnStartMs);
          timing.turnTtftMs = ttft;
          timing.turnSteps += 1;
          liveStatsUpdated = true;
          setSessionStats((prev) => ({
            ...prev,
            steps: prev.steps + 1,
            ttftSumMs: prev.ttftSumMs + ttft,
            ttftCount: prev.ttftCount + 1,
          }));
        }
        appendStreamingDelta(event.payload.delta);
      } else if (event.payload.type === "thoughtDelta" && event.payload.delta) {
        syncRemoteTurnStart();
        setIsLoading(true);
        setLiveActivityPhase("thinking");
        const timing = turnTimingRef.current;
        if (timing.turnStartMs !== null && !timing.firstTokenRecorded) {
          timing.firstTokenRecorded = true;
          const ttft = Math.max(0, Date.now() - timing.turnStartMs);
          timing.turnTtftMs = ttft;
          timing.turnSteps += 1;
          liveStatsUpdated = true;
          setSessionStats((prev) => ({
            ...prev,
            steps: prev.steps + 1,
            ttftSumMs: prev.ttftSumMs + ttft,
            ttftCount: prev.ttftCount + 1,
          }));
        }
        const thought = event.payload.delta;
        appendStreamingThought(thought);
      } else if (
        event.payload.type === "availableCommands" &&
        event.payload.commands
      ) {
        setAvailableCommands(event.payload.commands);
      } else if (
        event.payload.type === "configOptions" &&
        event.payload.configOptions
      ) {
        setConfigOptions(event.payload.configOptions);
      } else if (event.payload.type === "modelFallbackSkipped") {
        const reason = event.payload.reason?.trim();
        if (reason) {
          setLiveFallbackSkipped({
            reason,
            detail: event.payload.detail ?? null,
          });
        } else {
          setLiveFallbackSkipped(null);
        }
      } else if (
        event.payload.type === "modelFallback" &&
        event.payload.activeModel
      ) {
        const nextFallback = {
          activeModel: event.payload.activeModel,
          originalModel: event.payload.originalModel ?? null,
          reason:
            event.payload.reason ||
            event.payload.failureCategory ||
            "provider_unavailable",
        };
        setLiveFallbackSkipped(null);
        setLiveFallbackState(nextFallback);
        setFallbackToast({
          activeModel: nextFallback.activeModel,
          reason: nextFallback.reason,
        });
      } else if (event.payload.type === "toolCall" && event.payload.toolCallId) {
        flushStreamingBuffers();
        syncRemoteTurnStart();
        setIsLoading(true);
        const incoming = event.payload;
        const callId = incoming.toolCallId!;
        const timing = turnTimingRef.current;
        const statusLower = (incoming.status ?? "pending").toLowerCase();
        const now = Date.now();
        if (!timing.seenToolIds.has(callId)) {
          timing.seenToolIds.add(callId);
          timing.turnSteps += 1;
          liveStatsUpdated = true;
          setSessionStats((prev) => ({ ...prev, steps: prev.steps + 1 }));
        }
        if (
          statusLower === "pending" ||
          statusLower === "in_progress" ||
          statusLower === "running"
        ) {
          setLiveActivityPhase("tool");
          if (!timing.activeToolStarts.has(callId)) {
            timing.activeToolStarts.set(callId, now);
          }
        } else if (
          statusLower === "completed" ||
          statusLower === "failed" ||
          statusLower === "error" ||
          statusLower === "cancelled"
        ) {
          setLiveActivityPhase("working");
          const started = timing.activeToolStarts.get(callId);
          if (started !== undefined) {
            timing.turnToolMs += Math.max(0, now - started);
            timing.activeToolStarts.delete(callId);
          }
        }
        setToolCalls((prev) => {
          const idx = prev.findIndex((p) => p.toolCallId === callId);
          const existing = idx >= 0 ? prev[idx] : undefined;
          const nextTitle =
            incoming.title &&
            (incoming.title !== "Tool call" || !existing?.title)
              ? incoming.title
              : existing?.title ?? incoming.name ?? "Tool call";
          const existingStatusLower = (existing?.status ?? "").toLowerCase();
          const incomingStatusLower = (incoming.status ?? "").trim().toLowerCase();
          const existingIsTerminal =
            existingStatusLower === "completed" ||
            existingStatusLower === "failed" ||
            existingStatusLower === "error" ||
            existingStatusLower === "cancelled" ||
            existingStatusLower === "canceled" ||
            existingStatusLower === "killed" ||
            existingStatusLower === "stopped";
          const incomingIsNonTerminal =
            incomingStatusLower === "" ||
            incomingStatusLower === "pending" ||
            incomingStatusLower === "in_progress" ||
            incomingStatusLower === "running";
          const nextStatus =
            existingIsTerminal && incomingIsNonTerminal
              ? existing!.status
              : incoming.status?.trim() || existing?.status || "pending";
          const merged: ToolCallState = capLiveToolCall({
            toolCallId: callId,
            title: nextTitle,
            name: incoming.name ?? existing?.name,
            status: nextStatus,
            kind: incoming.kind ?? existing?.kind,
            command:
              incoming.command && incoming.command.trim()
                ? incoming.command
                : existing?.command,
            output:
              incoming.output && incoming.output.trim()
                ? incoming.output
                : existing?.output,
          });
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = merged;
            return copy;
          }
          return [...prev, merged];
        });
      } else if (
        event.payload.type === "subagentUpdate" &&
        event.payload.subagent
      ) {
        syncRemoteTurnStart();
        setIsLoading(true);
        const incoming = capLiveSubagentState(event.payload.subagent);
        setLiveSubagents((prev) => {
          const idx = prev.findIndex((s) => s.sessionId === incoming.sessionId);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = incoming;
            return copy;
          }
          return [...prev, incoming];
        });
      } else if (
        event.payload.type === "fileChanges" &&
        Array.isArray(event.payload.changes)
      ) {
        setReviewChanges(event.payload.changes);
        turnScopedChangesRef.current = event.payload.changes;
        refreshSessionDiffIfActive(session.id);
      } else if (event.payload.type === "plan" && event.payload.entries) {
        syncRemoteTurnStart();
        setIsLoading(true);
        setPlanEntries(event.payload.entries);
      } else if (event.payload.type === "usage" && event.payload.usage) {
        const usagePayload = event.payload.usage;
        liveStatsUpdated = true;
        setSessionStats((prev) => applyUsagePayload(prev, usagePayload));
      } else if (
        event.payload.type === "compactionUpdate" &&
        event.payload.compaction
      ) {
        syncRemoteTurnStart();
        setIsLoading(true);
        const incoming = event.payload.compaction;
        setLiveCompactions((prev) => {
          const idx = prev.findIndex(
            (c) => c.compactionId === incoming.compactionId,
          );
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = incoming;
            return copy;
          }
          return [...prev, incoming];
        });
        if (incoming.status.toLowerCase() === "completed") {
          liveStatsUpdated = true;
          setSessionStats((prev) => applyCompactionToStats(prev, incoming));
        }
      } else if (event.payload.type === "error") {
        flushStreamingBuffers();
        setError(event.payload.message ?? "Agent error");
        backendDispatchedTurnRef.current = false;
        isLoadingRef.current = false;
        setIsLoading(false);
        void refreshSessionGitBranchRef.current(session.id);
        refreshSessionDiffIfActive(session.id);
        if (!isLocalSendInFlightRef.current) {
          void loadMessages();
          setToolCalls([]);
          setLiveSubagents([]);
          setLiveCompactions([]);
          setPlanEntries([]);
          setStreamingThought("");
          setLiveActivityPhase("working");
          if (!backendPendingQueueActiveRef.current) {
            const q = getPendingQueueState(session.id);
            if (q.priorityId) {
              queueMicrotask(() => {
                if (active && sessionIdRef.current === session.id) {
                  drainPendingRef.current({ allowAutoDrain: false });
                }
              });
            } else if (q.items.length > 0) {
              setPendingQueuePaused(session.id, true);
            }
          }
        }
      } else if (event.payload.type === "stop" || event.payload.type === "done") {
        flushStreamingBuffers();
        const timing = turnTimingRef.current;
        if (timing.turnStartMs !== null) {
          const now = Date.now();
          for (const [, started] of timing.activeToolStarts) {
            timing.turnToolMs += Math.max(0, now - started);
          }
          timing.activeToolStarts.clear();
          const totalTurnMs = Math.max(0, now - timing.turnStartMs);
          const fallbackToolMs = timing.turnToolMs;
          const fallbackLlmMs = Math.max(0, totalTurnMs - fallbackToolMs);
          const llmDelta =
            typeof event.payload.llmMs === "number"
              ? Math.max(0, event.payload.llmMs)
              : fallbackLlmMs;
          const toolDelta =
            typeof event.payload.toolMs === "number"
              ? Math.max(0, event.payload.toolMs)
              : fallbackToolMs;
          const exactSteps =
            typeof event.payload.steps === "number"
              ? Math.max(1, event.payload.steps)
              : null;
          const stepsDelta =
            exactSteps !== null ? exactSteps - timing.turnSteps : 0;
          const exactTtft =
            typeof event.payload.ttftMs === "number"
              ? Math.max(0, event.payload.ttftMs)
              : null;
          const prevTurnTtft = timing.turnTtftMs;

          timing.turnStartMs = null;
          timing.turnToolMs = 0;
          timing.turnTtftMs = null;
          timing.turnSteps = 0;

          liveStatsUpdated = true;
          setSessionStats((prev) => {
            let nextTtftSum = prev.ttftSumMs;
            let nextTtftCount = prev.ttftCount;
            if (exactTtft !== null) {
              if (prevTurnTtft !== null) {
                nextTtftSum = Math.max(0, nextTtftSum - prevTurnTtft) + exactTtft;
              } else {
                nextTtftSum += exactTtft;
                nextTtftCount += 1;
              }
            }
            return {
              ...prev,
              turns: prev.turns + 1,
              steps: Math.max(1, prev.steps + stepsDelta),
              llmMs: prev.llmMs + llmDelta,
              toolMs: prev.toolMs + toolDelta,
              ttftSumMs: nextTtftSum,
              ttftCount: nextTtftCount,
            };
          });
        }
        backendDispatchedTurnRef.current = false;
        isLoadingRef.current = false;
        setIsLoading(false);
        void refreshSessionGitBranchRef.current(session.id);
        refreshSessionDiffIfActive(session.id);
        if (!isLocalSendInFlightRef.current) {
          setToolCalls([]);
          setLiveSubagents([]);
          setLiveCompactions([]);
          setPlanEntries([]);
          setStreamingThought("");
          setLiveActivityPhase("working");
          void loadMessages().finally(() => {
            if (
              active &&
              sessionIdRef.current === session.id &&
              !backendPendingQueueActiveRef.current
            ) {
              drainPendingRef.current({ allowAutoDrain: true });
            }
          });
        }
      }
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlistenPrompt = fn;
      }
    });

    listen<PendingMessagesUpdatedEvent>("pending-messages-updated", (event) => {
      const payload = event.payload;
      if (!payload || payload.sessionId !== session.id) return;
      backendPendingQueueActiveRef.current = true;
      applyBackendPendingQueueState(session.id, {
        items: payload.items,
        paused: payload.paused,
        priorityId: payload.priorityId,
      });
      const resolvedPriority =
        Boolean(payload.dispatched) ||
        payload.priorityId === null ||
        !Array.isArray(payload.items) ||
        !payload.items.some((item) => item.id === payload.priorityId);
      if (resolvedPriority) {
        clearSendNowWatchdog();
      } else if (!sendNowWatchdogRef.current && payload.priorityId) {
        armBackendSendNowWatchdogRef.current(session.id, payload.priorityId);
      }
      if (payload.dispatched) {
        backendDispatchedTurnRef.current = true;
        isLoadingRef.current = true;
        setIsLoading(true);
        const dispatchedAt = Date.now();
        turnStartedAtRef.current = dispatchedAt;
        setTurnStartedAt(dispatchedAt);
        setStreamingThought("");
        setShowThought(false);
        setLiveActivityPhase("working");
        setError(null);
        setPendingCancelError(null);
        void loadMessages();
      }
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlistenPendingMessages = fn;
      }
    });

    listen<PermissionRequestEvent>("acp-permission-request", (event) => {
      if (
        event.payload.sessionId !== session.id &&
        event.payload.parentSessionId !== session.id
      ) {
        return;
      }
      setPendingPermissions((prev) =>
        prev.some((p) => p.requestId === event.payload.requestId)
          ? prev
          : [...prev, event.payload],
      );
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlistenPerm = fn;
      }
    });

    listen<AcpLogEntry>("acp-log", (event) => {
      if (event.payload.sessionId !== session.id) return;
      setAcpLogs((prev) => appendAcpLogEntry(prev, event.payload));
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlistenLog = fn;
      }
    });

    listen<AcpConsoleEntry>("acp-console", (event) => {
      if (event.payload.sessionId !== session.id) return;
      setConsoleEntries((prev) =>
        appendConsoleEntry(prev, event.payload, MAX_SESSION_CONSOLE_ENTRIES),
      );
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlistenConsole = fn;
      }
    });

    listen<BrowserState>("browser-update", (event) => {
      if (event.payload) {
        if (event.payload.sessionId !== session.id) {
          return;
        }
        const nextBrowserState = normalizeBrowserState(event.payload);
        setBrowserState(nextBrowserState);
        if (
          autoOpenBrowserRef.current &&
          nextBrowserState.isOpen &&
          nextBrowserState.visible !== false &&
          (nextBrowserState.url || nextBrowserState.screenshotBase64)
        ) {
          if (isVisibleRef.current) {
            openSidePanelTab("browser");
          } else {
            markPendingBrowserAutoOpen(session.id);
          }
        }
      }
    }).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlistenBrowser = fn;
      }
    });

    listen<NativeBrowserAgentOpenPayload>(
      "native-browser-agent-open",
      (event) => {
        if (!event.payload || event.payload.sessionId !== session.id) return;
        const navUrl = event.payload.url || "";
        const shouldAutoOpen = event.payload.visible === true;
        setBrowserState((prev) => ({
          ...prev,
          sessionId: session.id,
          url: navUrl && navUrl !== "about:blank" ? navUrl : prev.url,
          isOpen: true,
          headless: false,
          visible: shouldAutoOpen ? true : (prev.visible ?? false),
        }));
        if (shouldAutoOpen && autoOpenBrowserRef.current) {
          if (isVisibleRef.current) {
            openSidePanelTab("browser");
          } else {
            markPendingBrowserAutoOpen(session.id);
          }
        }
      },
    ).then((fn) => {
      if (!active) {
        fn();
      } else {
        unlistenNativeAgentOpen = fn;
      }
    });

    let unlistenTeamworkRun: (() => void) | undefined;
    let unlistenTeamworkTask: (() => void) | undefined;
    let unlistenTeamworkNote: (() => void) | undefined;
    let unlistenTeamworkStats: (() => void) | undefined;

    listTeamPresets?.(session.project_id ?? null)
      ?.then((list) => {
        if (active && Array.isArray(list)) setTeamPresets(list);
      })
      .catch(() => {});

    listWorkerNodes?.()
      ?.then((list) => {
        if (active && Array.isArray(list)) setWorkerNodes(list);
      })
      .catch(() => {});

    setTeamworkRunsLoaded(false);
    const runsPromise = listTeamworkRunsForSession?.(session.id);
    if (!runsPromise) {
      setTeamworkRunsLoaded(true);
    } else {
      runsPromise
        .then((runs) => {
          if (!active || !Array.isArray(runs) || runs.length === 0) {
            if (active && activeTeamworkRunIdRef.current === null) {
              setActiveTeamworkRun(null);
              setTeamworkTasks([]);
              setTeamworkNotes([]);
              setTeamworkStats(null);
              setTeamworkArtifacts([]);
            }
            return;
          }
          const latest = runs[0];
          const isTerminal =
            latest.status === "completed" ||
            latest.status === "failed" ||
            latest.status === "cancelled";
          if (
            activeTeamworkRunIdRef.current === null ||
            activeTeamworkRunIdRef.current === latest.id
          ) {
            setActiveTeamworkRun(latest);
            setTeamworkEnabled(!isTerminal);
            getTeamworkRunSnapshot?.(latest.id)
              ?.then((snap) => {
                if (!active) return;
                applyTeamworkSnapshot(snap, latest.id);
              })
              .catch(() => {});
          }
        })
        .catch(() => {})
        .finally(() => {
          if (active) setTeamworkRunsLoaded(true);
        });
    }

    listen<TeamworkRun>("teamwork:run_updated", (event) => {
      const run = event.payload;
      if (!run) return;
      if (
        session.parent_session_id &&
        run.session_id === session.parent_session_id
      ) {
        setParentTeamworkContext((prev) =>
          prev && prev.parentSessionId === run.session_id
            ? { ...prev, run }
            : prev,
        );
      }
      if (run.session_id !== session.id) return;
      const switchedRun = activeTeamworkRunIdRef.current !== run.id;
      if (switchedRun) {
        // Never carry tasks/notes/stats/artifacts from a previous run into the
        // newly selected run; the snapshot below repopulates them scoped to run.id.
        setTeamworkTasks([]);
        setTeamworkNotes([]);
        setTeamworkStats(null);
        setTeamworkArtifacts([]);
      }
      setActiveTeamworkRun(run);
      if (switchedRun) {
        if (typeof getTeamworkRunSnapshot === "function") {
          void getTeamworkRunSnapshot(run.id)
            ?.then((snap) => {
              applyTeamworkSnapshot(snap, run.id);
            })
            .catch(() => {});
        }
      } else if (
        run.status === "synthesizing" ||
        run.status === "completed"
      ) {
        getTeamworkRunSnapshot?.(run.id)
          ?.then((snap) => {
            if (!active || sessionIdRef.current !== session.id) return;
            if (activeTeamworkRunIdRef.current !== run.id) return;
            if (
              snap?.run &&
              (snap.run.id !== run.id || snap.run.session_id !== session.id)
            ) {
              return;
            }
            setTeamworkArtifacts(snap?.artifacts ?? []);
          })
          .catch(() => {});
      }
      if (
        run.status === "completed" ||
        run.status === "failed" ||
        run.status === "cancelled"
      ) {
        setTeamworkEnabled(false);
        setTeamPresetModalState(null);
        loadMessages();
      }
    }).then((fn) => {
      if (!active) fn();
      else unlistenTeamworkRun = fn;
    });

    listen<TeamworkTask>("teamwork:task_updated", (event) => {
      const task = event.payload;
      if (!task) return;
      if (task.worker_session_id === session.id) {
        setParentTeamworkContext((prev) =>
          prev ? { ...prev, task } : prev,
        );
      }
      // Task events are broadcast globally; ignore tasks from other runs/workflows.
      if (!activeTeamworkRunIdRef.current || task.run_id !== activeTeamworkRunIdRef.current) {
        return;
      }
      setTeamworkTasks((prev) => {
        const idx = prev.findIndex((t) => t.id === task.id);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = task;
          return next;
        }
        return [...prev, task].sort((a, b) => a.position - b.position);
      });
    }).then((fn) => {
      if (!active) fn();
      else unlistenTeamworkTask = fn;
    });

    listen<TeamworkNote>("teamwork:note_added", (event) => {
      const note = event.payload;
      if (!note) return;
      // Note events are broadcast globally; ignore notes from other runs.
      if (
        !activeTeamworkRunIdRef.current ||
        note.run_id !== activeTeamworkRunIdRef.current
      ) {
        return;
      }
      setTeamworkNotes((prev) =>
        prev.some((n) => n.id === note.id) ? prev : [...prev, note],
      );
    }).then((fn) => {
      if (!active) fn();
      else unlistenTeamworkNote = fn;
    });

    listen<TeamworkRunStats>("teamwork:stats_updated", (event) => {
      const st = event.payload;
      if (!st) return;
      // Stats events are broadcast globally; ignore stats from other runs.
      if (
        !activeTeamworkRunIdRef.current ||
        st.runId !== activeTeamworkRunIdRef.current
      ) {
        return;
      }
      setTeamworkStats(st);
    }).then((fn) => {
      if (!active) fn();
      else unlistenTeamworkStats = fn;
    });

    return () => {
      active = false;
      applyHydratedLiveStateRef.current = null;
      if (hasInitialScrolledRef.current) {
        const el = messagesContainerRef.current;
        if (el) {
          setSessionScrollState(session.id, {
            scrollTop: el.scrollTop,
            isNearBottom: isNearBottomRef.current,
            visibleMessageCount: visibleMessageCountRef.current,
          });
        }
      }
      if (unlistenPrompt) unlistenPrompt();
      if (unlistenPerm) unlistenPerm();
      if (unlistenLog) unlistenLog();
      if (unlistenConsole) unlistenConsole();
      if (unlistenBrowser) unlistenBrowser();
      if (unlistenNativeAgentOpen) unlistenNativeAgentOpen();
      if (unlistenConnected) unlistenConnected();
      if (unlistenReconnect) unlistenReconnect();
      if (unlistenPendingMessages) unlistenPendingMessages();
      if (unlistenTeamworkRun) unlistenTeamworkRun();
      if (unlistenTeamworkTask) unlistenTeamworkTask();
      if (unlistenTeamworkNote) unlistenTeamworkNote();
      if (unlistenTeamworkStats) unlistenTeamworkStats();
    };
  }, [session.id]);

  const effectiveWorkflowProjectId =
    (isCaptainSession ? activeCaptainDispatchOverride?.projectId : null) ??
    session.project_id ??
    null;

  const composerWorkflowListScope = useMemo(
    () =>
      resolveComposerWorkflowListScope({
        isWorkspaceCaptain:
          isCaptainSession && !(session.project_id ?? "").trim(),
        sessionProjectId: session.project_id,
      }),
    [isCaptainSession, session.project_id],
  );

  useEffect(() => {
    let active = true;
    const request = composerWorkflowListScope.allProjects
      ? listWorkflows?.(composerWorkflowListScope.projectId, {
          allProjects: true,
        })
      : listWorkflows?.(composerWorkflowListScope.projectId);
    request
      ?.then((list) => {
        if (active && Array.isArray(list)) {
          setAvailableWorkflows((prev) =>
            prev.length === 0 && list.length === 0 ? prev : list,
          );
        }
      })
      .catch(() => {
        if (active) {
          setAvailableWorkflows((prev) => (prev.length === 0 ? prev : []));
        }
      });
    return () => {
      active = false;
    };
  }, [
    session.id,
    session.project_id,
    composerWorkflowListScope.allProjects,
    composerWorkflowListScope.projectId,
    workflowsRefreshKey,
  ]);

  const consumedPendingWorkflowNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!pendingWorkflowToSelect) return;
    if (consumedPendingWorkflowNonceRef.current === pendingWorkflowToSelect.nonce) {
      return;
    }
    consumedPendingWorkflowNonceRef.current = pendingWorkflowToSelect.nonce;
    const wf = pendingWorkflowToSelect.workflow;
    setAvailableWorkflows((prev) =>
      prev.some((item) => item.workflowId === wf.workflowId)
        ? prev
        : [wf, ...prev],
    );
    selectWorkflowForComposer(wf);
    setTeamworkCanvasTab("chat");
    onConsumePendingWorkflowSelection?.(pendingWorkflowToSelect.nonce);
    window.requestAnimationFrame(() => {
      composerInputRef.current?.focus();
    });
  }, [
    pendingWorkflowToSelect,
    selectWorkflowForComposer,
    onConsumePendingWorkflowSelection,
  ]);

  const handleWorkflowGateResolved = useCallback(
    (result: ResolveWorkflowGateResult) => {
      const currentRunId = activeTeamworkRunIdRef.current;
      const targetRunId = result.runId || currentRunId;
      if (
        targetRunId &&
        targetRunId === currentRunId &&
        result.run &&
        result.run.session_id === sessionIdRef.current &&
        typeof getTeamworkRunSnapshot === "function"
      ) {
        void getTeamworkRunSnapshot(targetRunId)
          ?.then((snap) => {
            applyTeamworkSnapshot(snap, targetRunId);
          })
          .catch(() => {});
      }
      onInboxSummaryNeedsRefresh?.();
    },
    [applyTeamworkSnapshot, onInboxSummaryNeedsRefresh],
  );

  const handleSaveAsWorkflowFromRun = useCallback(
    (run: TeamworkRun, tasks: TeamworkTask[], notes: TeamworkNote[]) => {
      if (onSaveAsWorkflow) {
        onSaveAsWorkflow({
          run,
          tasks,
          notes,
          projectId: effectiveWorkflowProjectId,
        });
        return;
      }
      window.dispatchEvent(
        new CustomEvent("helix:save-as-workflow", {
          detail: {
            run,
            tasks,
            notes,
            projectId: effectiveWorkflowProjectId,
          },
        }),
      );
    },
    [effectiveWorkflowProjectId, onSaveAsWorkflow],
  );

  useEffect(() => {
    if (
      activeTeamworkRun?.status === "running" ||
      activeTeamworkRun?.status === "planning"
    ) {
      return subscribeWorkerStreamStore(() => {});
    }
  }, [activeTeamworkRun?.status]);

  useEffect(() => {
    if (teamworkTasks.length === 0) {
      setModifiedFilesByPath({});
      return;
    }
    const recompute = () => {
      const next: Record<string, ModifiedFileBadge> = {};
      for (const t of teamworkTasks) {
        if (!t.worker_session_id) continue;
        const snap = getWorkerLiveSnapshot(t.worker_session_id);
        for (const tc of snap.liveToolCalls) {
          const meta = extractFileToolMeta(tc, projectWorkingDir);
          if (meta && (meta.opLabel === "Write" || meta.opLabel === "Edit")) {
            next[meta.displayPath] = {
              taskKey: t.task_key,
              op: meta.opLabel,
            };
          }
        }
      }
      setModifiedFilesByPath(next);
    };
    recompute();
    return subscribeWorkerStreamStore(recompute);
  }, [teamworkTasks, projectWorkingDir]);

  useEffect(() => {
    if (!isLoading) {
      setTurnStartedAt(null);
      return;
    }
    const startedAt = Date.now();
    turnStartedAtRef.current = startedAt;
    setTurnStartedAt(startedAt);
  }, [isLoading]);

  // Layout effect so the scroll correction lands in the same commit as the DOM
  // update. A passive effect runs after paint, which leaves bottom-anchored rows
  // (footer, Thought process, ToolCallGroup) shifted by one delta for a frame.
  useLayoutEffect(() => {
    if (messages.length === 0) return;

    if (
      (scrollToMessageId || scrollToNotificationId) &&
      scrollToMessageToken > 0 &&
      lastScrolledTokenRef.current !== scrollToMessageToken
    ) {
      const stillLoading = messagesLoadedForSessionId !== session.id;
      const hasMatch =
        !stillLoading &&
        findScrollTargetIndex(
          buildTimelineMessagesWithTeamworkPrompt(messages, activeTeamworkRun),
          scrollToMessageId,
          scrollToNotificationId,
        ) !== -1;
      if (stillLoading || hasMatch) {
        hasInitialScrolledRef.current = true;
        isNearBottomRef.current = false;
        pendingScrollRestoreRef.current = null;
        if (stillLoading) {
          suppressedAutoScrollForTokenRef.current = scrollToMessageToken;
        }
        return;
      }
    }

    if (!hasInitialScrolledRef.current) {
      hasInitialScrolledRef.current = true;
      const restoreTop = pendingScrollRestoreRef.current;
      if (restoreTop !== null) {
        const applyRestore = () => {
          const el = messagesContainerRef.current;
          if (!el) return;
          el.scrollTop = restoreTop;
          lastKnownScrollTopRef.current = el.scrollTop;
          pointerInteractingRef.current = false;
          touchStartYRef.current = null;
          const nearBottom = isElementNearBottom(el);
          isNearBottomRef.current = nearBottom;
          userPausedFollowRef.current =
            activeSettings.autoScrollChat && !nearBottom;
          const hasOverflow = hasScrollOverflow(el);
          setShowJumpToLatest(!nearBottom && hasOverflow);
        };
        applyRestore();
        window.requestAnimationFrame(() => {
          if (pendingScrollRestoreRef.current === restoreTop) {
            applyRestore();
            pendingScrollRestoreRef.current = null;
          }
        });
        return;
      }
      if (activeSettings.autoScrollChat) {
        userPausedFollowRef.current = false;
        isNearBottomRef.current = true;
        scrollToBottomInstant();
        window.requestAnimationFrame(() => {
          if (isNearBottomRef.current) {
            scrollToBottomInstant();
          }
        });
      }
      return;
    }

    const el = messagesContainerRef.current;
    if (
      activeSettings.autoScrollChat &&
      el &&
      el.scrollTop < lastKnownScrollTopRef.current - SCROLL_UP_DETECT_PX &&
      distanceFromBottom(el) > SCROLL_BOTTOM_EPSILON_PX
    ) {
      // User scrolled up (native scrollbar drag, touch, or wheel) without a
      // scroll event landing before this commit: never yank them back.
      userPausedFollowRef.current = true;
      isNearBottomRef.current = false;
      lastKnownScrollTopRef.current = el.scrollTop;
    }
    const followPausedByUser =
      activeSettings.autoScrollChat && userPausedFollowRef.current;
    if (followPausedByUser) {
      isNearBottomRef.current = false;
    }
    if (!activeSettings.autoScrollChat) {
      if (userPausedFollowRef.current) {
        // Disabling auto-follow restores the legacy 96px near-bottom threshold.
        userPausedFollowRef.current = false;
        if (el) {
          isNearBottomRef.current = isElementNearBottom(el);
        }
      }
      if (!isNearBottomRef.current) {
        setHasUnreadBelow(true);
        if (!el || hasScrollOverflow(el)) {
          setShowJumpToLatest(true);
        }
      } else {
        setShowJumpToLatest(false);
        setHasUnreadBelow(false);
      }
      return;
    }
    if (pointerInteractingRef.current) {
      // Active text selection / drag / touch / scrollbar drag: never fight it.
      if (!isNearBottomRef.current) {
        setHasUnreadBelow(true);
        if (!el || hasScrollOverflow(el)) {
          setShowJumpToLatest(true);
        }
      }
      return;
    }
    if (followPausedByUser) {
      setHasUnreadBelow(true);
      if (!el || hasScrollOverflow(el)) {
        setShowJumpToLatest(true);
      }
      return;
    }
    if (isNearBottomRef.current) {
      scrollToBottomInstant();
    } else {
      setHasUnreadBelow(true);
      if (!el || hasScrollOverflow(el)) {
        setShowJumpToLatest(true);
      }
    }
  }, [
    messages,
    sessionOptimisticMessages,
    streamingThought,
    toolCalls,
    activeTeamworkRun?.id,
    activeTeamworkRun?.status,
    activeSettings.autoScrollChat,
    scrollToBottomInstant,
  ]);

  useEffect(() => {
    if (
      teamworkCanvasTab !== "chat" ||
      !pendingForceScrollToBottomRef.current ||
      !messagesContainerRef.current
    ) {
      return;
    }
    pendingForceScrollToBottomRef.current = false;
    pendingScrollRestoreRef.current = null;
    clearUserFollowPause();
    isNearBottomRef.current = true;
    setShowJumpToLatest(false);
    setHasUnreadBelow(false);
    scrollToBottomInstant();
    const rafId = window.requestAnimationFrame(() => {
      scrollToBottomInstant();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [
    sessionOptimisticMessages,
    activeTeamworkRun?.id,
    activeTeamworkRun?.status,
    teamworkCanvasTab,
    scrollToBottomInstant,
    clearUserFollowPause,
  ]);

  useEffect(() => {
    const hasRunningSubagent = liveSubagents.some((s) => s.status === "running");
    const isPromptLoading = isLoading || hasRunningSubagent;
    const isTeamworkRunning =
      teamworkRunsLoaded || activeTeamworkRun !== null
        ? isTeamworkStatusWorking(activeTeamworkRun?.status)
        : undefined;

    onActivityChange?.({
      isLoading: isPromptLoading || Boolean(isTeamworkRunning),
      isPromptLoading,
      ...(isTeamworkRunning !== undefined ? { isTeamworkRunning } : {}),
      hasPendingPermission: pendingPermissions.length > 0,
      mode: resolveConfigLabel(configOptions, "mode"),
      model: resolveConfigLabel(configOptions, "model"),
    });
  }, [
    isLoading,
    pendingPermissions.length,
    configOptions,
    activeTeamworkRun?.status,
    teamworkRunsLoaded,
    liveSubagents,
  ]);

  useEffect(() => {
    setSelectedWorkerNodeId(session.worker_node_id ?? null);
    setPendingRemoteWorkingDir(session.remote_working_dir ?? null);
    setPendingRemoteSyncMode(
      (session.remote_sync_mode as import("../types").RemoteSyncMode | null) ??
        null,
    );
    setPendingCancelError(null);
    if (sendNowWatchdogRef.current) {
      clearTimeout(sendNowWatchdogRef.current);
      sendNowWatchdogRef.current = null;
    }
  }, [
    session.id,
    session.worker_node_id,
    session.remote_working_dir,
    session.remote_sync_mode,
  ]);

  useEffect(() => {
    setSelectedRemoteAgentId(session.remote_agent_connection_id ?? "");
    setHasExplicitRemoteAgentChoice(Boolean(session.remote_agent_connection_id));
    setRemoteConfigOptions([]);
    setRemoteConfigProbeError(null);
  }, [session.id, session.worker_node_id, session.remote_agent_connection_id]);

  useEffect(() => {
    return () => {
      if (sendNowWatchdogRef.current) {
        clearTimeout(sendNowWatchdogRef.current);
        sendNowWatchdogRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!effectiveWorkerNodeId) {
      setRemoteWorkerAgents([]);
      setRemoteWorkerAgentsNodeId(null);
      setRemoteConfigOptions([]);
      setRemoteConfigProbeError(null);
      setIsLoadingRemoteAgents(false);
      setWorkerReachability("checking");
      return;
    }
    let cancelled = false;
    setRemoteWorkerAgents([]);
    setRemoteWorkerAgentsNodeId(effectiveWorkerNodeId);
    setIsLoadingRemoteAgents(true);
    setWorkerReachability("checking");
    Promise.resolve(probeWorkerNode?.(effectiveWorkerNodeId))
      .then((res) => {
        if (cancelled) return;
        setRemoteWorkerAgents(res?.capabilities?.agents ?? []);
        setWorkerReachability(res?.online ? "online" : "offline");
      })
      .catch(() => {
        if (!cancelled) {
          setRemoteWorkerAgents([]);
          setWorkerReachability("offline");
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingRemoteAgents(false);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveWorkerNodeId, workerProbeTrigger]);

  useEffect(() => {
    if (
      !effectiveWorkerNodeId ||
      hasExplicitRemoteAgentChoice ||
      remoteWorkerAgentsNodeId !== effectiveWorkerNodeId ||
      remoteWorkerAgents.length === 0
    ) {
      return;
    }
    const nodeDefaultId =
      activeWorkerNode?.defaultAgentConnectionId?.trim() ?? "";
    const nodeDefaultAgentId =
      nodeDefaultId &&
      remoteWorkerAgents.some((agent) => agent.id === nodeDefaultId)
        ? nodeDefaultId
        : "";
    const preferredAgentId =
      nodeDefaultAgentId ||
      remoteWorkerAgents.find((agent) => agent.isDefault)?.id ||
      (remoteWorkerAgents.length === 1 ? remoteWorkerAgents[0].id : "");
    if (!preferredAgentId) return;
    if (selectedRemoteAgentId !== preferredAgentId) {
      setSelectedRemoteAgentId(preferredAgentId);
    }
  }, [
    effectiveWorkerNodeId,
    activeWorkerNode?.defaultAgentConnectionId,
    remoteWorkerAgentsNodeId,
    remoteWorkerAgents,
    hasExplicitRemoteAgentChoice,
    selectedRemoteAgentId,
  ]);

  useEffect(() => {
    if (!effectiveWorkerNodeId || openMenu !== "model-picker") return;
    setRemoteConfigProbeTrigger((value) => value + 1);
  }, [openMenu, effectiveWorkerNodeId]);

  useEffect(() => {
    if (!showSidePanel || sidePanelTab !== "changes") {
      return;
    }
    if (typeof getSessionGitDiffView !== "function") {
      return;
    }
    void refreshSessionGitBranchRef.current(session.id);
    void refreshSessionDiffRef.current(session.id);
  }, [
    showSidePanel,
    sidePanelTab,
    session.id,
    session.worker_node_id,
    session.remote_working_dir,
    session.worktree_path,
    session.worktree_branch,
    teamworkTasks,
    activeTeamworkRun?.id,
    activeTeamworkRun?.status,
  ]);

  useEffect(() => {
    if (!selectedWorkerNodeId || !session.project_id) {
      setProjectNodeMappings([]);
      return;
    }
    let cancelled = false;
    Promise.resolve(
      listProjectNodeMappings?.(session.project_id, selectedWorkerNodeId),
    )
      .then((mappings) => {
        if (cancelled) return;
        const list = Array.isArray(mappings) ? mappings : [];
        setProjectNodeMappings(list);
        const existing = list.find(
          (m) =>
            m.projectId === session.project_id &&
            m.nodeId === selectedWorkerNodeId,
        );
        if (existing) {
          setPendingRemoteWorkingDir((prev) => prev ?? existing.remoteWorkingDir);
          setPendingRemoteSyncMode(
            (prev) =>
              prev ??
              (existing.syncStrategy === "none"
                ? "existing_path"
                : "git_bundle"),
          );
        }
      })
      .catch(() => {
        if (!cancelled) setProjectNodeMappings([]);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedWorkerNodeId, session.project_id]);

  useEffect(() => {
    if (!effectiveWorkerNodeId || !selectedRemoteAgentId) {
      setRemoteConfigOptions([]);
      setRemoteConfigProbeError(null);
      setIsLoadingRemoteConfigOptions(false);
      return;
    }
    let cancelled = false;
    setIsLoadingRemoteConfigOptions(true);
    setRemoteConfigProbeError(null);
    Promise.resolve(
      probeWorkerAgentConfigOptions?.(
        effectiveWorkerNodeId,
        selectedRemoteAgentId,
        effectiveRemoteWorkingDir,
      ),
    )
      .then((opts) => {
        if (!cancelled) {
          setRemoteConfigOptions(Array.isArray(opts) ? opts : []);
          setRemoteConfigProbeError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setRemoteConfigOptions([]);
          setRemoteConfigProbeError(
            err instanceof Error ? err.message : String(err || "probe failed"),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingRemoteConfigOptions(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    effectiveWorkerNodeId,
    selectedRemoteAgentId,
    effectiveRemoteWorkingDir,
    workerProbeTrigger,
    remoteConfigProbeTrigger,
    session.remote_agent_connection_id,
  ]);

  useEffect(() => {
    let cancelled = false;
    if (selectedWorkerNodeId) {
      setIsConnectingAgent(false);
      return;
    }
    if (!selectedAgentId) {
      setConfigOptions([]);
      setAvailableCommands([]);
      setExternalAcpSessions([]);
      setSupportsImages(true);
      setIsConnectingAgent(false);
      return;
    }

    setIsConnectingAgent(true);
    setError(null);
    connectAcpSession(session.id)
      .then((opts) => {
        if (!cancelled) setConfigOptions(opts);
        sessionSupportsImages(session.id)
          .then((supported) => {
            if (!cancelled) setSupportsImages(supported);
          })
          .catch(() => {});
        listSessionAvailableCommands(session.id)
          .then((cmds) => {
            if (!cancelled && cmds.length > 0) setAvailableCommands(cmds);
          })
          .catch(() => {});
        const key = `${session.id}:${selectedAgentId}`;
        if (autoLoginTriggeredRef.current !== key) {
          checkSessionAgentAuth(session.id)
            .then(async (needsAuth) => {
              if (cancelled || !needsAuth) return;
              autoLoginTriggeredRef.current = key;
              await createMessage(session.id, "user", "/login");
              await loadMessages();
              setIsLoading(true);
              try {
                await sendPrompt(session.id, "/login");
                const refreshed = await loadMessages();
                if (!cancelled && turnStartedAtRef.current !== null) {
                  const duration = Date.now() - turnStartedAtRef.current;
                  const lastAssistant = [...refreshed]
                    .reverse()
                    .find((m) => m.role === "assistant");
                  if (lastAssistant) {
                    setResponseDurations((prev) => ({
                      ...prev,
                      [lastAssistant.id]: duration,
                    }));
                  }
                }
              } catch (err) {
                if (!cancelled) setError(String(err));
              } finally {
                if (!cancelled) setIsLoading(false);
              }
            })
            .catch(() => {});
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setConfigOptions([]);
          setError(String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setIsConnectingAgent(false);
      });

    return () => {
      cancelled = true;
    };
  }, [session.id, selectedAgentId, session.project_id]);

  useEffect(() => {
    setHasManuallyChangedAgent(false);
    hasManualWorktreeChoiceRef.current = false;
    setPendingWorktree(false);
    setBranchSwitchError(null);
  }, [session.id]);

  useEffect(() => {
    setSelectedAgentId(session.agent_connection_id);
  }, [session.agent_connection_id]);

  useEffect(() => {
    let cancelled = false;
    hasManualWorktreeChoiceRef.current = false;
    setPendingWorktree(false);
    setBranchSwitchError(null);
    if (!session.project_id) {
      setProjectMcpIds(null);
      setProjectWorkingDir(null);
      setProjectDefaultUseWorktree(null);
      setProjectInfoLoadedForId(null);
      setProjectGitBranches(null);
      setProjectBranchesLoadedForId(null);
      setLoadingProjectBranches(false);
      return;
    }
    const pid = session.project_id;
    setProjectInfoLoadedForId(null);
    setProjectBranchesLoadedForId(null);
    setProjectGitBranches(null);

    getProject(pid)
      .then((proj) => {
        if (cancelled) return;
        setProjectMcpIds(parseMcpIdList(proj?.enabled_mcp_server_ids));
        setProjectWorkingDir(proj?.working_dir || null);
        setProjectDefaultUseWorktree(proj?.default_use_worktree ?? null);
        setProjectInfoLoadedForId(pid);
      })
      .catch(() => {
        if (cancelled) return;
        setProjectMcpIds(null);
        setProjectWorkingDir(null);
        const fallbackProj = projects?.find((p) => p.id === pid);
        setProjectDefaultUseWorktree(
          fallbackProj?.default_use_worktree ?? null,
        );
        setProjectInfoLoadedForId(pid);
      });

    if (messages.length === 0) {
      setLoadingProjectBranches(true);
      getProjectGitBranches(pid)
        .then((branches) => {
          if (cancelled) return;
          setProjectGitBranches(branches);
          setProjectBranchesLoadedForId(pid);
        })
        .catch(() => {
          if (cancelled) return;
          setProjectGitBranches(null);
          setProjectBranchesLoadedForId(pid);
        })
        .finally(() => {
          if (!cancelled) setLoadingProjectBranches(false);
        });
    }

    return () => {
      cancelled = true;
    };
  }, [session.id, session.project_id, messages.length === 0]);

  useEffect(() => {
    if (
      messages.length > 0 ||
      !session.project_id ||
      session.worktree_path ||
      hasManualWorktreeChoiceRef.current
    ) {
      return;
    }
    if (
      projectInfoLoadedForId !== session.project_id ||
      projectBranchesLoadedForId !== session.project_id
    ) {
      return;
    }
    const hasGitRepo =
      Boolean(projectGitBranches?.currentBranch) ||
      (projectGitBranches?.branches?.length ?? 0) > 0;
    if (!hasGitRepo) {
      setPendingWorktree(false);
      return;
    }
    const effectiveDefault =
      projectDefaultUseWorktree ?? activeSettings.defaultUseWorktree;
    setPendingWorktree(Boolean(effectiveDefault));
  }, [
    session.id,
    session.project_id,
    session.worktree_path,
    messages.length === 0,
    projectInfoLoadedForId,
    projectBranchesLoadedForId,
    projectGitBranches,
    projectDefaultUseWorktree,
    activeSettings.defaultUseWorktree,
  ]);

  const handleSelectNewChatProject = async (nextProjectId: string | null) => {
    if (!onChangeSessionProject || switchingProject) return;
    setSwitchingProject(true);
    setBranchSwitchError(null);
    setError(null);
    hasManualWorktreeChoiceRef.current = false;
    setPendingWorktree(false);
    try {
      const updated = await onChangeSessionProject(nextProjectId, {
        applyDefaultAgent: !hasManuallyChangedAgent,
      });
      if (updated) {
        setTitle(updated.title);
        setDraftTitle(updated.title);
        setSelectedAgentId(updated.agent_connection_id);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setSwitchingProject(false);
    }
  };

  const handleSelectNewChatBranch = async (branch: string) => {
    if (!session.project_id || switchingBranch) return;
    setBranchSwitchError(null);
    if (pendingWorktree && branch === projectGitBranches?.currentBranch) {
      hasManualWorktreeChoiceRef.current = true;
      setPendingWorktree(false);
      return;
    }
    if (branch === projectGitBranches?.currentBranch) {
      hasManualWorktreeChoiceRef.current = true;
      return;
    }
    setSwitchingBranch(true);
    try {
      const updatedBranches = await checkoutProjectGitBranch(
        session.project_id,
        branch,
      );
      setProjectGitBranches(updatedBranches);
      hasManualWorktreeChoiceRef.current = true;
      setPendingWorktree(false);
      void refreshSessionGitBranch(session.id);
    } catch (e) {
      setBranchSwitchError(String(e));
    } finally {
      setSwitchingBranch(false);
    }
  };

  const isResumeTyping = /^\/resume(?:\s|$)/i.test(input);
  useEffect(() => {
    setExternalAcpSessions([]);
  }, [session.id, selectedAgentId]);

  useEffect(() => {
    if (!selectedAgentId || isConnectingAgent || !isResumeTyping) return;
    let cancelled = false;
    listAgentAcpSessions(session.id)
      .then((list) => {
        if (!cancelled) setExternalAcpSessions(list);
      })
      .catch(() => {
        // Ignore unsupported session/list errors
      });
    return () => {
      cancelled = true;
    };
  }, [session.id, selectedAgentId, isConnectingAgent, isResumeTyping]);

  const loadMessages = async (opts?: {
    preserveStreaming?: boolean;
  }): Promise<Message[]> => {
    const requestedSessionId = session.id;
    const requestedBackendId = resolveActiveBackendId();
    const requestSeq = ++loadMessagesRequestSeqRef.current;
    const data = await listMessagesForSession(requestedSessionId);
    const safeData = Array.isArray(data) ? data : [];
    if (
      !isMountedRef.current ||
      sessionIdRef.current !== requestedSessionId ||
      resolveActiveBackendId() !== requestedBackendId ||
      requestSeq < loadMessagesRequestSeqRef.current
    ) {
      return safeData;
    }
    lastCachedPersistedSigRef.current = computePersistedMessagesSignature(
      requestedBackendId,
      requestedSessionId,
      safeData,
    );
    setCachedSessionMessages(requestedBackendId, requestedSessionId, safeData);
    if (opts?.preserveStreaming) {
      setMessages((prev) =>
        mergePersistedMessagesWithStreamingTail(
          prev,
          safeData,
          requestedSessionId,
        ),
      );
    } else {
      setMessages(safeData);
    }
    setMessagesLoadedForSessionId(requestedSessionId);
    setMessagesLoadState({
      sessionId: requestedSessionId,
      backendId: requestedBackendId,
      status: "ready",
      error: null,
      fromCache: false,
    });
    setOptimisticMessagesBySession((prev) => {
      const list = prev[requestedSessionId];
      if (!list || list.length === 0) return prev;
      const nextList = pruneConfirmedOptimisticMessages(list, safeData);
      if (nextList === list) return prev;
      if (nextList.length === 0) {
        const copy = { ...prev };
        delete copy[requestedSessionId];
        return copy;
      }
      return { ...prev, [requestedSessionId]: nextList };
    });
    return safeData;
  };

  const retryLoadMessages = async (): Promise<void> => {
    const requestedSessionId = session.id;
    const requestedBackendId = resolveActiveBackendId();
    setMessagesLoadState({
      sessionId: requestedSessionId,
      backendId: requestedBackendId,
      status: "loading",
      error: null,
      fromCache: false,
    });
    try {
      await loadMessages({ preserveStreaming: true });
      if (
        !isMountedRef.current ||
        sessionIdRef.current !== requestedSessionId ||
        resolveActiveBackendId() !== requestedBackendId
      ) {
        return;
      }
      try {
        const live = await getSessionLiveState?.(requestedSessionId);
        if (
          isMountedRef.current &&
          sessionIdRef.current === requestedSessionId &&
          resolveActiveBackendId() === requestedBackendId &&
          (live?.isRunning ||
            (live?.pendingPermissions?.length ?? 0) > 0 ||
            (live?.consoleEntries?.length ?? 0) > 0 ||
            (live?.acpLogs?.length ?? 0) > 0)
        ) {
          applyHydratedLiveStateRef.current?.(live);
        }
      } catch {
        // Ignore transient live-state hydration errors on retry
      }
    } catch (err) {
      if (
        !isMountedRef.current ||
        sessionIdRef.current !== requestedSessionId ||
        resolveActiveBackendId() !== requestedBackendId
      ) {
        return;
      }
      const errMsg = formatMessagesLoadError(err);
      setMessagesLoadState((prev) => {
        if (
          prev.sessionId === requestedSessionId &&
          prev.backendId === requestedBackendId &&
          prev.status === "ready"
        ) {
          return prev;
        }
        return {
          sessionId: requestedSessionId,
          backendId: requestedBackendId,
          status: "error",
          error: errMsg,
          fromCache: false,
        };
      });
    }
  };

  const loadAgents = async () => {
    const data = await listAgentConnections();
    setAgentConnections(data);
  };

  const pendingStreamDeltaRef = useRef("");
  const pendingThoughtDeltaRef = useRef("");
  const streamFlushRafRef = useRef<number | null>(null);
  const lastStreamFlushMsRef = useRef(0);

  const commitStreamingBuffers = useCallback(() => {
    const textDelta = pendingStreamDeltaRef.current;
    const thoughtDelta = pendingThoughtDeltaRef.current;
    pendingStreamDeltaRef.current = "";
    pendingThoughtDeltaRef.current = "";
    lastStreamFlushMsRef.current = Date.now();

    if (textDelta) {
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (
          last &&
          last.role === "assistant" &&
          last.id.startsWith("streaming-")
        ) {
          return [
            ...prev.slice(0, -1),
            { ...last, content: last.content + textDelta },
          ];
        }
        return [
          ...prev,
          {
            id: `streaming-${Date.now()}`,
            session_id: sessionIdRef.current,
            role: "assistant",
            content: textDelta,
            created_at: new Date().toISOString(),
          },
        ];
      });
    }
    if (thoughtDelta) {
      setStreamingThought((prev) => prev + thoughtDelta);
    }
  }, []);

  const flushStreamingBuffers = useCallback(() => {
    if (streamFlushRafRef.current !== null) {
      window.cancelAnimationFrame(streamFlushRafRef.current);
      streamFlushRafRef.current = null;
    }
    if (pendingStreamDeltaRef.current || pendingThoughtDeltaRef.current) {
      commitStreamingBuffers();
    }
  }, [commitStreamingBuffers]);

  const scheduleStreamingFlush = useCallback(() => {
    if (streamFlushRafRef.current !== null) return;
    const now = Date.now();
    if (
      typeof window.requestAnimationFrame !== "function" ||
      now - lastStreamFlushMsRef.current >= 16
    ) {
      commitStreamingBuffers();
      return;
    }
    streamFlushRafRef.current = window.requestAnimationFrame(() => {
      streamFlushRafRef.current = null;
      commitStreamingBuffers();
    });
  }, [commitStreamingBuffers]);

  useEffect(() => {
    pendingStreamDeltaRef.current = "";
    pendingThoughtDeltaRef.current = "";
    if (streamFlushRafRef.current !== null) {
      window.cancelAnimationFrame(streamFlushRafRef.current);
      streamFlushRafRef.current = null;
    }
    return () => {
      pendingStreamDeltaRef.current = "";
      pendingThoughtDeltaRef.current = "";
      if (streamFlushRafRef.current !== null) {
        window.cancelAnimationFrame(streamFlushRafRef.current);
        streamFlushRafRef.current = null;
      }
    };
  }, [session.id]);

  const appendStreamingDelta = (delta: string) => {
    if (!delta) return;
    pendingStreamDeltaRef.current += delta;
    scheduleStreamingFlush();
  };

  const appendStreamingThought = (delta: string) => {
    if (!delta) return;
    pendingThoughtDeltaRef.current += delta;
    scheduleStreamingFlush();
  };

  const agentHasBtw = availableCommands.some(
    (cmd) => cmd.name.toLowerCase() === "btw",
  );

  const matchLocalBtw = (raw: string): { question: string } | null => {
    if (!onBtwQuestion) return null;
    const match = raw.match(/^\/(helix:btw|btw)(?:\s+([\s\S]+))?$/i);
    if (!match) return null;
    const cmdName = match[1].toLowerCase();
    if (cmdName === "btw" && agentHasBtw) return null;
    return { question: (match[2] ?? "").trim() };
  };

  const buildBtwContext = (msgs: Message[]): string => {
    const relevant = msgs
      .filter(
        (m) =>
          (m.role === "user" || m.role === "assistant") && m.content.trim(),
      )
      .slice(-12);
    if (relevant.length === 0) return "";

    const formatted = relevant.map((m) => {
      const speaker = m.role === "user" ? "User" : "Assistant";
      const trimmed = m.content.trim();
      const body =
        trimmed.length > 1500 ? `${trimmed.slice(0, 1500)}…` : trimmed;
      return `${speaker}: ${body}`;
    });

    const selected: string[] = [];
    let totalLen = 0;
    for (let i = formatted.length - 1; i >= 0; i--) {
      const entry = formatted[i];
      const nextLen = totalLen + entry.length + (selected.length > 0 ? 2 : 0);
      if (nextLen > 8000 && selected.length > 0) break;
      selected.unshift(entry);
      totalLen = nextLen;
    }
    return selected.join("\n\n");
  };

  useEffect(() => {
    const el = composerInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    if (isMobileCompactComposer) return;
    const maxHeight = isInactiveTile ? 96 : 200;
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, [input, isInactiveTile, isMobileCompactComposer]);

  const handleClearComposerText = useCallback(() => {
    resetPromptHistoryNavigation();
    if (isMobileViewport && !isInactiveTile) {
      setIsMobileComposerExpanded(true);
    }
    setInput("");
    setComposerCursor(0);
    setMentionDismissed(false);
    setSlashDismissed(false);
    setMacroDismissed(false);
    setSkillDismissed(false);
    const el = composerInputRef.current;
    if (el) {
      el.style.height = "auto";
      if (!isMobileViewport) {
        el.focus();
      }
    }
  }, [
    isInactiveTile,
    isMobileViewport,
    resetPromptHistoryNavigation,
    setInput,
  ]);

  const launchWorkflowRun = async (
    launchPayload: StartWorkflowRunInput,
    options?: { resetOnceDispatch?: boolean },
  ): Promise<boolean> => {
    setError(null);
    setIsLaunchingWorkflow(true);
    try {
      let effectivePayload = launchPayload;
      let spawnedChildSessionId: string | null = null;
      if (isCaptainSession && onOpenSession) {
        const targetProjectId =
          launchPayload.projectId ??
          selectedWorkflow?.projectId ??
          session.project_id ??
          null;
        const childTitle = selectedWorkflow
          ? deriveWorkflowRunTitle(selectedWorkflow, launchPayload.inputs, {
              workflowId: launchPayload.workflowId,
              goalOverride: launchPayload.goalOverride,
            })
          : deriveWorkflowRunTitle(null, null, {
              workflowId: launchPayload.workflowId,
            });
        const workerNodeId = launchPayload.workerNodeId;
        const workerOptions =
          workerNodeId && workerNodeId.toLowerCase() !== "local"
            ? { workerNodeId }
            : undefined;
        const child = await createSession(
          targetProjectId,
          childTitle,
          launchPayload.agentConnectionId ?? undefined,
          workerOptions,
          undefined,
          session.id,
        );
        spawnedChildSessionId = child.id;
        effectivePayload = {
          ...launchPayload,
          sessionId: child.id,
          projectId: targetProjectId,
        };
      }
      const run = await startWorkflowRun(effectivePayload);
      const launchedInChildSession = Boolean(spawnedChildSessionId);
      if (spawnedChildSessionId) {
        onOpenSession?.(spawnedChildSessionId);
      }
      setWorkflowPreflight(null);
      setWorkflowPreviewError(null);
      setWorkflowPresetUnavailableReasons((prev) =>
        Object.keys(prev).length === 0 ? prev : {},
      );
      if (
        !launchedInChildSession &&
        sessionIdRef.current === session.id &&
        run.session_id === session.id
      ) {
        setActiveTeamworkRun(run);
        setTeamworkTasks([]);
        setTeamworkNotes([]);
        setTeamworkStats(null);
        setTeamworkArtifacts([]);
        setTeamworkDrawerTab("board");
        setShowTeamworkDrawer(true);
      }
      setComposerNotice({
        message: t("workflows:composer.launchStarted", {
          name: selectedWorkflow?.name ?? launchPayload.workflowId,
        }),
      });
      setInput("");
      setComposerCursor(0);
      setAttachments([]);
      setQuotedSnippets([]);
      setAttachedMacros([]);
      setAttachedSkill(null);
      setAttachedSlashCommand(null);
      setAttachedWorkstreams([]);
      setBrowserComments([]);
      setDiffComments([]);
      setFileResults([]);
      clearSelectedWorkflow();
      if (options?.resetOnceDispatch) {
        setCaptainDispatchTarget(createDefaultDispatchTargetDraft());
      }
      if (isMobileViewport) {
        setOpenMenu(null);
        setIsMobileComposerExpanded(false);
        composerInputRef.current?.blur();
      } else if (openMenu === "dispatch-target" || openMenu === "teamwork") {
        setOpenMenu(null);
      }
      onTeamworkStarted?.();
      if (
        !launchedInChildSession &&
        sessionIdRef.current === session.id &&
        run.session_id === session.id
      ) {
        getTeamworkRunSnapshot?.(run.id)
          ?.then((snap) => {
            applyTeamworkSnapshot(snap, run.id);
          })
          .catch(() => {});
        void loadMessages();
      }
      return true;
      } catch (err) {
        setWorkflowPreflight(null);
        setError(
          t("workflows:composer.launchFailed", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        return false;
      } finally {
      if (mountedRef.current) {
        setIsLaunchingWorkflow(false);
      }
    }
  };

  const handleWorkflowPreflightConfirm = async () => {
    const pending = workflowPreflight;
    if (!pending) return;
    const errors = pending.preview.errors ?? [];
    const requiresConfirmation = Boolean(
      pending.preview.requiresFallbackConfirmation,
    );
    if (requiresConfirmation && !pending.confirmedFallback) return;
    if (errors.length > 0 && !requiresConfirmation) return;
    const payload: StartWorkflowRunInput = requiresConfirmation
      ? { ...pending.payload, bindingPolicyOverride: "fallback" }
      : pending.payload;
    await launchWorkflowRun(payload, {
      resetOnceDispatch: pending.resetOnceDispatch,
    });
  };

  type SendOverride =
    | string
    | {
        text: string;
        persistedUserContent?: string | null;
        promptText?: string | null;
        attachments: PromptAttachment[];
        quotedSnippets: string[];
        browserComments: BrowserElementComment[];
        diffComments?: DiffLineComment[];
        replyToCard?: SentReplyToCardBadge;
        fromQueue?: boolean;
      };

  const send = async (override?: SendOverride) => {
    if (isReadOnlyChildSession) return;
    const stringOverride = typeof override === "string" ? override : null;
    const payloadOverride =
      override && typeof override === "object" ? override : null;
    const usingOverride = stringOverride !== null || payloadOverride !== null;
    const fromQueue = Boolean(payloadOverride?.fromQueue);
    if (!usingOverride && isConnectingAgent) return;
    if (!fromQueue) {
      onDraftActivity?.();
      if (teamworkCanvasTab === "dag") {
        setTeamworkCanvasTab("chat");
      }
      pendingScrollRestoreRef.current = null;
      clearUserFollowPause();
      isNearBottomRef.current = true;
      pendingForceScrollToBottomRef.current = true;
      setShowJumpToLatest(false);
      setHasUnreadBelow(false);
      setSessionScrollState(sessionIdRef.current, {
        scrollTop: messagesContainerRef.current?.scrollHeight ?? 0,
        isNearBottom: true,
        visibleMessageCount: visibleMessageCountRef.current,
      });
    }
    const rawText =
      stringOverride !== null
        ? stringOverride.trim()
        : payloadOverride !== null
          ? payloadOverride.text.trim()
          : input.trim();
    const { command: resolvedCommand, remainingText: rawTextAfterCommand } =
      resolveAgentSlashCommandInvocation(
        usingOverride ? null : attachedSlashCommand,
        rawText,
        allSlashCommands,
      );
    const { skill: resolvedSkill, remainingText: rawTextAfterSkill } =
      resolveSkillInvocation(
        usingOverride ? null : attachedSkill,
        rawTextAfterCommand,
        agentSkills,
      );
    const currentAttachedMacros = usingOverride ? [] : attachedMacros;
    const expandedMacroText = composeMessageWithMacros(
      currentAttachedMacros,
      rawTextAfterSkill,
      chatMacros,
    );
    const { macros: sentMacroBadges, displayText: displayTextAfterMacros } =
      resolveMacroBadgesForDisplay(
        currentAttachedMacros,
        rawTextAfterSkill,
        chatMacros,
        expandedMacroText,
      );
    const textWithSkill = resolvedSkill
      ? expandedMacroText
        ? `/${resolvedSkill.name} ${expandedMacroText}`
        : `/${resolvedSkill.name}`
      : expandedMacroText;
    const text = resolvedCommand
      ? textWithSkill
        ? `/${resolvedCommand.name} ${textWithSkill}`
        : `/${resolvedCommand.name}`
      : textWithSkill;
    if (!usingOverride) {
      const historyBaseText =
        currentAttachedMacros.length > 0 ? rawTextAfterSkill : textWithSkill;
      const historyEntryText = resolvedCommand
        ? historyBaseText
          ? `/${resolvedCommand.name} ${historyBaseText}`
          : `/${resolvedCommand.name}`
        : historyBaseText;
      if (historyEntryText.trim().length > 0) {
        addPromptHistoryEntry(historyEntryText);
      }
      resetPromptHistoryNavigation();
    }
    const sentChatBadges: ChatMessageBadges = {};
    if (resolvedCommand) {
      sentChatBadges.command = {
        name: resolvedCommand.name,
        description: resolvedCommand.description || undefined,
      };
    }
    if (resolvedSkill) {
      sentChatBadges.skill = {
        name: resolvedSkill.name,
        description: resolvedSkill.description || undefined,
      };
    }
    if (sentMacroBadges.length > 0) {
      sentChatBadges.macros = sentMacroBadges;
    }
    const pendingAttachments =
      stringOverride !== null
        ? []
        : payloadOverride !== null
          ? [...payloadOverride.attachments]
          : [...attachments];
    const pendingQuotes =
      stringOverride !== null
        ? []
        : payloadOverride !== null
          ? [...payloadOverride.quotedSnippets]
          : [...quotedSnippets];
    if (pendingQuotes.length > 0) {
      sentChatBadges.quotes = pendingQuotes.map((quoteText) => ({
        text: quoteText,
      }));
    }
    const pendingWorkstreams =
      stringOverride !== null || payloadOverride !== null || !isCaptainSession
        ? []
        : [...attachedWorkstreams];
    if (pendingWorkstreams.length > 0) {
      sentChatBadges.workstreams = pendingWorkstreams.map((ws) => {
        const live = captainWorkstreams.find(
          (item) => item.sessionId === ws.sessionId,
        );
        return toSentWorkstreamBadge(live ?? ws);
      });
    }
    if (payloadOverride?.replyToCard) {
      sentChatBadges.replyToCard = payloadOverride.replyToCard;
    }
    const pendingDispatchOverride =
      isCaptainSession && !fromQueue ? activeCaptainDispatchOverride : null;
    const pendingDispatchPersistence = captainDispatchTarget.persistence;
    if (pendingDispatchOverride) {
      const dispatchSummary = formatDispatchTargetSummary(
        pendingDispatchOverride,
        {
          local: t("captain:dispatchTarget.tabs.local"),
          remote: t("captain:dispatchTarget.tabs.remote"),
          cloudAcp: t("captain:dispatchTarget.tabs.cloudAcp"),
        },
      );
      if (dispatchSummary.summary) {
        sentChatBadges.dispatchTarget = {
          summary: dispatchSummary.summary,
          destination: pendingDispatchOverride.destination ?? undefined,
          tone: dispatchSummary.tone,
          workerNodeName: pendingDispatchOverride.workerNodeName ?? undefined,
          projectName: pendingDispatchOverride.projectName ?? undefined,
          agentName: pendingDispatchOverride.agentName ?? undefined,
          modelLabel:
            pendingDispatchOverride.modelLabel ??
            pendingDispatchOverride.model ??
            undefined,
        };
      }
    }
    const pendingBrowserComments =
      stringOverride !== null
        ? []
        : payloadOverride !== null
          ? [...payloadOverride.browserComments]
          : [...browserComments];
    const pendingDiffComments =
      stringOverride !== null
        ? []
        : payloadOverride !== null
          ? [...(payloadOverride.diffComments ?? [])]
          : [...diffComments];

    const localBtw = matchLocalBtw(text);
    if (localBtw) {
      const context = buildBtwContext(messages);
      if (!usingOverride) {
        setInput("");
        setFileResults([]);
        setSlashDismissed(false);
      }
      setError(null);
      try {
        await onBtwQuestion?.({
          question: localBtw.question,
          agentConnectionId: selectedAgentId,
          context: context || undefined,
        });
      } catch (err) {
        setError(String(err));
      }
      return;
    }

    const renameMatch = text.match(/^\/rename(?:\s+([\s\S]+))?$/i);
    if (renameMatch) {
      if (!usingOverride) {
        setInput("");
        setFileResults([]);
        setSlashDismissed(false);
      }
      setError(null);
      const nextTitle = (renameMatch[1] ?? "").trim();
      if (!nextTitle) {
        setDraftTitle(title);
        setIsEditingTitle(true);
        return;
      }
      try {
        const updated = await updateSessionTitle(session.id, nextTitle);
        setTitle(updated.title);
        setDraftTitle(updated.title);
        onSessionUpdated?.(updated);
      } catch (err) {
        setError(String(err));
      }
      return;
    }

    const newMatch = text.match(/^\/(helix:new|new|helix:clear|clear)$/i);
    if (newMatch && onNewSession) {
      const cmdName = newMatch[1].toLowerCase();
      const baseName = cmdName.startsWith("helix:")
        ? cmdName.slice("helix:".length)
        : cmdName;
      const agentHasCmd = availableCommands.some(
        (c) => c.name.toLowerCase() === baseName,
      );
      if (cmdName.startsWith("helix:") || !agentHasCmd) {
        if (!usingOverride) {
          setInput("");
          setFileResults([]);
          setSlashDismissed(false);
        }
        setError(null);
        try {
          await onNewSession();
        } catch (err) {
          setError(String(err));
        }
        return;
      }
    }

    const copyMatch = text.match(/^\/(helix:copy|copy)$/i);
    if (copyMatch) {
      const cmdName = copyMatch[1].toLowerCase();
      const agentHasCopy = availableCommands.some(
        (c) => c.name.toLowerCase() === "copy",
      );
      if (cmdName === "helix:copy" || !agentHasCopy) {
        if (!usingOverride) {
          setInput("");
          setFileResults([]);
          setSlashDismissed(false);
        }
        setError(null);
        const lastAssistant = [...messages]
          .reverse()
          .find((m) => m.role === "assistant" && m.content.trim().length > 0);
        if (!lastAssistant) {
          setError("No assistant reply to copy yet.");
          return;
        }
        try {
          await navigator.clipboard?.writeText(lastAssistant.content);
        } catch (err) {
          setError(String(err));
        }
        return;
      }
    }

    const wsCmdMatch = isCaptainSession
      ? text.match(/^\/(helix:ws|helix:workstream|ws|workstream)(?:\s+([\s\S]+))?$/i)
      : null;
    if (wsCmdMatch) {
      const cmdName = wsCmdMatch[1].toLowerCase();
      const baseName = cmdName.replace(/^helix:/, "");
      const agentHasWsCmd = availableCommands.some(
        (c) => c.name.toLowerCase() === baseName,
      );
      if (cmdName.startsWith("helix:") || !agentHasWsCmd) {
        const arg = (wsCmdMatch[2] ?? "").trim();
        setError(null);
        if (!arg) {
          setInput(`/${cmdName} `);
          setComposerCursor(cmdName.length + 2);
          setSlashDismissed(false);
          setSelectedSlashIndex(0);
          composerInputRef.current?.focus();
          return;
        }
        const matchedWs = parseSlashWorkstreamAutocomplete(
          `/${cmdName} ${arg}`,
          captainWorkstreams,
          { excludeSessionIds: attachedWorkstreamIds },
        )?.workstreams[0];
        if (matchedWs) {
          attachWorkstreamRef(matchedWs);
          if (!usingOverride) {
            setInput("");
            setComposerCursor(0);
            setFileResults([]);
            setSlashDismissed(true);
          }
          composerInputRef.current?.focus();
        } else {
          setError(t("captain:workstreamRefs.pickerEmpty"));
        }
        return;
      }
    }

    const projectCmdMatch = isWorkspaceCaptain
      ? text.match(/^\/(helix:p|helix:project|p|project)(?:\s+([\s\S]+))?$/i)
      : null;
    if (projectCmdMatch) {
      const cmdName = projectCmdMatch[1].toLowerCase();
      const baseName = cmdName.replace(/^helix:/, "");
      const agentHasProjectCmd = availableCommands.some(
        (c) => c.name.toLowerCase() === baseName,
      );
      if (cmdName.startsWith("helix:") || !agentHasProjectCmd) {
        const arg = (projectCmdMatch[2] ?? "").trim();
        setError(null);
        if (!arg) {
          setInput(`/${cmdName} `);
          setComposerCursor(cmdName.length + 2);
          setSlashDismissed(false);
          setSelectedSlashIndex(0);
          composerInputRef.current?.focus();
          return;
        }
        const matchedProject = parseSlashProjectAutocomplete(
          `/${cmdName} ${arg}`,
          projects ?? [],
        )?.projects[0];
        if (matchedProject) {
          handleCaptainDispatchTargetChange({
            ...captainDispatchTarget,
            projectId: matchedProject.id,
          });
          if (!usingOverride) {
            setInput("");
            setComposerCursor(0);
            setFileResults([]);
            setSlashDismissed(true);
          }
          composerInputRef.current?.focus();
        } else {
          setError(
            (projects ?? []).length === 0
              ? t("captain:projectTarget.pickerEmptyNone")
              : t("captain:projectTarget.pickerEmpty"),
          );
        }
        return;
      }
    }

    const linkCmdMatch = text.match(/^\/(helix:link|link)(?:\s+([\s\S]+))?$/i);
    if (linkCmdMatch) {
      const cmdName = linkCmdMatch[1].toLowerCase();
      const agentHasLink = availableCommands.some(
        (c) => c.name.toLowerCase() === "link",
      );
      if (cmdName === "helix:link" || !agentHasLink) {
        const arg = (linkCmdMatch[2] ?? "").trim();
        setError(null);
        if (!session.project_id) {
          setError("Link requires a session inside a project.");
          return;
        }
        if (!arg) {
          setInput(`/${cmdName} `);
          setSlashDismissed(false);
          setSelectedSlashIndex(0);
          composerInputRef.current?.focus();
          return;
        }
        if (!usingOverride) {
          setInput("");
          setFileResults([]);
          setSlashDismissed(false);
        }
        try {
          const matchedFromCache = parseSlashLinkAutocomplete(
            `/link ${arg}`,
            linkableItems,
          )?.items[0];
          if (matchedFromCache) {
            await linkItemToSession(matchedFromCache);
            return;
          }
          const pid = session.project_id;
          const binding =
            linkableBinding ?? (await getProjectSourceControl(pid));
          if (!binding) {
            setError(
              "No source control repository is configured for this project.",
            );
            return;
          }
          const prNumMatch = arg.match(/^pr\s*#?(\d+)$/i);
          if (prNumMatch) {
            const detail = await getPullRequest(pid, Number(prNumMatch[1]));
            await linkItemToSession(
              {
                kind: "pull_request",
                key: String(detail.summary.number),
                displayKey: `PR #${detail.summary.number}`,
                title: detail.summary.title,
                url: detail.summary.url,
                state: detail.summary.state,
                provider: detail.summary.provider,
              },
              binding,
            );
            return;
          }
          const issueKey = arg.replace(/^#/, "").trim();
          const detail = await getIssue(pid, issueKey);
          await linkItemToSession(
            {
              kind: "issue",
              key: detail.summary.key,
              displayKey: detail.summary.displayKey || `#${detail.summary.key}`,
              title: detail.summary.title,
              url: detail.summary.url,
              state: detail.summary.state,
              provider: detail.summary.provider,
            },
            binding,
          );
        } catch (err) {
          setError(String(err));
        }
        return;
      }
    }

    const prCmdMatch = text.match(/^\/(helix:pr|pr)(?:\s+([\s\S]+))?$/i);
    if (prCmdMatch) {
      const cmdName = prCmdMatch[1].toLowerCase();
      const agentHasPr = availableCommands.some(
        (c) => c.name.toLowerCase() === "pr",
      );
      if (cmdName === "helix:pr" || !agentHasPr) {
        if (!usingOverride) {
          setInput("");
          setFileResults([]);
          setSlashDismissed(false);
        }
        setError(null);
        if (!session.project_id) {
          setError("Create PR requires a session inside a project.");
          return;
        }
        try {
          const pid = session.project_id;
          let rawTitle = (prCmdMatch[2] ?? "").trim();
          let isDraft = false;
          if (/^draft(?:\s+|$)/i.test(rawTitle)) {
            isDraft = true;
            rawTitle = rawTitle.replace(/^draft\s*/i, "").trim();
          }
          const branch = await pushSessionGitBranch(session.id);
          const binding = await getProjectSourceControl(pid);
          const baseBranch = binding?.defaultBranch || "main";
          const links = await listSessionSourceControlLinks(session.id).catch(
            () => [],
          );
          const issueCloses = links
            .filter((l) => l.linkType === "issue")
            .map((l) =>
              l.provider === "azure_devops"
                ? `AB#${l.itemKey}`
                : `Closes #${l.itemKey}`,
            )
            .join("\n");
          const pr = await createPullRequest(
            pid,
            {
              title: rawTitle || title || branch,
              body: issueCloses,
              headBranch: branch,
              baseBranch,
              isDraft,
            },
            session.id,
          );
          notifySessionSourceControlLinksChanged(session.id);
          setComposerNotice({
            message: `Created ${isDraft ? "draft " : ""}PR #${pr.number}: ${pr.title}`,
            url: pr.url || undefined,
          });
        } catch (err) {
          setError(String(err));
        }
        return;
      }
    }

    const resumeMatch = text.match(/^\/resume(?:\s+([\s\S]+))?$/i);
    if (resumeMatch && onResumeSession) {
      const arg = (resumeMatch[1] ?? "").trim();
      setError(null);
      if (!arg) {
        const candidates = filterResumeTargets(
          resumableSessions,
          externalAcpSessions,
          session.id,
          "",
        );
        if (candidates.length === 0) {
          if (!usingOverride) {
            setInput("");
            setFileResults([]);
            setSlashDismissed(false);
          }
          setError("No previous sessions to resume.");
          return;
        }
        setInput("/resume ");
        setSlashDismissed(false);
        setSelectedSlashIndex(0);
        composerInputRef.current?.focus();
        return;
      }
      if (!usingOverride) {
        setInput("");
        setFileResults([]);
        setSlashDismissed(false);
      }
      const target = filterResumeTargets(
        resumableSessions,
        externalAcpSessions,
        session.id,
        arg,
      )[0];
      if (target) {
        await selectResumeTarget(target);
      } else {
        setError(`No previous session matching "${arg}".`);
      }
      return;
    }

    const wfCmdMatch =
      isTeamworkControlVisible && !isCaptainDispatchIncompatibleWithTeamwork
        ? text.match(
            /^\/(helix:wf|helix:workflow|wf|workflow)(?:\s+([\s\S]+))?$/i,
          )
        : null;
    if (wfCmdMatch) {
      const cmdName = wfCmdMatch[1].toLowerCase();
      const baseName = cmdName.replace(/^helix:/, "");
      const agentHasWfCmd = availableCommands.some(
        (c) => c.name.toLowerCase() === baseName,
      );
      if (cmdName.startsWith("helix:") || !agentHasWfCmd) {
        const arg = (wfCmdMatch[2] ?? "").trim();
        setError(null);
        if (!arg) {
          setInput(`/${cmdName} `);
          setComposerCursor(cmdName.length + 2);
          setSlashDismissed(false);
          setSelectedSlashIndex(0);
          composerInputRef.current?.focus();
          return;
        }
        const matchedWf = parseSlashWorkflowAutocomplete(
          `/${cmdName} ${arg}`,
          availableWorkflows,
          projects ?? [],
        )?.workflows[0];
        if (matchedWf) {
          selectSlashWorkflow(matchedWf);
        } else {
          setError(t("workflows:slash.emptyQuery", { query: arg }));
        }
        return;
      }
    }

    if (
      !usingOverride &&
      !fromQueue &&
      isWorkflowActiveChipVisible &&
      selectedWorkflow
    ) {
      if (isLaunchingWorkflow) return;
      const trimmedPrimaryText = text.trim();
      const validation = validateWorkflowInputs(
        selectedWorkflow,
        workflowInputs,
        trimmedPrimaryText,
      );
      if (!validation.valid) {
        setError(null);
        setWorkflowPreviewError(null);
        setWorkflowMissingKeys(validation.missingKeys);
        setShowWorkflowValidation(true);
        if (validation.missingKeys.length > 0) {
          const focusedNow = workflowLaunchBarRef.current?.focusFirstMissing();
          if (!focusedNow) {
            window.requestAnimationFrame(() => {
              workflowLaunchBarRef.current?.focusFirstMissing();
            });
          }
        } else if (validation.missingPrimary) {
          const focusedNow = workflowLaunchBarRef.current?.focusFirstMissing();
          if (!focusedNow) {
            composerInputRef.current?.focus();
          }
        }
        return;
      }

      const primaryInput = findPrimaryWorkflowInput(selectedWorkflow);
      const collectedInputs = collectWorkflowLaunchInputs(
        selectedWorkflow,
        workflowInputs,
        trimmedPrimaryText,
      );
      // RunDefaults = only explicit launch/dispatch selections. Ambient session
      // state (current model/configOptions/agent) is intentionally excluded so
      // the backend resolves `team.defaultModel` before runtime defaults.
      const explicitConfigOptions: Record<string, string> = {};
      if (pendingDispatchOverride?.model) {
        explicitConfigOptions.model = pendingDispatchOverride.model;
      }
      if (pendingDispatchOverride?.thoughtLevel) {
        explicitConfigOptions.thought_level =
          pendingDispatchOverride.thoughtLevel;
      }
      if (pendingDispatchOverride?.mode) {
        explicitConfigOptions.mode = pendingDispatchOverride.mode;
      }
      if (pendingDispatchOverride?.configOptions) {
        Object.assign(
          explicitConfigOptions,
          pendingDispatchOverride.configOptions,
        );
      }

      const resolvedLaunchProject = resolveWorkflowLaunchProject({
        workflow: selectedWorkflow,
        dispatchProjectId: pendingDispatchOverride?.projectId,
        sessionProjectId: session.project_id,
        projects,
      });
      const effectiveWorkerNodeId =
        pendingDispatchOverride?.destination === "local"
          ? null
          : (pendingDispatchOverride?.workerNodeId ??
            selectedWorkerNodeId ??
            session.worker_node_id ??
            null);
      const explicitAgentConnectionId = pendingDispatchOverride?.agentId ?? null;

      const launchPayload: StartWorkflowRunInput = {
        sessionId: session.id,
        workflowId: selectedWorkflow.workflowId,
        inputs: collectedInputs,
        projectId: resolvedLaunchProject.projectId,
        workingDir: resolvedLaunchProject.workingDir,
        // `team.preset` from the YAML is resolved (softly) on the backend;
        // only an explicit launch-bar override belongs in RunDefaults.
        presetId: workflowPresetOverrideId,
        workerNodeId: effectiveWorkerNodeId,
        goalOverride: primaryInput ? null : trimmedPrimaryText || null,
        agentConnectionId: explicitAgentConnectionId,
        configOptions:
          Object.keys(explicitConfigOptions).length > 0
            ? explicitConfigOptions
            : null,
      };
      const resetOnceDispatch = Boolean(
        pendingDispatchOverride && pendingDispatchPersistence === "once",
      );

      if (
        workflowPreflight &&
        workflowPreflight.confirmedFallback &&
        workflowPreflight.preview.requiresFallbackConfirmation &&
        JSON.stringify(workflowPreflight.payload) ===
          JSON.stringify(launchPayload)
      ) {
        await launchWorkflowRun(
          { ...launchPayload, bindingPolicyOverride: "fallback" },
          { resetOnceDispatch },
        );
        return;
      }

      if (typeof previewWorkflowRun === "function") {
        setError(null);
        setWorkflowPreviewError(null);
        setIsLaunchingWorkflow(true);
        let preview: WorkflowBindingPreview | null | undefined;
        try {
          preview = await previewWorkflowRun(launchPayload);
        } catch (err) {
          if (mountedRef.current) {
            setIsLaunchingWorkflow(false);
            setWorkflowPreviewError(
              err instanceof Error ? err.message : String(err),
            );
          }
          return;
        }
        if (!mountedRef.current) return;
        setIsLaunchingWorkflow(false);
        if (!preview || typeof preview !== "object") {
          await launchWorkflowRun(launchPayload, { resetOnceDispatch });
          return;
        }
        const errors = preview.errors ?? [];
        const warnings = preview.bindingWarnings ?? [];
        const report = preview.bindingReport ?? [];
        const presetIssues: Record<string, string> = {};
        for (const warning of warnings) {
          if (
            warning.code === "UNRESOLVED_TEAM_PRESET" &&
            warning.layer === "team.preset" &&
            warning.reference
          ) {
            presetIssues[warning.reference] = warning.reason;
          }
        }
        for (const error of errors) {
          if (error.code === "PRESET_NOT_FOUND") {
            const match = /'([^']+)'/.exec(error.message ?? "");
            if (match?.[1]) {
              presetIssues[match[1]] = error.message;
            }
          }
        }
        setWorkflowPresetUnavailableReasons(presetIssues);
        const requiresConfirmation = Boolean(
          preview.requiresFallbackConfirmation,
        );
        const hardBlocked = errors.length > 0 && !requiresConfirmation;
        const needsPanel =
          requiresConfirmation ||
          hardBlocked ||
          warnings.length > 0 ||
          (preview.policy === "fallback" && report.length > 0);
        if (needsPanel) {
          setWorkflowPreflight((existing) => ({
            payload: launchPayload,
            preview,
            confirmedFallback:
              existing &&
              existing.preview.requiresFallbackConfirmation &&
              JSON.stringify(existing.payload) ===
                JSON.stringify(launchPayload)
                ? existing.confirmedFallback
                : false,
            resetOnceDispatch,
          }));
          return;
        }
        setWorkflowPreflight(null);
        await launchWorkflowRun(launchPayload, { resetOnceDispatch });
        return;
      }

      await launchWorkflowRun(launchPayload, { resetOnceDispatch });
      return;
    }

    if (
      !text &&
      pendingAttachments.length === 0 &&
      pendingQuotes.length === 0 &&
      pendingBrowserComments.length === 0 &&
      pendingDiffComments.length === 0
    ) {
      return;
    }

    const configCmdMatch = text.match(/^\/([a-zA-Z0-9:_-]+)(?:\s+([\s\S]+))?$/);
    if (configCmdMatch) {
      const [, cmdName, rawArg = ""] = configCmdMatch;
      const matchedConfigOpt = resolveConfigOptionForCommand(
        cmdName,
        configOptions,
      );
      if (matchedConfigOpt) {
        if (!usingOverride) {
          setInput("");
          setAttachments([]);
          setQuotedSnippets([]);
          setAttachedMacros([]);
          setAttachedSkill(null);
          setAttachedSlashCommand(null);
          setAttachedWorkstreams([]);
          setBrowserComments([]);
          setDiffComments([]);
          setFileResults([]);
        }
        setError(null);
        const trimmedArg = rawArg.trim();
        if (!trimmedArg) {
          setOpenMenu(matchedConfigOpt.id);
          return;
        }
        const choice = matchConfigChoice(matchedConfigOpt, trimmedArg);
        if (choice) {
          await changeConfigOption(matchedConfigOpt.id, choice.value);
          return;
        }
        const availableNames = matchedConfigOpt.options
          .slice(0, 6)
          .map((c) => c.name)
          .join(", ");
        setError(
          `No ${matchedConfigOpt.name.toLowerCase()} matching "${trimmedArg}".${availableNames ? ` Available: ${availableNames}` : ""}`,
        );
        setOpenMenu(matchedConfigOpt.id);
        return;
      }
    }

    const quoteBlock = pendingQuotes
      .map((q) =>
        q
          .split(/\r?\n/)
          .map((line) => `> ${line}`)
          .join("\n"),
      )
      .join("\n\n");
    const combinedText = quoteBlock
      ? text
        ? `${quoteBlock}\n\n${text}`
        : quoteBlock
      : text;

    const browserCommentsForAgent = formatBrowserCommentsForAgent(
      pendingBrowserComments,
    );
    const diffCommentsForAgent = formatDiffCommentsForAgent(pendingDiffComments);
    const commentsForAgent = [browserCommentsForAgent, diffCommentsForAgent]
      .filter(Boolean)
      .join("\n\n");
    let promptTextForAgent =
      fromQueue &&
      typeof payloadOverride?.promptText === "string" &&
      payloadOverride.promptText.length > 0
        ? payloadOverride.promptText
        : commentsForAgent
          ? combinedText
            ? `${commentsForAgent}\n\n${combinedText}`
            : commentsForAgent
          : combinedText;
    if (!fromQueue && pendingWorkstreams.length > 0) {
      promptTextForAgent = prependWorkstreamPromptContext(
        promptTextForAgent,
        pendingWorkstreams,
        captainWorkstreams,
        { workerNodeNames: workerNodeNamesById },
      );
    }

    const displayText =
      displayTextAfterMacros ||
      (pendingQuotes.length === 0
        ? pendingAttachments
            .map((a) =>
              isImageAttachment(a)
                ? `[Image: ${a.name ?? a.mimeType}]`
                : `[File: ${a.name ?? a.mimeType}]`,
            )
            .join(" ")
        : "");

    const persistedUserContent =
      fromQueue &&
      typeof payloadOverride?.persistedUserContent === "string" &&
      payloadOverride.persistedUserContent.length > 0
        ? payloadOverride.persistedUserContent
        : encodeBrowserCommentsForMessage(
            pendingBrowserComments,
            encodeDiffCommentsForMessage(
              pendingDiffComments,
              encodeChatBadgesForMessage(sentChatBadges, displayText),
            ),
          );

    const isTeamworkPlanningOrSynthesizing = Boolean(
      activeTeamworkRun &&
        (activeTeamworkRun.status === "planning" ||
          activeTeamworkRun.status === "synthesizing"),
    );

    const isPendingDispatchTeamworkCompatible =
      isDispatchOverrideTeamworkCompatible(pendingDispatchOverride);
    const effectiveCaptainTeamworkEnabled =
      isCaptainSession && teamworkEnabled && isPendingDispatchTeamworkCompatible;

    const activeCaptainTeamworkPreset =
      effectiveCaptainTeamworkEnabled && teamworkConfig.presetId
        ? (teamPresets.find((p) => p.id === teamworkConfig.presetId) ?? null)
        : null;
    let captainExecutionPreference: PromptExecutionPreference | undefined;
    if (isCaptainSession && !fromQueue) {
      if (effectiveCaptainTeamworkEnabled) {
        captainExecutionPreference = {
          requestTeamwork: true,
          teamPresetId:
            activeCaptainTeamworkPreset?.id ??
            teamworkConfig.presetId ??
            null,
          teamPresetName: activeCaptainTeamworkPreset?.name ?? null,
          ...(pendingDispatchOverride
            ? { dispatchTargetOverride: pendingDispatchOverride }
            : {}),
        };
      } else if (
        isPendingDispatchTeamworkCompatible &&
        activeSettings.captainDelegationPreference !== "auto"
      ) {
        captainExecutionPreference = {
          requestTeamwork: false,
          delegationPreference: activeSettings.captainDelegationPreference,
          ...(pendingDispatchOverride
            ? { dispatchTargetOverride: pendingDispatchOverride }
            : {}),
        };
      } else if (pendingDispatchOverride) {
        captainExecutionPreference = {
          requestTeamwork: false,
          dispatchTargetOverride: pendingDispatchOverride,
        };
      }
    }

    const resetCaptainTeamworkToggle = () => {
      if (!isCaptainSession) return;
      setTeamworkEnabled(false);
      setTeamworkConfig((prev) => ({
        ...prev,
        presetId: null,
        autoRoles: true,
      }));
    };

    const clearOneShotCaptainDispatchTarget = (expectedSessionId: string) => {
      if (
        !pendingDispatchOverride ||
        pendingDispatchPersistence !== "once" ||
        !mountedRef.current ||
        sessionIdRef.current !== expectedSessionId
      ) {
        return;
      }
      setCaptainDispatchTarget(createDefaultDispatchTargetDraft());
    };

    const teamMatch = text.match(/^\/(helix:team|team)(?:\s+([\s\S]+))?$/i);
    if (teamMatch && isCaptainSession && !isPendingDispatchTeamworkCompatible) {
      setError(t("captain:dispatchTarget.teamwork.unavailableForCloudAcp"));
      return;
    }

    if (
      (isLoadingRef.current ||
        isLocalSendInFlightRef.current ||
        (isCaptainSession && Boolean(captainLiveStateRef.current?.activeTurnKind))) &&
      !fromQueue &&
      !isTeamworkPlanningOrSynthesizing
    ) {
      const queueSessionId = session.id;
      const queuedCaptainPreferenceBlock = captainExecutionPreference
        ? buildCaptainExecutionPreferenceBlock(captainExecutionPreference)
        : "";
      const queuedPromptText = queuedCaptainPreferenceBlock
        ? `${queuedCaptainPreferenceBlock}${promptTextForAgent}`
        : promptTextForAgent;
      const queueInput: PendingMessageInput = {
        text,
        persistedUserContent,
        promptText: queuedPromptText,
        attachments: pendingAttachments,
        quotedSnippets: pendingQuotes,
        browserComments: pendingBrowserComments,
        diffComments: pendingDiffComments,
      };
      if (captainExecutionPreference?.requestTeamwork) {
        resetCaptainTeamworkToggle();
      }
      clearOneShotCaptainDispatchTarget(queueSessionId);
      if (openMenu === "dispatch-target") {
        setOpenMenu(null);
      }
      if (!usingOverride) {
        setInput("");
        setAttachments([]);
        setQuotedSnippets([]);
        setAttachedMacros([]);
        setAttachedSkill(null);
        setAttachedSlashCommand(null);
        setAttachedWorkstreams([]);
        setBrowserComments([]);
        setDiffComments([]);
        setFileResults([]);
        setSlashDismissed(false);
        setMentionDismissed(false);
        setWorkstreamDismissed(false);
      }
      setError(null);
      await enqueuePendingWithOptimisticFeedback(queueSessionId, queueInput);
      return;
    }

    if (!fromQueue && !backendPendingQueueActiveRef.current) {
      setPendingQueuePaused(session.id, false);
    }

    if (!usingOverride) {
      setInput("");
      setAttachments([]);
      setQuotedSnippets([]);
      setAttachedMacros([]);
      setAttachedSkill(null);
      setAttachedSlashCommand(null);
      setAttachedWorkstreams([]);
      setBrowserComments([]);
      setDiffComments([]);
      setFileResults([]);
      if (isMobileViewport) {
        setOpenMenu(null);
        setIsMobileComposerExpanded(false);
        composerInputRef.current?.blur();
      } else if (openMenu === "dispatch-target") {
        setOpenMenu(null);
      }
    }
    setError(null);
    setStreamingThought("");
    setShowThought(false);
    setLiveActivityPhase("working");

    const buildInheritedSessionConfigOptions = (): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const opt of configOptions) {
        if (opt.id && opt.currentValue) {
          out[opt.id] = opt.currentValue;
        }
      }
      return out;
    };

    const launchTeamworkRun = async (goalPrompt: string) => {
      setTeamPresetModalState(null);
      setTeamworkCanvasTab("chat");
      clearUserFollowPause();
      isNearBottomRef.current = true;
      pendingScrollRestoreRef.current = null;
      setShowJumpToLatest(false);
      setHasUnreadBelow(false);
      pendingForceScrollToBottomRef.current = true;
      scrollToBottomInstant();
      onTeamworkStarted?.();
      const useAutoRoles =
        Boolean(teamworkConfig.autoRoles) && !teamworkConfig.presetId;
      const inheritedConfigOptions = buildInheritedSessionConfigOptions();
      const effectiveTeamworkWorkerNodeId =
        selectedWorkerNodeId ?? session.worker_node_id ?? null;
      if (
        selectedWorkerNodeId &&
        session.worker_node_id !== selectedWorkerNodeId
      ) {
        const boundSession = await handoffSessionWorker({
          sessionId: session.id,
          targetWorkerNodeId: selectedWorkerNodeId,
          remoteWorkingDir: pendingRemoteWorkingDir,
          remoteSyncMode: pendingRemoteSyncMode,
          agentConnectionId: selectedRemoteAgentId || null,
          contextMode: "fresh",
          saveProjectMapping: pendingRemoteSyncMode === "existing_path",
        });
        onSessionUpdated?.(boundSession);
      }
      const run = await startTeamworkRun({
        sessionId: session.id,
        goalPrompt,
        presetId: useAutoRoles ? null : teamworkConfig.presetId,
        roles: useAutoRoles ? undefined : teamworkConfig.roles,
        maxParallelWorkers: teamworkConfig.maxParallelWorkers,
        maxRetries: teamworkConfig.maxRetries,
        autoRunPlan: teamworkConfig.autoRunPlan,
        autoApproveWorkers: teamworkConfig.autoApproveWorkers,
        autoMergeWorktrees: teamworkConfig.autoMergeWorktrees !== false,
        autoRoles: useAutoRoles,
        inheritedConfigOptions,
        workerNodeId: effectiveTeamworkWorkerNodeId,
        remoteWorkingDir:
          session.remote_working_dir ?? pendingRemoteWorkingDir ?? null,
        remoteSyncMode:
          ((session.remote_sync_mode ??
            pendingRemoteSyncMode ??
            null) as import("../types").RemoteSyncMode | null),
      });
      if (sessionIdRef.current !== session.id || run.session_id !== session.id) {
        return;
      }
      pendingForceScrollToBottomRef.current = true;
      setActiveTeamworkRun(run);
      setTeamworkTasks([]);
      setTeamworkNotes([]);
      setTeamworkStats(null);
      setTeamPresetModalState(null);
      setTeamworkDrawerTab("board");
      setShowTeamworkDrawer(true);
      void loadMessages();
      clearUserFollowPause();
      isNearBottomRef.current = true;
      setShowJumpToLatest(false);
      setHasUnreadBelow(false);
      scrollToBottomInstant();
    };

    if (teamMatch) {
      clearSelectedWorkflow();
      const goalArg = (teamMatch[2] ?? "").trim();
      if (isCaptainSession) {
        if (!goalArg) {
          setTeamworkEnabled(true);
          setTeamworkConfig((prev) => ({
            ...prev,
            presetId: null,
            autoRoles: true,
          }));
          return;
        }
        captainExecutionPreference = {
          requestTeamwork: true,
          teamPresetId:
            activeCaptainTeamworkPreset?.id ??
            teamworkConfig.presetId ??
            null,
          teamPresetName: activeCaptainTeamworkPreset?.name ?? null,
          ...(pendingDispatchOverride
            ? { dispatchTargetOverride: pendingDispatchOverride }
            : {}),
        };
        promptTextForAgent = goalArg;
      } else {
        setTeamworkEnabled(true);
        if (!goalArg) {
          openCurrentTeamModal();
          return;
        }
        if (activeTeamworkRun) {
          setPendingTeamworkGoal(goalArg);
          return;
        }
        try {
          await launchTeamworkRun(goalArg);
        } catch (e) {
          setError(String(e));
        }
        return;
      }
    }

    const browseMatch = text.match(/^\/(helix:browse|browse)(?:\s+(.+))?$/i);
    if (browseMatch) {
      const cmdName = browseMatch[1].toLowerCase();
      const agentHasBrowse = availableCommands.some(
        (c) => c.name.toLowerCase() === "browse",
      );
      if (cmdName === "helix:browse" || !agentHasBrowse) {
        openSidePanelTab("browser");
        const rawArgs = (browseMatch[2] ?? "").trim();
        const [rawUrl = "", ...restParts] = rawArgs
          ? rawArgs.split(/\s+/)
          : [""];
        const followUp = restParts.join(" ").trim();
        if (rawUrl) {
          const target = /^https?:\/\//i.test(rawUrl)
            ? rawUrl
            : `https://${rawUrl}`;
          try {
            const next = await browserOpen(target, session.id);
            setBrowserState(normalizeBrowserState(next));
          } catch (err) {
            setError(String(err));
            return;
          }
          if (!followUp) return;
          promptTextForAgent = `I have opened ${target} in the integrated browser. ${followUp}`;
        } else {
          return;
        }
      }
    }

    if (pendingParentContext) {
      promptTextForAgent = `Context from the parent conversation "${pendingParentContext.title}" (read-only background for this side question):\n\n${pendingParentContext.context}\n\nSide question:\n${promptTextForAgent}`;
      setPendingParentContext(null);
    }

    if (
      activeTeamworkRun &&
      (activeTeamworkRun.status === "planning" ||
        activeTeamworkRun.status === "synthesizing")
    ) {
      try {
        await addTeamworkNote(
          activeTeamworkRun.id,
          "handoff",
          promptTextForAgent,
        );
        setTeamworkDrawerTab("feed");
        setShowTeamworkDrawer(true);
      } catch (e) {
        setError(String(e));
      }
      return;
    }

    if (
      !isCaptainSession &&
      teamworkEnabled &&
      (!activeTeamworkRun ||
        (activeTeamworkRun.status !== "running" &&
          activeTeamworkRun.status !== "paused" &&
          activeTeamworkRun.status !== "failed"))
    ) {
      if (activeTeamworkRun) {
        setPendingTeamworkGoal(promptTextForAgent);
        return;
      }
      try {
        await launchTeamworkRun(promptTextForAgent);
      } catch (e) {
        setError(String(e));
      }
      return;
    }

    if (captainExecutionPreference?.requestTeamwork) {
      resetCaptainTeamworkToggle();
    }

    const turnSessionId = session.id;
    const retryPayload: OptimisticRetryPayload = {
      rawText: text,
      persistedUserContent,
      promptTextForAgent,
      attachments: pendingAttachments,
      quotedSnippets: pendingQuotes,
      browserComments: pendingBrowserComments,
      diffComments: pendingDiffComments,
      captainExecutionPreference,
      pendingWorkstreams,
      persistedMessageId: null,
      clearOneShotDispatchTargetOnSuccess: Boolean(
        pendingDispatchOverride && pendingDispatchPersistence === "once",
      ),
      usingOverride,
    };
    const optimisticEntry = createOptimisticUserMessage({
      sessionId: turnSessionId,
      payload: retryPayload,
      baselineServerMessages: messagesRef.current,
    });
    upsertOptimisticMessage(turnSessionId, optimisticEntry);
    if (!fromQueue) {
      clearUserFollowPause();
      isNearBottomRef.current = true;
      setShowJumpToLatest(false);
      setHasUnreadBelow(false);
      scrollToBottomInstant();
    }
    await executeOptimisticSend(turnSessionId, optimisticEntry);
  };

  const executeOptimisticSend = async (
    turnSessionId: string,
    entry: OptimisticUserMessage,
  ) => {
    const payload = entry.payload;
    const isSameSession = () =>
      mountedRef.current && sessionIdRef.current === turnSessionId;
    const restorePendingWorkstreams = () => {
      if (
        payload.usingOverride ||
        payload.pendingWorkstreams.length === 0 ||
        !isSameSession()
      ) {
        return;
      }
      setAttachedWorkstreams((prev) => {
        const existingIds = new Set(prev.map((w) => w.sessionId));
        const toRestore = payload.pendingWorkstreams.filter(
          (w) => !existingIds.has(w.sessionId),
        );
        return toRestore.length > 0 ? [...toRestore, ...prev] : prev;
      });
    };
    const clearOneShotDispatchIfNeeded = () => {
      if (!payload.clearOneShotDispatchTargetOnSuccess || !isSameSession()) {
        return;
      }
      setCaptainDispatchTarget(createDefaultDispatchTargetDraft());
    };
    if (isSameSession()) {
      isLocalSendInFlightRef.current = true;
      setIsLocalSendInFlight(true);
    }
    let startedPromptTurn = false;
    let keepLoadingAfterDrop = false;
    let turnErrored = false;
    let persistedMessageId = payload.persistedMessageId;
    let createdMsg: Message | null = null;
    try {
      const effectiveWorkerNodeId =
        selectedWorkerNodeId ?? session.worker_node_id ?? null;
      if (!persistedMessageId) {
        if (
          selectedWorkerNodeId &&
          session.worker_node_id !== selectedWorkerNodeId
        ) {
          const boundSession = await handoffSessionWorker({
            sessionId: turnSessionId,
            targetWorkerNodeId: selectedWorkerNodeId,
            remoteWorkingDir: pendingRemoteWorkingDir,
            remoteSyncMode: pendingRemoteSyncMode,
            agentConnectionId: selectedRemoteAgentId || null,
            contextMode: "fresh",
            saveProjectMapping: pendingRemoteSyncMode === "existing_path",
          });
          onSessionUpdated?.(boundSession);
        } else if (
          !effectiveWorkerNodeId &&
          pendingWorktree &&
          session.project_id &&
          !session.worktree_path
        ) {
          const wtSession = await createSessionWorktree(turnSessionId);
          onSessionUpdated?.(wtSession);
          if (isSameSession()) {
            setPendingWorktree(false);
          }
          void refreshSessionGitBranch(wtSession.id);
        }
        if (payload.attachments.length > 0) {
          createdMsg = await createMessage(
            turnSessionId,
            "user",
            payload.persistedUserContent,
            payload.attachments,
          );
        } else {
          createdMsg = await createMessage(
            turnSessionId,
            "user",
            payload.persistedUserContent,
          );
        }
        if (createdMsg?.id) {
          persistedMessageId = createdMsg.id;
          updateOptimisticMessage(turnSessionId, entry.clientId, (curr) => ({
            ...curr,
            payload: { ...curr.payload, persistedMessageId },
          }));
        }
        const loaded = await loadMessages().catch(() => null);
        if (
          loaded === null &&
          createdMsg &&
          createdMsg.id &&
          createdMsg.content &&
          isSameSession()
        ) {
          const persistedCopy = createdMsg;
          setMessages((prev) =>
            prev.some((m) => m.id === persistedCopy.id)
              ? prev
              : [...prev, persistedCopy],
          );
        }
      }

      if (!effectiveWorkerNodeId && !selectedAgentId) {
        removeOptimisticMessage(turnSessionId, entry.clientId);
        await createMessage(
          turnSessionId,
          "assistant",
          "Select an ACP agent from the dropdown to get a real response.",
        );
        await loadMessages();
        return;
      }

      removeOptimisticMessage(turnSessionId, entry.clientId);
      startedPromptTurn = true;
      if (isSameSession()) {
        backendDispatchedTurnRef.current = false;
        isLoadingRef.current = true;
        setLiveFallbackSkipped(null);
        setIsLoading(true);
        setToolCalls([]);
        setLiveSubagents([]);
        setLiveCompactions([]);
        setPlanEntries([]);
        setExpandedToolCalls({});
        setExpandedToolCallGroups({});
        turnTimingRef.current = {
          turnStartMs: Date.now(),
          firstTokenRecorded: false,
          turnTtftMs: null,
          turnSteps: 0,
          turnToolMs: 0,
          activeToolStarts: new Map(),
          seenToolIds: new Set(),
        };
      }
      try {
        if (isSameSession()) {
          setPendingContextMode(null);
        }
        if (payload.captainExecutionPreference) {
          await sendPrompt(
            turnSessionId,
            payload.promptTextForAgent,
            payload.attachments.length > 0 ? payload.attachments : undefined,
            payload.captainExecutionPreference,
          );
        } else {
          await sendPrompt(
            turnSessionId,
            payload.promptTextForAgent,
            payload.attachments.length > 0 ? payload.attachments : undefined,
          );
        }
        clearOneShotDispatchIfNeeded();
        removeOptimisticMessage(turnSessionId, entry.clientId);
        // Streaming updates append live; once stopped we persist happened on the backend.
        const refreshed = await loadMessages();
        if (isSameSession()) {
          if (turnStartedAtRef.current !== null) {
            const duration = Date.now() - turnStartedAtRef.current;
            const lastAssistant = [...refreshed]
              .reverse()
              .find((m) => m.role === "assistant");
            if (lastAssistant) {
              setResponseDurations((prev) => ({
                ...prev,
                [lastAssistant.id]: duration,
              }));
            }
          }
          setToolCalls([]);
          setLiveSubagents([]);
          setLiveCompactions([]);
          setPlanEntries([]);
        }
      } catch (e) {
        const markOptimisticFailed = () => {
          upsertOptimisticMessage(turnSessionId, {
            ...entry,
            status: "failed",
            errorMessage: formatOptimisticSendError(
              e,
              t("optimistic.requestFailed"),
            ),
            payload: {
              ...payload,
              persistedMessageId,
            },
          });
          if (isSameSession()) {
            setError(null);
          }
        };
        try {
          const live = await getSessionLiveState?.(turnSessionId).catch(
            () => null,
          );
          if (live?.isRunning) {
            clearOneShotDispatchIfNeeded();
            keepLoadingAfterDrop = true;
            if (isSameSession()) {
              setStreamingThought(live.streamingThought ?? "");
              setToolCalls((live.toolCalls ?? []).map(capLiveToolCall));
              setPlanEntries(live.plan ?? []);
              setLiveSubagents(normalizeLiveSubagents(live.subagents ?? []));
              setLiveCompactions(live.compactions ?? []);
              setPendingPermissions(live.pendingPermissions ?? []);
              if (live.streamingText) {
                setMessages((prev) => {
                  const last = prev[prev.length - 1];
                  if (last && last.id.startsWith("streaming-")) {
                    return [
                      ...prev.slice(0, -1),
                      { ...last, content: live.streamingText },
                    ];
                  }
                  return [
                    ...prev,
                    {
                      id: "streaming-hydrated",
                      session_id: turnSessionId,
                      role: "assistant",
                      content: live.streamingText,
                      created_at: new Date().toISOString(),
                    },
                  ];
                });
              }
              setError(null);
            }
          } else {
            turnErrored = true;
            if (isSameSession()) {
              setToolCalls([]);
              setLiveSubagents([]);
              setPlanEntries([]);
            }
            const backendIdForLoad = resolveActiveBackendId();
            const requestSeq = ++loadMessagesRequestSeqRef.current;
            const refreshed = await listMessagesForSession(turnSessionId);
            const safeRefreshed = Array.isArray(refreshed) ? refreshed : [];
            if (
              isMountedRef.current &&
              sessionIdRef.current === turnSessionId &&
              resolveActiveBackendId() === backendIdForLoad &&
              requestSeq >= loadMessagesRequestSeqRef.current
            ) {
              lastCachedPersistedSigRef.current =
                computePersistedMessagesSignature(
                  backendIdForLoad,
                  turnSessionId,
                  safeRefreshed,
                );
              setCachedSessionMessages(
                backendIdForLoad,
                turnSessionId,
                safeRefreshed,
              );
              setMessages(safeRefreshed);
              setMessagesLoadedForSessionId(turnSessionId);
              setMessagesLoadState({
                sessionId: turnSessionId,
                backendId: backendIdForLoad,
                status: "ready",
                error: null,
                fromCache: false,
              });
            }
            const last = safeRefreshed[safeRefreshed.length - 1];
            const hasBackendOutcome =
              (last && (last.role === "error" || last.role === "assistant")) ||
              Boolean(getPendingQueueState(turnSessionId).priorityId);
            if (hasBackendOutcome) {
              if (last?.role === "error") {
                restorePendingWorkstreams();
              }
              if (isSameSession()) {
                setError(null);
              }
            } else {
              markOptimisticFailed();
            }
          }
        } catch {
          turnErrored = true;
          if (isSameSession()) {
            setToolCalls([]);
            setLiveSubagents([]);
            setPlanEntries([]);
          }
          if (getPendingQueueState(turnSessionId).priorityId) {
            if (isSameSession()) {
              setError(null);
            }
          } else {
            markOptimisticFailed();
          }
        }
      }
    } catch (outerErr) {
      turnErrored = true;
      upsertOptimisticMessage(turnSessionId, {
        ...entry,
        status: "failed",
        errorMessage: formatOptimisticSendError(
          outerErr,
          t("optimistic.requestFailed"),
        ),
        payload: {
          ...payload,
          persistedMessageId,
        },
      });
      if (isSameSession()) {
        setError(null);
      }
    } finally {
      if (isSameSession()) {
        isLocalSendInFlightRef.current = false;
        setIsLocalSendInFlight(false);
      }
      if (startedPromptTurn && !keepLoadingAfterDrop) {
        const handedOffToBackendTurn =
          isSameSession() &&
          (backendDispatchedTurnRef.current ||
            (isCaptainSession &&
              Boolean(captainLiveStateRef.current?.activeTurnKind)));
        if (!handedOffToBackendTurn && isSameSession()) {
          isLoadingRef.current = false;
          setIsLoading(false);
          setPendingPermissions([]);
        }
        void refreshSessionGitBranch(turnSessionId);
        if (!backendPendingQueueActiveRef.current && !handedOffToBackendTurn) {
          if (turnErrored) {
            const q = getPendingQueueState(turnSessionId);
            if (!q.priorityId && q.items.length > 0) {
              setPendingQueuePaused(turnSessionId, true);
            }
          }
          if (isSameSession()) {
            const allowAutoDrain = !turnErrored;
            queueMicrotask(() => {
              if (mountedRef.current && sessionIdRef.current === turnSessionId) {
                drainPendingRef.current({ allowAutoDrain });
              }
            });
          }
        }
      }
    }
  };

  const handleRetryOptimisticMessage = async (clientId: string) => {
    if (isReadOnlyChildSession || isConnectingAgent) return;
    const targetSessionId = session.id;
    const list = optimisticMessagesBySessionRef.current[targetSessionId] ?? [];
    const target = list.find((item) => item.clientId === clientId);
    if (!target || target.status !== "failed") return;

    if (
      isLoadingRef.current ||
      isLocalSendInFlightRef.current ||
      (isCaptainSession && Boolean(captainLiveStateRef.current?.activeTurnKind))
    ) {
      removeOptimisticMessage(targetSessionId, clientId);
      const retryCaptainPrefBlock = target.payload.captainExecutionPreference
        ? buildCaptainExecutionPreferenceBlock(
            target.payload.captainExecutionPreference,
          )
        : "";
      const retryPromptText = retryCaptainPrefBlock
        ? `${retryCaptainPrefBlock}${target.payload.promptTextForAgent}`
        : target.payload.promptTextForAgent;
      const queueInput: PendingMessageInput = {
        text: target.payload.rawText,
        persistedUserContent: target.payload.persistedUserContent,
        promptText: retryPromptText,
        attachments: target.payload.attachments,
        quotedSnippets: target.payload.quotedSnippets,
        browserComments: target.payload.browserComments,
        diffComments: target.payload.diffComments,
      };
      if (
        target.payload.clearOneShotDispatchTargetOnSuccess &&
        mountedRef.current &&
        sessionIdRef.current === targetSessionId
      ) {
        setCaptainDispatchTarget(createDefaultDispatchTargetDraft());
      }
      await enqueuePendingWithOptimisticFeedback(targetSessionId, queueInput);
      return;
    }

    const nowMs = Date.now();
    const retryingEntry: OptimisticUserMessage = {
      ...target,
      status: "sending",
      errorMessage: null,
      createdAt: new Date(nowMs).toISOString(),
      createdAtMs: nowMs,
      baselineServerMessageIds: new Set(messagesRef.current.map((m) => m.id)),
    };
    setError(null);
    setStreamingThought("");
    setShowThought(false);
    setLiveActivityPhase("working");
    pendingScrollRestoreRef.current = null;
    clearUserFollowPause();
    isNearBottomRef.current = true;
    pendingForceScrollToBottomRef.current = true;
    setShowJumpToLatest(false);
    setHasUnreadBelow(false);
    upsertOptimisticMessage(targetSessionId, retryingEntry);
    scrollToBottomInstant();
    await executeOptimisticSend(targetSessionId, retryingEntry);
  };

  const handleRestoreOptimisticMessage = (clientId: string) => {
    const targetSessionId = session.id;
    const list = optimisticMessagesBySessionRef.current[targetSessionId] ?? [];
    const target = list.find((item) => item.clientId === clientId);
    if (!target) return;
    setInput(target.payload.rawText);
    if (target.payload.attachments.length > 0) {
      setAttachments(target.payload.attachments);
    }
    if (target.payload.quotedSnippets.length > 0) {
      setQuotedSnippets(target.payload.quotedSnippets);
    }
    if (target.payload.browserComments.length > 0) {
      setBrowserComments(target.payload.browserComments);
    }
    if (target.payload.diffComments.length > 0) {
      setDiffComments(target.payload.diffComments);
    }
    if (isCaptainSession && target.payload.pendingWorkstreams.length > 0) {
      setAttachedWorkstreams((prev) => {
        const existingIds = new Set(prev.map((w) => w.sessionId));
        const toRestore = target.payload.pendingWorkstreams.filter(
          (w) => !existingIds.has(w.sessionId),
        );
        return toRestore.length > 0 ? [...toRestore, ...prev] : prev;
      });
    }
    removeOptimisticMessage(targetSessionId, clientId);
    if (isMobileViewport) {
      setIsMobileComposerExpanded(true);
    }
    window.requestAnimationFrame(() => composerInputRef.current?.focus());
  };

  const handleCopyOptimisticMessage = async (clientId: string) => {
    const targetSessionId = session.id;
    const list = optimisticMessagesBySessionRef.current[targetSessionId] ?? [];
    const target = list.find((item) => item.clientId === clientId);
    if (!target) return;
    const textToCopy = target.payload.rawText || target.message.content;
    try {
      await navigator.clipboard?.writeText(textToCopy);
      setCopiedOptimisticId(clientId);
      setTimeout(() => {
        setCopiedOptimisticId((curr) => (curr === clientId ? null : curr));
      }, 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDismissOptimisticMessage = (clientId: string) => {
    removeOptimisticMessage(session.id, clientId);
  };

  drainPendingRef.current = ({ allowAutoDrain }) => {
    if (!mountedRef.current) return;
    if (backendPendingQueueActiveRef.current) return;
    if (isLoadingRef.current || isLocalSendInFlightRef.current) return;
    if (isConnectingAgent) return;
    const next = dequeueNextPendingMessage(session.id, { allowAutoDrain });
    if (!next) return;
    clearSendNowWatchdog();
    void send({
      text: next.text,
      persistedUserContent: next.persistedUserContent ?? undefined,
      promptText: next.promptText ?? undefined,
      attachments: next.attachments,
      quotedSnippets: next.quotedSnippets,
      browserComments: next.browserComments,
      diffComments: next.diffComments ?? [],
      fromQueue: true,
    });
  };

  useEffect(() => {
    if (backendPendingQueueActiveRef.current) return;
    if (liveStateHydratedSessionId !== session.id) return;
    if (isLoading || isLocalSendInFlight || isConnectingAgent) return;
    if (pendingCancelError) return;
    if (pendingQueue.items.length === 0) return;
    if (pendingQueue.paused && !pendingQueue.priorityId) return;

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      if (!mountedRef.current || sessionIdRef.current !== session.id) return;
      if (backendPendingQueueActiveRef.current) return;
      drainPendingRef.current({ allowAutoDrain: !pendingQueue.paused });
    });
    return () => {
      cancelled = true;
    };
  }, [
    session.id,
    liveStateHydratedSessionId,
    isLoading,
    isLocalSendInFlight,
    isConnectingAgent,
    pendingCancelError,
    pendingQueue.items.length,
    pendingQueue.paused,
    pendingQueue.priorityId,
  ]);

  const handleRemovePending = async (id: string) => {
    const removeSessionId = session.id;
    if (inFlightOptimisticPendingIdsRef.current[removeSessionId]?.has(id)) {
      return;
    }
    try {
      const nextState = await apiRemovePendingMessage?.(removeSessionId, id);
      if (isPendingQueueStateResponse(nextState)) {
        backendPendingQueueActiveRef.current = true;
        applyBackendPendingQueueState(removeSessionId, nextState);
        if (getPendingQueueState(removeSessionId).priorityId === null) {
          clearSendNowWatchdog();
        }
        return;
      }
    } catch {
      if (backendPendingQueueActiveRef.current) {
        return;
      }
    }
    removePendingMessage(removeSessionId, id);
    if (getPendingQueueState(removeSessionId).priorityId === null) {
      clearSendNowWatchdog();
    }
  };

  armBackendSendNowWatchdogRef.current = (
    targetSessionId: string,
    messageId: string,
  ) => {
    clearSendNowWatchdog();
    sendNowWatchdogRef.current = setTimeout(() => {
      sendNowWatchdogRef.current = null;
      if (!mountedRef.current || sessionIdRef.current !== targetSessionId) {
        return;
      }
      if (getPendingQueueState(targetSessionId).priorityId !== messageId) {
        return;
      }
      void Promise.all([
        Promise.resolve(getPendingMessages?.(targetSessionId)).catch(
          () => null,
        ),
        Promise.resolve(getSessionLiveState?.(targetSessionId)).catch(
          () => null,
        ),
      ]).then(async ([refreshed, live]) => {
        if (!mountedRef.current || sessionIdRef.current !== targetSessionId) {
          return;
        }
        if (isPendingQueueStateResponse(refreshed)) {
          replacePendingQueueState(targetSessionId, refreshed);
          if (getPendingQueueState(targetSessionId).priorityId !== messageId) {
            if (!refreshed.items.some((item) => item.id === messageId)) {
              setError(null);
              setPendingCancelError(null);
              void loadMessages();
            }
            return;
          }
        }
        if (getPendingQueueState(targetSessionId).priorityId !== messageId) {
          return;
        }

        const timeoutMsg =
          "Timed out waiting for the active turn to stop. Click Send now to retry.";

        if (!live?.isRunning) {
          if (!isLocalSendInFlightRef.current) {
            isLoadingRef.current = false;
            setIsLoading(false);
            setPendingPermissions([]);
          }
          try {
            const retried = await apiSendPendingMessageNow?.(
              targetSessionId,
              messageId,
            );
            if (
              !mountedRef.current ||
              sessionIdRef.current !== targetSessionId
            ) {
              return;
            }
            if (isPendingQueueStateResponse(retried)) {
              replacePendingQueueState(targetSessionId, retried);
              if (
                getPendingQueueState(targetSessionId).priorityId !== messageId
              ) {
                setError(null);
                setPendingCancelError(null);
                if (!retried.items.some((item) => item.id === messageId)) {
                  void loadMessages();
                }
                return;
              }
            }
          } catch (e) {
            if (
              !mountedRef.current ||
              sessionIdRef.current !== targetSessionId
            ) {
              return;
            }
            setPendingPriorityMessage(targetSessionId, null);
            const errMsg = e instanceof Error ? e.message : String(e);
            setPendingCancelError(errMsg);
            setError(errMsg);
            return;
          }
          setPendingPriorityMessage(targetSessionId, null);
          setPendingCancelError(timeoutMsg);
          setError(timeoutMsg);
          return;
        }

        setPendingPriorityMessage(targetSessionId, null);
        setPendingCancelError(timeoutMsg);
        setError(timeoutMsg);
      });
    }, SEND_NOW_WATCHDOG_MS);
  };

  const handleSendNow = async (id: string) => {
    if (isConnectingAgent) return;
    const sendNowSessionId = session.id;
    if (inFlightOptimisticPendingIdsRef.current[sendNowSessionId]?.has(id)) {
      return;
    }
    clearSendNowWatchdog();
    setError(null);
    setPendingCancelError(null);
    try {
      const nextState = await apiSendPendingMessageNow?.(sendNowSessionId, id);
      if (isPendingQueueStateResponse(nextState)) {
        backendPendingQueueActiveRef.current = true;
        applyBackendPendingQueueState(sendNowSessionId, nextState);
        if (getPendingQueueState(sendNowSessionId).priorityId === id) {
          armBackendSendNowWatchdogRef.current(sendNowSessionId, id);
        }
        return;
      }
    } catch (e) {
      clearSendNowWatchdog();
      if (backendPendingQueueActiveRef.current) {
        const errMsg = e instanceof Error ? e.message : String(e);
        setPendingCancelError(errMsg);
        setError(errMsg);
        try {
          const refreshed = await getPendingMessages?.(sendNowSessionId);
          if (
            mountedRef.current &&
            sessionIdRef.current === sendNowSessionId &&
            isPendingQueueStateResponse(refreshed)
          ) {
            replacePendingQueueState(sendNowSessionId, {
              ...refreshed,
              priorityId:
                refreshed.priorityId === id ? null : refreshed.priorityId,
            });
          } else {
            setPendingPriorityMessage(sendNowSessionId, null);
          }
        } catch {
          setPendingPriorityMessage(sendNowSessionId, null);
        }
        return;
      }
    }
    const currentlyBusy =
      isLoadingRef.current || isLocalSendInFlightRef.current;
    if (!currentlyBusy) {
      const next = dequeuePendingMessageById(sendNowSessionId, id);
      if (next) {
        void send({
          text: next.text,
          persistedUserContent: next.persistedUserContent ?? undefined,
          promptText: next.promptText ?? undefined,
          attachments: next.attachments,
          quotedSnippets: next.quotedSnippets,
          browserComments: next.browserComments,
          diffComments: next.diffComments ?? [],
          fromQueue: true,
        });
      }
      return;
    }

    if (!setPendingPriorityMessage(sendNowSessionId, id)) return;
    clearSendNowWatchdog();
    try {
      await cancelPrompt(sendNowSessionId);
    } catch (e) {
      setPendingPriorityMessage(sendNowSessionId, null);
      const errMsg = e instanceof Error ? e.message : String(e);
      setPendingCancelError(errMsg);
      setError(errMsg);
      try {
        const live = await getSessionLiveState?.(sendNowSessionId).catch(
          () => null,
        );
        if (
          mountedRef.current &&
          sessionIdRef.current === sendNowSessionId &&
          !live?.isRunning &&
          !isLocalSendInFlightRef.current
        ) {
          isLoadingRef.current = false;
          setIsLoading(false);
          setPendingPermissions([]);
        }
      } catch {
        // ignore live state probe failure
      }
      return;
    }
    if (
      mountedRef.current &&
      sessionIdRef.current === sendNowSessionId &&
      !isLoadingRef.current &&
      !isLocalSendInFlightRef.current
    ) {
      drainPendingRef.current({ allowAutoDrain: false });
      return;
    }

    if (!isLocalSendInFlightRef.current) {
      try {
        const live = await getSessionLiveState?.(sendNowSessionId).catch(
          () => null,
        );
        if (
          mountedRef.current &&
          sessionIdRef.current === sendNowSessionId &&
          !live?.isRunning
        ) {
          isLoadingRef.current = false;
          setIsLoading(false);
          setPendingPermissions([]);
          drainPendingRef.current({ allowAutoDrain: false });
          return;
        }
      } catch {
        // fall through to watchdog
      }
    }

    sendNowWatchdogRef.current = setTimeout(() => {
      sendNowWatchdogRef.current = null;
      if (!mountedRef.current || sessionIdRef.current !== sendNowSessionId) {
        return;
      }
      const q = getPendingQueueState(sendNowSessionId);
      if (q.priorityId !== id) return;
      void Promise.resolve(getSessionLiveState?.(sendNowSessionId))
        .catch(() => null)
        .then((live) => {
          if (
            !mountedRef.current ||
            sessionIdRef.current !== sendNowSessionId
          ) {
            return;
          }
          if (getPendingQueueState(sendNowSessionId).priorityId !== id) return;
          const timeoutMsg =
            "Timed out waiting for the active turn to stop. Click Send now to retry.";
          if (!live?.isRunning && !isLocalSendInFlightRef.current) {
            isLoadingRef.current = false;
            setIsLoading(false);
            setPendingPermissions([]);
            drainPendingRef.current({ allowAutoDrain: false });
            if (getPendingQueueState(sendNowSessionId).priorityId === id) {
              setPendingPriorityMessage(sendNowSessionId, null);
              setPendingCancelError(timeoutMsg);
              setError(timeoutMsg);
            }
          } else {
            setPendingPriorityMessage(sendNowSessionId, null);
            setPendingCancelError(timeoutMsg);
            setError(timeoutMsg);
          }
        });
    }, SEND_NOW_WATCHDOG_MS);
  };

  const handleStop = async () => {
    if (isStoppingRef.current) return;
    const stopSessionId = session.id;
    isStoppingRef.current = true;
    setIsStopping(true);
    setPendingCancelError(null);
    if (sendNowWatchdogRef.current) {
      clearTimeout(sendNowWatchdogRef.current);
      sendNowWatchdogRef.current = null;
    }
    if (backendPendingQueueActiveRef.current) {
      try {
        const pausedState = await apiSetPendingQueuePaused?.(
          stopSessionId,
          true,
        );
        if (isPendingQueueStateResponse(pausedState)) {
          replacePendingQueueState(stopSessionId, pausedState);
        }
      } catch {
        // cancelPrompt below will also pause the backend queue
      }
    } else {
      setPendingQueuePaused(stopSessionId, true);
      setPendingPriorityMessage(stopSessionId, null);
    }
    try {
      await cancelPrompt(stopSessionId);
      if (!isLocalSendInFlightRef.current) {
        const live = await getSessionLiveState?.(stopSessionId).catch(
          () => null,
        );
        if (
          mountedRef.current &&
          sessionIdRef.current === stopSessionId &&
          !live?.isRunning
        ) {
          isLoadingRef.current = false;
          setIsLoading(false);
          isStoppingRef.current = false;
          setIsStopping(false);
          setPendingPermissions([]);
        }
      }
    } catch (e) {
      if (mountedRef.current && sessionIdRef.current === stopSessionId) {
        isStoppingRef.current = false;
        setIsStopping(false);
      }
      const errMsg = e instanceof Error ? e.message : String(e);
      setError(errMsg);
      try {
        const live = await getSessionLiveState?.(stopSessionId).catch(
          () => null,
        );
        if (
          mountedRef.current &&
          sessionIdRef.current === stopSessionId &&
          !live?.isRunning &&
          !isLocalSendInFlightRef.current
        ) {
          isLoadingRef.current = false;
          setIsLoading(false);
          setPendingPermissions([]);
        }
      } catch {
        // ignore live state probe failure
      }
    }
  };

  const handleAttachFiles = async (files: FileList | File[]) => {
    const targetSessionId = session.id;
    const { loaded, oversizedNames, failedNames } =
      await processFilesToAttachments(files, targetSessionId);
    if (oversizedNames.length > 0 && sessionIdRef.current === targetSessionId) {
      setError(`File too large (max 20 MB): ${oversizedNames.join(", ")}`);
    }
    if (failedNames.length > 0 && sessionIdRef.current === targetSessionId) {
      setError(`Failed to read file: ${failedNames.join(", ")}`);
    }
    if (loaded.length === 0) return;
    if (sessionIdRef.current === targetSessionId) {
      setAttachments((prev) => [...prev, ...loaded]);
      onDraftActivity?.();
    } else {
      setSessionDraftAttachments(targetSessionId, [
        ...getSessionDraftAttachments(targetSessionId),
        ...loaded,
      ]);
    }
  };

  useEffect(() => {
    if (!isDraggingFiles) return;
    const clearDragState = () => setIsDraggingFiles(false);
    window.addEventListener("dragend", clearDragState);
    window.addEventListener("drop", clearDragState);
    window.addEventListener("blur", clearDragState);
    return () => {
      window.removeEventListener("dragend", clearDragState);
      window.removeEventListener("drop", clearDragState);
      window.removeEventListener("blur", clearDragState);
    };
  }, [isDraggingFiles]);

  const handlePaneDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    setIsDraggingFiles(true);
  };

  const handlePaneDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
    if (!isDraggingFiles) {
      setIsDraggingFiles(true);
    }
  };

  const handlePaneDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDraggingFiles(false);
    }
  };

  const handlePaneDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDraggingFiles(false);
    const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer);
    if (skippedDirectories.length > 0) {
      setError(
        `Folders cannot be attached directly: ${skippedDirectories.join(", ")}`,
      );
    }
    if (files.length > 0) {
      if (isMobileViewport && !isInactiveTile) {
        setIsMobileComposerExpanded(true);
      }
      void handleAttachFiles(files);
      composerInputRef.current?.focus();
    }
  };

  const activeSlashToken = findActiveSlashToken(input, composerCursor);
  const allSlashCommands = buildSlashCommands({
    availableCommands,
    configOptions,
    hasBtw: Boolean(onBtwQuestion),
    hasNewSession: Boolean(onNewSession),
    hasResume: Boolean(onResumeSession),
    hasSourceControl: Boolean(session.project_id),
    hasWorkflows:
      isTeamworkControlVisible && !isCaptainDispatchIncompatibleWithTeamwork,
    isCaptain: isCaptainSession,
    isWorkspaceCaptain,
    projectCommandDescription: t("captain:projectTarget.slashCommandDesc"),
    projectAliasDescription: t("captain:projectTarget.slashCommandAliasDesc"),
    agentSkills,
  });
  const matchingSlashCommands = activeSlashToken
    ? allSlashCommands.filter((cmd) =>
        cmd.name.toLowerCase().includes(activeSlashToken.query.toLowerCase()),
      )
    : [];
  const slashArgMatch = parseSlashArgAutocomplete(input, configOptions);
  const slashResumeMatch = onResumeSession
    ? parseSlashResumeAutocomplete(
        input,
        resumableSessions,
        session.id,
        externalAcpSessions,
      )
    : null;
  const slashLinkMatch = session.project_id
    ? parseSlashLinkAutocomplete(input, linkableItems)
    : null;
  const slashWorkstreamMatch = isCaptainSession
    ? parseSlashWorkstreamAutocomplete(input, captainWorkstreams, {
        excludeSessionIds: attachedWorkstreamIds,
      })
    : null;
  const slashWorkflowMatch =
    isTeamworkControlVisible && !isCaptainDispatchIncompatibleWithTeamwork
      ? parseSlashWorkflowAutocomplete(
          input,
          availableWorkflows,
          projects ?? [],
        )
      : null;
  const rawSlashProjectMatch = isWorkspaceCaptain
    ? parseSlashProjectAutocomplete(input, projects ?? [], composerCursor)
    : null;
  const slashProjectMatch =
    rawSlashProjectMatch &&
    (rawSlashProjectMatch.commandName.toLowerCase().startsWith("helix:") ||
      !availableCommands.some(
        (c) =>
          c.name.toLowerCase() ===
          rawSlashProjectMatch.commandName.toLowerCase(),
      ))
      ? rawSlashProjectMatch
      : null;
  const isSlashArgOpen =
    slashArgMatch !== null &&
    !slashDismissed &&
    slashArgMatch.choices.length > 0;
  const isSlashResumeOpen =
    slashResumeMatch !== null &&
    !slashDismissed &&
    slashResumeMatch.targets.length > 0;
  const isSlashLinkOpen =
    slashLinkMatch !== null &&
    !slashDismissed &&
    (linkableLoading || slashLinkMatch.items.length > 0);
  const isSlashWorkstreamOpen =
    slashWorkstreamMatch !== null && !slashDismissed;
  const isSlashWorkflowOpen =
    slashWorkflowMatch !== null && !slashDismissed;
  const isSlashProjectOpen =
    slashProjectMatch !== null && !slashDismissed;
  const isSlashCommandOpen =
    activeSlashToken !== null &&
    !slashDismissed &&
    matchingSlashCommands.length > 0;
  const isSlashOpen =
    !workflowPreflight &&
    !isLaunchingWorkflow &&
    (isSlashCommandOpen ||
      isSlashArgOpen ||
      isSlashResumeOpen ||
      isSlashLinkOpen ||
      isSlashWorkstreamOpen ||
      isSlashWorkflowOpen ||
      isSlashProjectOpen);
  const activeSlashCount = isSlashArgOpen
    ? slashArgMatch.choices.length
    : isSlashResumeOpen
      ? slashResumeMatch.targets.length
      : isSlashLinkOpen
        ? slashLinkMatch.items.length
        : isSlashWorkstreamOpen
          ? slashWorkstreamMatch.workstreams.length
          : isSlashWorkflowOpen
            ? slashWorkflowMatch.workflows.length
            : isSlashProjectOpen
              ? slashProjectMatch.projects.length
              : matchingSlashCommands.length;

  useEffect(() => {
    setSelectedSlashIndex(0);
  }, [
    matchingSlashCommands.length,
    activeSlashToken?.query,
    slashArgMatch?.commandName,
    slashArgMatch?.query,
    slashArgMatch?.choices.length,
    slashResumeMatch?.query,
    slashResumeMatch?.targets.length,
    slashLinkMatch?.query,
    slashLinkMatch?.items.length,
    slashWorkstreamMatch?.query,
    slashWorkstreamMatch?.workstreams.length,
    slashWorkflowMatch?.query,
    slashWorkflowMatch?.workflows.length,
    slashProjectMatch?.query,
    slashProjectMatch?.projects.length,
  ]);

  useEffect(() => {
    const el = slashWorkflowListRef.current;
    if (!isSlashWorkflowOpen || !el) {
      setSlashWorkflowMoreBelow(false);
      return;
    }
    el.scrollTop = 0;
    const update = () => {
      setSlashWorkflowMoreBelow(
        el.scrollHeight - el.scrollTop - el.clientHeight > 4,
      );
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [
    isSlashWorkflowOpen,
    slashWorkflowMatch?.query,
    slashWorkflowMatch?.workflows.length,
  ]);

  useEffect(() => {
    let cancelled = false;
    const loadMacros = () => {
      listChatMacros()
        .then((rows) => {
          if (!cancelled) setChatMacros(rows);
        })
        .catch(() => {
          if (!cancelled) setChatMacros([]);
        });
    };
    loadMacros();
    window.addEventListener(CHAT_MACROS_CHANGED_EVENT, loadMacros);
    return () => {
      cancelled = true;
      window.removeEventListener(CHAT_MACROS_CHANGED_EVENT, loadMacros);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const loadAgentSkills = () => {
      const req = listAgentSkills?.(session.project_id ?? null);
      if (!req) return;
      req
        .then((rows) => {
          if (!cancelled) setAgentSkills(Array.isArray(rows) ? rows : []);
        })
        .catch(() => {
          if (!cancelled) setAgentSkills([]);
        });
    };
    loadAgentSkills();
    window.addEventListener(AGENT_SKILLS_CHANGED_EVENT, loadAgentSkills);
    return () => {
      cancelled = true;
      window.removeEventListener(AGENT_SKILLS_CHANGED_EVENT, loadAgentSkills);
    };
  }, [session.project_id]);

  useEffect(() => {
    if (!composerNotice) return;
    const timer = window.setTimeout(() => setComposerNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [composerNotice]);

  const handleVoiceTranscript = useCallback(
    (transcript: string) => {
      const clean = transcript.trim();
      if (!clean) return;
      setInput((prev) => {
        const pos = Math.max(0, Math.min(composerCursor, prev.length));
        const before = prev.slice(0, pos);
        const after = prev.slice(pos);
        const needLeadingSpace = before.length > 0 && !/\s$/.test(before);
        const needTrailingSpace = after.length > 0 && !/^\s/.test(after);
        const inserted = `${needLeadingSpace ? " " : ""}${clean}${needTrailingSpace ? " " : ""}`;
        const nextCursor = before.length + inserted.length;
        window.requestAnimationFrame(() => {
          setComposerCursor(nextCursor);
          const el = composerInputRef.current;
          if (el) {
            el.focus();
            try {
              el.setSelectionRange(nextCursor, nextCursor);
            } catch {
              // ignore selection errors on detached inputs
            }
          }
        });
        return `${before}${inserted}${after}`;
      });
      onDraftActivity?.();
    },
    [composerCursor, onDraftActivity],
  );

  const handleVoiceNotice = useCallback(
    (notice: { kind: "info" | "error"; text: string }) => {
      setComposerNotice({
        message: notice.text,
      });
    },
    [],
  );

  useEffect(() => {
    if (isInactiveTile || !effectiveIsFocused || !voiceSupported) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "d"
      ) {
        e.preventDefault();
        voiceInputRef.current?.toggle();
        return;
      }
      if (e.key === "Escape" && voiceState.phase === "recording") {
        e.preventDefault();
        voiceInputRef.current?.discard();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isInactiveTile, effectiveIsFocused, voiceSupported, voiceState.phase]);

  const lastEscapeStopAtRef = useRef<number>(0);
  const sessionShortcutsRef = useRef<{
    toggleTerminal: () => void;
    toggleDiffReview: () => void;
    openModelPicker: () => void;
    stepEffort: (delta: -1 | 1) => void;
    handleStopShortcut: (e: KeyboardEvent) => void;
    shortcuts: AppSettings["workspaceShortcuts"];
  }>({
    toggleTerminal: () => {},
    toggleDiffReview: () => {},
    openModelPicker: () => {},
    stepEffort: () => {},
    handleStopShortcut: () => {},
    shortcuts: activeSettings.workspaceShortcuts,
  });

  const applyRemoteConfigOption = async (configId: string, value: string) => {
    setError(null);
    const previous = remoteConfigOptions;
    setRemoteConfigOptions((prev) =>
      prev.map((opt) =>
        opt.id === configId ? { ...opt, currentValue: value } : opt,
      ),
    );
    const boundRemoteAgentId =
      session.remote_agent_connection_id?.trim() ||
      activeWorkerNode?.defaultAgentConnectionId?.trim() ||
      "";
    if (
      !session.worker_node_id ||
      !boundRemoteAgentId ||
      selectedRemoteAgentId !== boundRemoteAgentId
    ) {
      return;
    }
    try {
      const updated = await setSessionConfigOption(session.id, configId, value);
      if (Array.isArray(updated)) {
        setRemoteConfigOptions(updated);
      }
    } catch (e) {
      setRemoteConfigOptions(previous);
      setError(String(e));
    }
  };

  const applySessionConfigChoice = (
    opt: SessionConfigOption,
    nextChoice: { value: string; name: string },
    noticeMessage: string,
  ) => {
    if (activeWorkerNode) {
      void applyRemoteConfigOption(opt.id, nextChoice.value);
    } else {
      void changeConfigOption(opt.id, nextChoice.value);
    }
    setComposerNotice({ message: noticeMessage });
  };

  sessionShortcutsRef.current = {
    shortcuts: activeSettings.workspaceShortcuts,
    toggleTerminal: () => {
      if (showSidePanel && sidePanelTab === "terminal") {
        setShowSidePanel(false);
      } else {
        openSidePanelTab("terminal");
      }
    },
    toggleDiffReview: () => {
      if (showSidePanel && sidePanelTab === "changes") {
        setShowSidePanel(false);
      } else {
        openSidePanelTab("changes");
      }
    },
    openModelPicker: () => {
      if (isLoading || isSwitchingContext) return;
      setOpenMenu((prev) => {
        if (prev === "model-picker") {
          window.requestAnimationFrame(() => composerInputRef.current?.focus());
          return null;
        }
        return "model-picker";
      });
    },
    stepEffort: (delta) => {
      if (isLoading || isSwitchingContext) return;
      const opts = activeWorkerNode ? remoteConfigOptions : configOptions;
      const reasoningOpt = findReasoningConfigOption(opts);
      if (!reasoningOpt || reasoningOpt.options.length < 2) return;
      const curIdx = reasoningOpt.options.findIndex(
        (c) => c.value === reasoningOpt.currentValue,
      );
      const safeCur = curIdx >= 0 ? curIdx : 0;
      const nextIdx = Math.max(
        0,
        Math.min(reasoningOpt.options.length - 1, safeCur + delta),
      );
      if (nextIdx === safeCur) return;
      const nextChoice = reasoningOpt.options[nextIdx];
      applySessionConfigChoice(
        reasoningOpt,
        nextChoice,
        t("composer.effortSwitched", { level: nextChoice.name }),
      );
    },
    handleStopShortcut: (e) => {
      if (!isLoading || isStopping) return;
      if (e.defaultPrevented) return;
      if (hasOpenModalDialog() || openMenu) return;
      if (
      isSlashOpen ||
      isMacroOpen ||
      isSkillOpen ||
      isMentionOpen ||
      isWorkstreamOpen
    ) {
      return;
    }
      if (voiceState.phase === "recording") return;

      const normalized = normalizeShortcut(activeSettings.workspaceShortcuts.stopTurn);
      if (normalized === "Escape") {
        const composerFocused = document.activeElement === composerInputRef.current;
        if (composerFocused && hasComposerDraft) {
          const now = Date.now();
          if (now - lastEscapeStopAtRef.current <= 600) {
            lastEscapeStopAtRef.current = 0;
            e.preventDefault();
            void handleStop();
          } else {
            lastEscapeStopAtRef.current = now;
            e.preventDefault();
            setComposerNotice({
              message: t("composer.pressEscAgainToStop"),
            });
          }
          return;
        }
      }
      e.preventDefault();
      void handleStop();
    },
  };

  useEffect(() => {
    if (isInactiveTile || !effectiveIsFocused) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isComposingEvent(e)) return;
      if (isShortcutRecorderActive()) return;
      const sc = sessionShortcutsRef.current;

      // Allow toggling the terminal panel even when focused inside the terminal
      if (matchesShortcut(e, sc.shortcuts.toggleTerminal)) {
        e.preventDefault();
        if (e.repeat) return;
        sc.toggleTerminal();
        return;
      }

      if (isTerminalFocused(e.target)) return;

      if (matchesShortcut(e, sc.shortcuts.toggleDiffReview)) {
        if (hasOpenModalDialog()) return;
        e.preventDefault();
        if (e.repeat) return;
        sc.toggleDiffReview();
        return;
      }

      if (matchesShortcut(e, sc.shortcuts.openModelPicker)) {
        if (hasOpenModalDialog()) return;
        e.preventDefault();
        if (e.repeat) return;
        sc.openModelPicker();
        return;
      }

      if (matchesShortcut(e, sc.shortcuts.decreaseEffort)) {
        if (hasOpenModalDialog()) return;
        e.preventDefault();
        if (e.repeat) return;
        sc.stepEffort(-1);
        return;
      }

      if (matchesShortcut(e, sc.shortcuts.increaseEffort)) {
        if (hasOpenModalDialog()) return;
        e.preventDefault();
        if (e.repeat) return;
        sc.stepEffort(1);
        return;
      }

      if (matchesShortcut(e, sc.shortcuts.stopTurn)) {
        if (e.repeat) return;
        sc.handleStopShortcut(e);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isInactiveTile, effectiveIsFocused]);

  useEffect(() => {
    linkableLoadedProjectRef.current = null;
    setLinkableItems([]);
    setLinkableBinding(null);
  }, [session.project_id]);

  const isTypingLinkCommand =
    Boolean(session.project_id) && /^\/(?:helix:)?link(?:\s|$)/i.test(input);

  useEffect(() => {
    const pid = session.project_id;
    if (!pid || !isTypingLinkCommand) return;
    if (linkableLoadedProjectRef.current === pid) return;
    let cancelled = false;
    setLinkableLoading(true);
    Promise.all([
      getProjectSourceControl(pid).catch(() => null),
      listIssues(pid, { state: "open", limit: 30 }).catch(() => null),
      listPullRequests(pid, { state: "open", limit: 30 }).catch(() => null),
    ])
      .then(([binding, issuePage, prPage]) => {
        if (cancelled) return;
        linkableLoadedProjectRef.current = pid;
        setLinkableBinding(binding);
        setLinkableItems(
          buildLinkableSourceControlItems(
            issuePage?.items ?? [],
            prPage?.items ?? [],
          ),
        );
      })
      .finally(() => {
        if (!cancelled) setLinkableLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [session.project_id, isTypingLinkCommand]);

  const linkItemToSession = async (
    item: LinkableSourceControlItem,
    bindingOverride?: ProjectSourceControl | null,
  ) => {
    if (!session.project_id) {
      setError("Link requires a session inside a project.");
      return;
    }
    const binding =
      bindingOverride ??
      linkableBinding ??
      (await getProjectSourceControl(session.project_id));
    if (!binding) {
      setError("No source control repository is configured for this project.");
      return;
    }
    const scope =
      item.kind === "pull_request"
        ? binding.repoPath
        : binding.issueScope || binding.repoPath;
    await linkSessionSourceControlItem(
      session.id,
      item.kind,
      binding.provider,
      binding.host,
      scope,
      item.key,
      item.title,
      item.url,
      item.state,
    );
    notifySessionSourceControlLinksChanged(session.id);
    setComposerNotice({
      message: `Linked ${item.displayKey}: ${item.title}`,
      url: item.url || undefined,
    });
  };

  const focusComposerInput = useCallback((cursorPos?: number) => {
    let userTypedSinceFocus = false;
    const initialEl = composerInputRef.current;
    const onUserInput = () => {
      userTypedSinceFocus = true;
    };
    initialEl?.addEventListener("input", onUserInput, { once: true });

    const applyFocus = (isDeferred: boolean) => {
      const el = composerInputRef.current;
      if (!el) return;
      if (document.activeElement !== el) {
        el.focus();
      }
      if (typeof cursorPos === "number" && !(isDeferred && userTypedSinceFocus)) {
        try {
          el.setSelectionRange(cursorPos, cursorPos);
        } catch {
          // ignore selection errors on detached/non-selectable inputs
        }
      }
    };
    applyFocus(false);
    window.requestAnimationFrame(() => {
      applyFocus(true);
      initialEl?.removeEventListener("input", onUserInput);
    });
    window.setTimeout(() => {
      const el = composerInputRef.current;
      if (el && document.activeElement !== el) {
        applyFocus(true);
      }
    }, 0);
  }, []);

  const selectLinkTarget = async (item: LinkableSourceControlItem) => {
    setInput("");
    setSelectedSlashIndex(0);
    setSlashDismissed(true);
    setError(null);
    focusComposerInput(0);
    try {
      await linkItemToSession(item);
    } catch (err) {
      setError(String(err));
    }
  };

  useEffect(() => {
    if (!isSlashOpen) return;
    slashItemRefs.current[selectedSlashIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [isSlashOpen, selectedSlashIndex]);

  const selectSlashCommand = (cmd: SlashCommandItem) => {
    if (cmd.localAction === "team") {
      clearSelectedWorkflow();
      setTeamworkEnabled(true);
      openCurrentTeamModal();
      let nextCursor = 0;
      if (activeSlashToken) {
        const stripped = stripActiveSlashToken(input, activeSlashToken);
        setInput(stripped.nextInput);
        setComposerCursor(stripped.nextCursor);
        nextCursor = stripped.nextCursor;
      } else {
        setInput("");
        setComposerCursor(0);
      }
      setSelectedSlashIndex(0);
      setSlashDismissed(true);
      focusComposerInput(nextCursor);
      return;
    }
    if (cmd.source === "agent") {
      const stripped = activeSlashToken
        ? stripActiveSlashToken(input, activeSlashToken)
        : { nextInput: input, nextCursor: composerCursor };
      setInput(stripped.nextInput);
      setComposerCursor(stripped.nextCursor);
      setAttachedSlashCommand(cmd);
      setSelectedSlashIndex(0);
      setSlashDismissed(true);
      focusComposerInput(stripped.nextCursor);
      return;
    }
    let nextCursor = cmd.name.length + 2;
    if (activeSlashToken) {
      const before = input.slice(0, activeSlashToken.start);
      const after = input.slice(activeSlashToken.end);
      const replacement = `/${cmd.name} `;
      const nextInput = `${before}${replacement}${after.replace(/^ /, "")}`;
      nextCursor = before.length + replacement.length;
      setInput(nextInput);
      setComposerCursor(nextCursor);
    } else {
      setInput(`/${cmd.name} `);
      setComposerCursor(nextCursor);
    }
    setSelectedSlashIndex(0);
    setSlashDismissed(
      cmd.source !== "config" &&
        cmd.localAction !== "resume" &&
        cmd.localAction !== "link" &&
        cmd.localAction !== "workstream" &&
        cmd.localAction !== "workflow" &&
        cmd.localAction !== "project",
    );
    focusComposerInput(nextCursor);
  };

  const selectSlashProject = useCallback(
    (project: Project) => {
      const token = slashProjectMatch?.token ?? activeSlashToken;
      const stripped = token
        ? stripActiveSlashToken(input, token)
        : { nextInput: "", nextCursor: 0 };
      handleCaptainDispatchTargetChange({
        ...captainDispatchTarget,
        projectId: project.id,
      });
      setInput(stripped.nextInput);
      setComposerCursor(stripped.nextCursor);
      setSelectedSlashIndex(0);
      setSlashDismissed(true);
      setError(null);
      focusComposerInput(stripped.nextCursor);
    },
    [
      slashProjectMatch,
      activeSlashToken,
      input,
      handleCaptainDispatchTargetChange,
      captainDispatchTarget,
      setInput,
      focusComposerInput,
    ],
  );

  const selectSlashWorkflow = useCallback(
    (wf: WorkflowSummary) => {
      selectWorkflowForComposer(wf);
      setInput("");
      setComposerCursor(0);
      setSelectedSlashIndex(0);
      setSlashDismissed(true);
      const primary = findPrimaryWorkflowInput(wf);
      if (primary) {
        focusComposerInput(0);
      } else {
        window.requestAnimationFrame(() => {
          if (!workflowLaunchBarRef.current?.focusFirstMissing()) {
            focusComposerInput(0);
          }
        });
      }
    },
    [focusComposerInput, selectWorkflowForComposer, setInput],
  );

  const selectSlashWorkstream = (ws: CaptainWorkstreamSummary) => {
    attachWorkstreamRef(ws);
    setInput("");
    setComposerCursor(0);
    setSelectedSlashIndex(0);
    setSlashDismissed(true);
    focusComposerInput(0);
  };

  const attachWorkstreamById = useCallback(
    (wsId: string) => {
      if (!isCaptainSession) return;
      const live = captainWorkstreams.find((w) => w.sessionId === wsId);
      if (live) {
        attachWorkstreamRef(live);
      } else {
        attachWorkstreamRef({
          sessionId: wsId,
          title: t("captain:messageCard.sessionFallback", {
            id: wsId.slice(0, 8),
          }),
        });
      }
      if (isMobileViewport) {
        setIsMobileComposerExpanded(true);
      }
      focusComposerInput();
    },
    [
      attachWorkstreamRef,
      captainWorkstreams,
      focusComposerInput,
      isCaptainSession,
      isMobileViewport,
      t,
    ],
  );

  const selectResumeTarget = async (target: ResumeTarget) => {
    setInput("");
    setSelectedSlashIndex(0);
    setSlashDismissed(true);
    focusComposerInput(0);
    if (target.kind === "helix") {
      onResumeSession?.(target.session);
      return;
    }
    if (!selectedAgentId) {
      setError("Select an ACP agent before resuming an external session.");
      return;
    }
    try {
      const imported = await importAcpSession({
        projectId: session.project_id,
        agentConnectionId: selectedAgentId,
        acpSessionId: target.acpSession.sessionId,
        title: target.acpSession.title ?? null,
        cwd: target.acpSession.cwd || null,
      });
      onResumeSession?.(imported);
    } catch (err) {
      setError(String(err));
    }
  };

  const selectSlashConfigChoice = (
    configOption: SessionConfigOption,
    choice: ConfigOptionChoice,
  ) => {
    setInput("");
    setSelectedSlashIndex(0);
    setSlashDismissed(true);
    void changeConfigOption(configOption.id, choice.value);
    focusComposerInput(0);
  };

  const mentionMatch = input.match(/(?:^|\s)@([^\s@]*)$/);
  const mentionQuery = mentionMatch ? mentionMatch[1] : null;

  const displayedFiles = fileSearchFilter.trim()
    ? fileResults.filter((p) =>
        p.toLowerCase().includes(fileSearchFilter.trim().toLowerCase()),
      )
    : fileResults;

  const isMentionOpen =
    mentionQuery !== null &&
    !mentionDismissed &&
    fileResults.length > 0 &&
    !workflowPreflight &&
    !isLaunchingWorkflow;

  const activeMacroToken =
    !isSlashOpen && !isMentionOpen
      ? findActiveMacroToken(input, composerCursor)
      : null;
  const matchingMacros = activeMacroToken
    ? filterChatMacros(chatMacros, activeMacroToken.query)
    : [];
  const isMacroOpen =
    activeMacroToken !== null &&
    !macroDismissed &&
    matchingMacros.length > 0 &&
    !workflowPreflight &&
    !isLaunchingWorkflow;

  useEffect(() => {
    setSelectedMacroIndex(0);
  }, [activeMacroToken?.query, matchingMacros.length]);

  useEffect(() => {
    if (!isMacroOpen) return;
    macroItemRefs.current[selectedMacroIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [isMacroOpen, selectedMacroIndex]);

  const selectMacroItem = (macro: ChatMacro) => {
    if (!activeMacroToken) return;
    const { nextInput, nextCursor } = stripActiveMacroToken(
      input,
      activeMacroToken,
    );
    setInput(nextInput);
    setComposerCursor(nextCursor);
    setAttachedMacros((prev) =>
      prev.some((m) => m.id === macro.id) ? prev : [...prev, macro],
    );
    setSelectedMacroIndex(0);
    setMacroDismissed(true);
    focusComposerInput(nextCursor);
  };

  const activeSkillToken =
    !isSlashOpen && !isMentionOpen && !isMacroOpen
      ? findActiveSkillToken(input, composerCursor)
      : null;
  const matchingSkills = activeSkillToken
    ? filterAgentSkills(agentSkills, activeSkillToken.query)
    : [];
  const isSkillOpen =
    activeSkillToken !== null &&
    !skillDismissed &&
    matchingSkills.length > 0 &&
    !workflowPreflight &&
    !isLaunchingWorkflow;

  useEffect(() => {
    setSelectedSkillIndex(0);
  }, [activeSkillToken?.query, matchingSkills.length]);

  useEffect(() => {
    if (!isSkillOpen) return;
    skillItemRefs.current[selectedSkillIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [isSkillOpen, selectedSkillIndex]);

  const selectSkillItem = (skill: AgentSkill) => {
    if (!activeSkillToken) return;
    const { nextInput, nextCursor } = stripActiveSkillToken(
      input,
      activeSkillToken,
    );
    setInput(nextInput);
    setComposerCursor(nextCursor);
    setAttachedSkill(skill);
    setSelectedSkillIndex(0);
    setSkillDismissed(true);
    focusComposerInput(nextCursor);
  };

  const activeWorkstreamToken =
    isCaptainSession &&
    !isSlashOpen &&
    !isMentionOpen &&
    !isMacroOpen &&
    !isSkillOpen
      ? findActiveWorkstreamToken(input, composerCursor)
      : null;
  const matchingWorkstreams = useMemo(
    () =>
      activeWorkstreamToken
        ? filterWorkstreamsForPicker(
            captainWorkstreams,
            activeWorkstreamToken.query,
            { excludeSessionIds: attachedWorkstreamIds },
          )
        : [],
    [activeWorkstreamToken, captainWorkstreams, attachedWorkstreamIds],
  );
  const isWorkstreamOpen =
    isCaptainSession &&
    activeWorkstreamToken !== null &&
    !workstreamDismissed &&
    !workflowPreflight &&
    !isLaunchingWorkflow;

  useEffect(() => {
    setSelectedWorkstreamIndex(0);
  }, [activeWorkstreamToken?.query, matchingWorkstreams.length]);

  useEffect(() => {
    if (!isWorkstreamOpen) return;
    workstreamItemRefs.current[selectedWorkstreamIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [isWorkstreamOpen, selectedWorkstreamIndex]);

  const selectWorkstreamFromHash = (ws: CaptainWorkstreamSummary) => {
    if (!activeWorkstreamToken) return;
    const { nextInput, nextCursor } = stripActiveWorkstreamToken(
      input,
      activeWorkstreamToken,
    );
    setInput(nextInput);
    setComposerCursor(nextCursor);
    attachWorkstreamRef(ws);
    setSelectedWorkstreamIndex(0);
    setWorkstreamDismissed(true);
    focusComposerInput(nextCursor);
  };

  useEffect(() => {
    if (mentionQuery === null) {
      setFileResults([]);
      setFileSearchFilter("");
      setSelectedFileIndex(0);
      return;
    }
    let cancelled = false;
    listSessionWorkspaceFiles(session.id, mentionQuery)
      .then((files) => {
        if (!cancelled) setFileResults(files);
      })
      .catch(() => {
        if (!cancelled) setFileResults([]);
      });
    return () => {
      cancelled = true;
    };
  }, [session.id, mentionQuery]);

  useEffect(() => {
    setSelectedFileIndex(0);
  }, [fileResults, fileSearchFilter]);

  useEffect(() => {
    if (!isMentionOpen) return;
    fileItemRefs.current[selectedFileIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [isMentionOpen, selectedFileIndex]);

  const selectMentionFile = (filePath: string) => {
    const nextInput = input.replace(/(^|\s)@[^\s@]*$/, `$1@${filePath} `);
    setInput(nextInput);
    setComposerCursor(nextInput.length);
    setFileResults([]);
    setFileSearchFilter("");
    setSelectedFileIndex(0);
    setMentionDismissed(false);
    focusComposerInput(nextInput.length);
  };

  const handleMentionKeyDown = (e: React.KeyboardEvent): boolean => {
    if (!isMentionOpen) return false;
    if (e.key === "ArrowDown") {
      if (displayedFiles.length === 0) return false;
      e.preventDefault();
      setSelectedFileIndex((prev) => (prev + 1) % displayedFiles.length);
      return true;
    } else if (e.key === "ArrowUp") {
      if (displayedFiles.length === 0) return false;
      e.preventDefault();
      setSelectedFileIndex(
        (prev) => (prev - 1 + displayedFiles.length) % displayedFiles.length,
      );
      return true;
    } else if (e.key === "Enter" || e.key === "Tab") {
      const target = displayedFiles[selectedFileIndex] ?? displayedFiles[0];
      if (!target) {
        if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          return true;
        }
        return false;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Tab") {
        lastAutocompleteTabAcceptAtRef.current = Date.now();
      }
      selectMentionFile(target);
      return true;
    } else if (e.key === "Escape") {
      e.preventDefault();
      setMentionDismissed(true);
      focusComposerInput();
      return true;
    }
    return false;
  };

  const handleComposerKeyDown = (e: React.KeyboardEvent) => {
    if (isSlashOpen) {
      if (e.key === "ArrowDown" && activeSlashCount > 0) {
        e.preventDefault();
        setSelectedSlashIndex((prev) => (prev + 1) % activeSlashCount);
        return;
      }
      if (e.key === "ArrowUp" && activeSlashCount > 0) {
        e.preventDefault();
        setSelectedSlashIndex(
          (prev) => (prev - 1 + activeSlashCount) % activeSlashCount,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          lastAutocompleteTabAcceptAtRef.current = Date.now();
        }
        if (isSlashArgOpen && slashArgMatch) {
          const targetChoice =
            slashArgMatch.choices[selectedSlashIndex] ??
            slashArgMatch.choices[0];
          if (!targetChoice) return;
          e.preventDefault();
          e.stopPropagation();
          selectSlashConfigChoice(slashArgMatch.configOption, targetChoice);
          return;
        }
        if (isSlashResumeOpen && slashResumeMatch) {
          const target =
            slashResumeMatch.targets[selectedSlashIndex] ??
            slashResumeMatch.targets[0];
          if (!target) return;
          e.preventDefault();
          e.stopPropagation();
          void selectResumeTarget(target);
          return;
        }
        if (isSlashLinkOpen && slashLinkMatch) {
          const target =
            slashLinkMatch.items[selectedSlashIndex] ??
            slashLinkMatch.items[0];
          if (!target) return;
          e.preventDefault();
          e.stopPropagation();
          void selectLinkTarget(target);
          return;
        }
        if (isSlashWorkstreamOpen && slashWorkstreamMatch) {
          const target =
            slashWorkstreamMatch.workstreams[selectedSlashIndex] ??
            slashWorkstreamMatch.workstreams[0];
          if (!target) return;
          e.preventDefault();
          e.stopPropagation();
          selectSlashWorkstream(target);
          return;
        }
        if (isSlashWorkflowOpen && slashWorkflowMatch) {
          const target =
            slashWorkflowMatch.workflows[selectedSlashIndex] ??
            slashWorkflowMatch.workflows[0];
          if (!target) {
            if (e.key === "Tab") {
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          selectSlashWorkflow(target);
          return;
        }
        if (isSlashProjectOpen && slashProjectMatch) {
          const target =
            slashProjectMatch.projects[selectedSlashIndex] ??
            slashProjectMatch.projects[0];
          if (!target) {
            if (e.key === "Tab") {
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          selectSlashProject(target);
          return;
        }
        const target =
          matchingSlashCommands[selectedSlashIndex] ?? matchingSlashCommands[0];
        if (!target) return;
        e.preventDefault();
        e.stopPropagation();
        selectSlashCommand(target);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashDismissed(true);
        focusComposerInput();
        return;
      }
    }
    if (isMacroOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedMacroIndex((prev) => (prev + 1) % matchingMacros.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedMacroIndex(
          (prev) => (prev - 1 + matchingMacros.length) % matchingMacros.length,
        );
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          lastAutocompleteTabAcceptAtRef.current = Date.now();
        }
        const target =
          matchingMacros[selectedMacroIndex] ?? matchingMacros[0];
        if (!target) return;
        e.preventDefault();
        e.stopPropagation();
        selectMacroItem(target);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMacroDismissed(true);
        focusComposerInput();
        return;
      }
    }
    if (isSkillOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedSkillIndex((prev) => (prev + 1) % matchingSkills.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedSkillIndex(
          (prev) => (prev - 1 + matchingSkills.length) % matchingSkills.length,
        );
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          lastAutocompleteTabAcceptAtRef.current = Date.now();
        }
        const target =
          matchingSkills[selectedSkillIndex] ?? matchingSkills[0];
        if (!target) return;
        e.preventDefault();
        e.stopPropagation();
        selectSkillItem(target);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSkillDismissed(true);
        focusComposerInput();
        return;
      }
    }
    if (isWorkstreamOpen) {
      if (e.key === "ArrowDown" && matchingWorkstreams.length > 0) {
        e.preventDefault();
        setSelectedWorkstreamIndex(
          (prev) => (prev + 1) % matchingWorkstreams.length,
        );
        return;
      }
      if (e.key === "ArrowUp" && matchingWorkstreams.length > 0) {
        e.preventDefault();
        setSelectedWorkstreamIndex(
          (prev) =>
            (prev - 1 + matchingWorkstreams.length) % matchingWorkstreams.length,
        );
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        const target =
          matchingWorkstreams[selectedWorkstreamIndex] ??
          matchingWorkstreams[0];
        if (target) {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Tab") {
            lastAutocompleteTabAcceptAtRef.current = Date.now();
          }
          selectWorkstreamFromHash(target);
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setWorkstreamDismissed(true);
        focusComposerInput();
        return;
      }
    }
    if (handleMentionKeyDown(e)) return;
    if (
      !isComposingEvent(e) &&
      matchesShortcut(e.nativeEvent, activeSettings.workspaceShortcuts.cycleMode) &&
      !isLoading &&
      !isSwitchingContext
    ) {
      const target = e.currentTarget as HTMLTextAreaElement;
      const selectionStart = target.selectionStart ?? 0;
      const selectionEnd = target.selectionEnd ?? 0;
      if (selectionStart === selectionEnd) {
        const opts = activeWorkerNode ? remoteConfigOptions : configOptions;
        const modeOpt = findModeConfigOption(opts);
        if (modeOpt && modeOpt.options.length >= 2) {
          e.preventDefault();
          e.stopPropagation();
          const curIdx = modeOpt.options.findIndex(
            (c) => c.value === modeOpt.currentValue,
          );
          const nextIdx = (curIdx + 1) % modeOpt.options.length;
          const nextChoice = modeOpt.options[nextIdx];
          applySessionConfigChoice(
            modeOpt,
            nextChoice,
            t("composer.modeSwitched", { mode: nextChoice.name }),
          );
          return;
        }
      }
    }
    if (
      e.key === "Tab" &&
      !e.shiftKey &&
      (e.repeat || Date.now() - lastAutocompleteTabAcceptAtRef.current < 250)
    ) {
      e.preventDefault();
      e.stopPropagation();
      focusComposerInput();
      return;
    }
    if (
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      !e.nativeEvent.isComposing
    ) {
      const target = e.currentTarget as HTMLTextAreaElement;
      const selectionStart = target.selectionStart ?? input.length;
      const selectionEnd = target.selectionEnd ?? input.length;
      if (selectionStart === selectionEnd) {
        if (
          e.key === "ArrowUp" &&
          isCursorOnFirstLine(input, selectionStart)
        ) {
          const history =
            promptHistoryIndexRef.current === -1
              ? loadPromptHistory()
              : promptHistorySnapshotRef.current;
          if (history.length > 0) {
            const nextIndex = Math.min(
              promptHistoryIndexRef.current + 1,
              history.length - 1,
            );
            if (promptHistoryIndexRef.current === -1) {
              promptHistoryDraftRef.current = input;
              promptHistorySnapshotRef.current = history;
            }
            e.preventDefault();
            if (nextIndex !== promptHistoryIndexRef.current) {
              promptHistoryIndexRef.current = nextIndex;
              const nextValue = history[nextIndex];
              const nextCursor = getRecalledCursorPosition(nextValue, "up");
              pendingHistoryCursorRef.current = nextCursor;
              setInput(nextValue);
              setComposerCursor(nextCursor);
              setSlashDismissed(true);
              setMentionDismissed(true);
              setMacroDismissed(true);
              setSkillDismissed(true);
            }
            return;
          }
        } else if (
          e.key === "ArrowDown" &&
          promptHistoryIndexRef.current >= 0 &&
          isCursorOnLastLine(input, selectionEnd)
        ) {
          e.preventDefault();
          const nextIndex = promptHistoryIndexRef.current - 1;
          const nextValue =
            nextIndex < 0
              ? promptHistoryDraftRef.current
              : (promptHistorySnapshotRef.current[nextIndex] ?? "");
          if (nextIndex < 0) {
            resetPromptHistoryNavigation();
          } else {
            promptHistoryIndexRef.current = nextIndex;
          }
          const nextCursor = getRecalledCursorPosition(nextValue, "down");
          pendingHistoryCursorRef.current = nextCursor;
          setInput(nextValue);
          setComposerCursor(nextCursor);
          setSlashDismissed(true);
          setMentionDismissed(true);
          setMacroDismissed(true);
          setSkillDismissed(true);
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!isConnectingAgent) {
        void send();
      }
    }
  };

  const executeContextSwitch = async (
    req: PendingContextTransferRequest,
    opts: {
      mode: ContextTransferMode;
      summaryOverride?: string | null;
      rememberAsDefault: boolean;
      replayPendingRequest?: boolean;
    },
  ) => {
    setContextTransferNotice(null);
    const result = await switchSessionContext({
      sessionId: session.id,
      targetAgentConnectionId:
        req.kind === "agent" ? req.targetAgentId : selectedAgentId,
      targetModelConfigId: req.kind === "model" ? req.configId : null,
      targetModelValue: req.kind === "model" ? req.targetValue : null,
      mode: opts.mode,
      summaryOverride: opts.summaryOverride ?? null,
      // Default to replaying the unanswered request; the backend remains
      // authoritative for detection and replay-once idempotency.
      replayPendingRequest: opts.replayPendingRequest ?? true,
    });

    if (opts.rememberAsDefault) {
      if (onUpdateSettings) {
        onUpdateSettings({ contextTransferDefault: opts.mode });
      } else {
        setLocalTransferDefault(opts.mode);
        const current = loadSettings();
        saveSettings({ ...current, contextTransferDefault: opts.mode });
      }
    }

    setContextTransferRequest(null);
    setSelectedAgentId(result.session.agent_connection_id);
    if (result.configOptions.length > 0) {
      setConfigOptions(result.configOptions);
    }
    if (result.handoffMessage) {
      setMessages((prev) =>
        prev.some((m) => m.id === result.handoffMessage.id)
          ? prev
          : [...prev, result.handoffMessage],
      );
    }
    setPendingContextMode(
      result.usedNativeCompact
        ? null
        : parsePendingContextMode(result.session.pending_context_mode),
    );
    setDismissedPendingNotice(false);
    setContextTransferNotice({
      summaryDegraded: Boolean(result.summaryDegraded),
      summaryDegradedReason: result.summaryDegradedReason ?? null,
      pendingRequestDetected: Boolean(result.pendingRequestDetected),
      pendingRequestReplayed: Boolean(result.pendingRequestReplayed),
      pendingRequestReplayReason: result.pendingRequestReplayReason ?? null,
    });
    onSessionUpdated?.(result.session);
  };

  const resolveContextTransferReplayNotice = (
    notice: ContextTransferNotice,
  ): string | null => {
    if (!notice.pendingRequestDetected) return null;
    if (notice.pendingRequestReplayed) {
      return t("modals:contextTransfer.replay.replayedNotice");
    }
    const reason = (notice.pendingRequestReplayReason ?? "").toLowerCase();
    if (reason.includes("already replayed")) {
      return t("modals:contextTransfer.replay.alreadyReplayedNotice");
    }
    if (reason.includes("disabled")) {
      return t("modals:contextTransfer.replay.disabledNotice");
    }
    return t("modals:contextTransfer.replay.notReplayedNotice");
  };

  const pickAgent = async (id: string) => {
    const nextId = id || null;
    if (nextId === selectedAgentId) return;

    // Empty chats or switching to Local only bypass the context transfer modal.
    if (!nextId || conversationStats.messageCount === 0) {
      await updateSessionAgent(session.id, nextId);
      setSelectedAgentId(nextId);
      setHasManuallyChangedAgent(true);
      setPendingContextMode(null);
      setContextTransferNotice(null);
      return;
    }

    setOpenMenu(null);
    const fromLabel =
      agentConnections.find((c) => c.id === selectedAgentId)?.name ??
      "Current agent";
    const toLabel =
      agentConnections.find((c) => c.id === nextId)?.name ?? "Selected agent";
    const request: PendingContextTransferRequest = {
      kind: "agent",
      targetAgentId: nextId,
      fromLabel,
      toLabel,
    };

    const effectiveDefault =
      localTransferDefault ?? activeSettings.contextTransferDefault;
    if (effectiveDefault !== "ask") {
      setError(null);
      setIsSwitchingContext(true);
      setSwitchingContextLabel(
        effectiveDefault === "compacted"
          ? `Compacting and switching to ${toLabel}…`
          : `Switching to ${toLabel}…`,
      );
      try {
        await executeContextSwitch(request, {
          mode: effectiveDefault,
          summaryOverride: null,
          rememberAsDefault: false,
          replayPendingRequest: true,
        });
      } catch (e) {
        setError(String(e));
        setContextTransferRequest(request);
      } finally {
        setIsSwitchingContext(false);
        setSwitchingContextLabel(null);
      }
      return;
    }

    setContextTransferRequest(request);
  };

  const handleSwitchModelWithHandoff = (
    configId: string,
    targetValue: string,
    targetName: string,
  ) => {
    if (conversationStats.messageCount === 0) {
      void changeConfigOption(configId, targetValue);
      return;
    }
    const modelOption = configOptions.find((o) => o.id === configId);
    const currentChoice = modelOption?.options.find(
      (c) => c.value === modelOption.currentValue,
    );
    const fromLabel =
      currentChoice?.name ??
      modelOption?.currentValue ??
      activeAgent?.name ??
      "Current model";
    setContextTransferRequest({
      kind: "model",
      configId,
      targetValue,
      fromLabel,
      toLabel: targetName || targetValue,
    });
  };

  const changeConfigOption = async (configId: string, value: string) => {
    setError(null);
    try {
      const updated = await setSessionConfigOption(session.id, configId, value);
      setConfigOptions(updated);
      setHasManuallyChangedAgent(true);
    } catch (e) {
      setError(String(e));
    }
  };

  useEffect(() => {
    setTitle(session.title);
    setDraftTitle(session.title);
    setIsMobileComposerExpanded(false);
  }, [session.id, session.title]);

  useEffect(() => {
    if (!openMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest?.('[data-searchable-select-popover="true"]') ||
        target?.closest?.('[data-orchestration-popover="true"]') ||
        target?.closest?.('[data-testid="workflow-launch-bar-mobile-sheet"]') ||
        target?.closest?.('[data-model-picker-popover="true"]')
      ) {
        return;
      }
      if (
        composerMenuRef.current &&
        !composerMenuRef.current.contains(e.target as Node)
      ) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector('[data-searchable-select-popover="true"]')) {
          return;
        }
        setOpenMenu(null);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const saveTitle = async () => {
    if (isReadOnlyChildSession) {
      setIsEditingTitle(false);
      setDraftTitle(title);
      return;
    }
    const trimmed = draftTitle.trim();
    setIsEditingTitle(false);
    if (!trimmed || trimmed === title) {
      setDraftTitle(title);
      return;
    }
    try {
      const updated = await updateSessionTitle(session.id, trimmed);
      setTitle(updated.title);
      setDraftTitle(updated.title);
      onSessionUpdated?.(updated);
    } catch (e) {
      setError(String(e));
      setDraftTitle(title);
    }
  };

  const handlePermission = async (
    requestId: string,
    optionId: string | null,
    scope?: PermissionScope,
  ) => {
    setPendingPermissions((prev) =>
      prev.filter((p) => p.requestId !== requestId),
    );
    try {
      await respondPermission(requestId, optionId, scope);
    } catch (e) {
      setError(String(e));
    }
  };

  const activeAgent = agentConnections.find((c) => c.id === selectedAgentId);
  const isLocalBtwDraft = Boolean(matchLocalBtw(input.trim()));

  const updateSelectionAction = () => {
    const container = messagesContainerRef.current;
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionAction(null);
      return;
    }
    const text = sel.toString().trim();
    if (!text) {
      setSelectionAction(null);
      return;
    }
    const range = sel.getRangeAt(0);
    const inside =
      container.contains(range.commonAncestorContainer) ||
      (Boolean(sel.anchorNode && container.contains(sel.anchorNode)) &&
        Boolean(sel.focusNode && container.contains(sel.focusNode)));
    if (!inside) {
      setSelectionAction(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    const viewportWidth =
      typeof window !== "undefined" ? window.innerWidth : 0;
    const viewportHeight =
      typeof window !== "undefined" ? window.innerHeight : 0;
    const pillWidth = 260;
    const left =
      viewportWidth > 0
        ? Math.max(
            8,
            Math.min(
              Math.max(rect.left, rect.right - pillWidth),
              viewportWidth - pillWidth - 8,
            ),
          )
        : rect.left;
    const top =
      viewportHeight > 0 && rect.bottom + 44 > viewportHeight
        ? Math.max(8, rect.top - 40)
        : rect.bottom + 6;
    setSelectionAction({ text, left, top });
  };

  const clearDomSelection = () => {
    setSelectionAction(null);
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // ignore in non-browser environments
    }
  };

  const handleQuoteSelection = (raw: string) => {
    if (isReadOnlyChildSession) return;
    const snippet = raw.replace(/\r\n/g, "\n").trim();
    if (!snippet) return;
    setQuotedSnippets((prev) =>
      prev.includes(snippet) ? prev : [...prev, snippet],
    );
    setSlashDismissed(true);
    clearDomSelection();
    composerInputRef.current?.focus();
  };

  const handleSideQuestionSelection = (raw: string) => {
    const snippet = raw.replace(/\s+/g, " ").trim();
    if (!snippet) return;
    clearDomSelection();
    if (onBtwQuestion) {
      void Promise.resolve(
        onBtwQuestion({
          question: "",
          quote: snippet,
          agentConnectionId: selectedAgentId,
          context: buildBtwContext(messages) || undefined,
        }),
      ).catch((err) => setError(String(err)));
    }
  };

  useEffect(() => {
    setQuotedSnippets([]);
    setAttachedMacros([]);
    setAttachedSkill(null);
    setAttachedSlashCommand(null);
    setAttachedWorkstreams([]);
    setWorkstreamDismissed(false);
    setSelectedWorkstreamIndex(0);
    setPendingParentContext(null);
    if (sidePanelSessionIdRef.current !== session.id) {
      const savedSidePanel = getSessionSidePanelState(session.id);
      setShowSidePanel(savedSidePanel?.showSidePanel ?? false);
      setOpenSidePanelTabs(savedSidePanel?.openSidePanelTabs ?? []);
      setSidePanelTab(savedSidePanel?.sidePanelTab ?? "launcher");
      sidePanelSessionIdRef.current = session.id;
    }
    if (teamworkCanvasTabSessionIdRef.current !== session.id) {
      setTeamworkCanvasTab(getSessionTeamworkCanvasTab(session.id) ?? "chat");
      teamworkCanvasTabSessionIdRef.current = session.id;
    }
  }, [session.id]);

  useEffect(() => {
    if (!isVisible) return;
    if (consumePendingBrowserTransferOpen(session.id)) {
      openSidePanelTab("browser");
      return;
    }
    if (
      autoOpenBrowserRef.current &&
      consumePendingBrowserAutoOpen(session.id)
    ) {
      openSidePanelTab("browser");
    }
  }, [session.id, isVisible, openSidePanelTab]);

  useEffect(() => {
    if (
      activeTeamworkRun?.status === "running" ||
      activeTeamworkRun?.status === "planning"
    ) {
      return subscribeWorkerStreamStore(() => {});
    }
  }, [activeTeamworkRun?.status]);

  useEffect(() => {
    if (teamworkTasks.length === 0) {
      setModifiedFilesByPath({});
      return;
    }
    const recompute = () => {
      const next: Record<string, ModifiedFileBadge> = {};
      for (const t of teamworkTasks) {
        if (!t.worker_session_id) continue;
        const snap = getWorkerLiveSnapshot(t.worker_session_id);
        for (const tc of snap.liveToolCalls) {
          const meta = extractFileToolMeta(tc, projectWorkingDir);
          if (meta && (meta.opLabel === "Write" || meta.opLabel === "Edit")) {
            next[meta.displayPath] = {
              taskKey: t.task_key,
              op: meta.opLabel,
            };
          }
        }
      }
      setModifiedFilesByPath(next);
    };
    recompute();
    return subscribeWorkerStreamStore(recompute);
  }, [teamworkTasks, projectWorkingDir]);

  useEffect(() => {
    if (!initialQuote && !initialParentContext && !initialTeamwork) return;
    if (initialQuote?.trim()) {
      const snippet = initialQuote.replace(/\r\n/g, "\n").trim();
      setQuotedSnippets((prev) =>
        prev.includes(snippet) ? prev : [...prev, snippet],
      );
      composerInputRef.current?.focus();
    }
    if (initialParentContext) {
      setPendingParentContext(initialParentContext);
    }
    if (initialTeamwork) {
      setTeamworkEnabled(true);
    }
    onConsumeInitialDraft?.();
  }, [session.id, initialQuote, initialParentContext, initialTeamwork]);

  const handleResumeCaptainMonitoring = useCallback(async () => {
    if (!isCaptainSession) return;
    try {
      const live = await resumeCaptainMonitoring(session.id);
      if (!mountedRef.current || sessionIdRef.current !== session.id) return;
      if (live) {
        captainLiveStateRef.current = live;
        setCaptainLiveState(live);
        if (Array.isArray(live.recentTraces)) {
          captainLiveTracesRef.current = live.recentTraces.slice(-200);
          if (captainLogOpenRef.current) {
            setCaptainLiveTraces(captainLiveTracesRef.current);
          }
        }
      } else {
        setCaptainLiveState((prev) =>
          prev
            ? { ...prev, loopGuardPaused: false, consecutiveWakeups: 0 }
            : prev,
        );
      }
      void refreshCaptainWakeups();
    } catch {
      // ignore transient errors; live state events will reconcile
    }
  }, [isCaptainSession, session.id, refreshCaptainWakeups]);

  const handleTriggerCaptainSuggestedAction = useCallback(
    (
      prompt: string,
      selectedLabel?: string,
      messageId?: string,
      notificationId?: string | null,
      cardMeta?: { title?: string | null; kind?: string | null; fallbackContent?: string },
    ) => {
      const trimmed = prompt.trim();
      if (!trimmed) return;
      const trimmedLabel = selectedLabel?.trim() || undefined;
      if (messageId) {
        markCaptainCardActed(messageId, trimmedLabel);
      }
      if (notificationId) {
        void handleAcknowledgeCaptainNotification(notificationId)
          .catch(() => {})
          .finally(() => {
            onInboxSummaryNeedsRefresh?.();
          });
      }
      // Dispatch non-blocking so cards/triage deck dismiss immediately and
      // rapid-fire follow-up clicks cleanly queue behind the in-flight turn.
      if (messageId) {
        const fallbackTitle = cardMeta?.fallbackContent
          ? stripMarkdownToPlainText(cardMeta.fallbackContent).slice(0, 80)
          : "";
        const resolvedTitle =
          cardMeta?.title?.trim() ||
          fallbackTitle ||
          t(`captain:messageCard.kinds.${cardMeta?.kind ?? "update"}`, {
            defaultValue: "Update",
          });
        const replyToCard: SentReplyToCardBadge = {
          messageId,
          title: resolvedTitle,
          kind: toReplyToCardKind(cardMeta?.kind),
          ...(trimmedLabel ? { selectedLabel: trimmedLabel } : {}),
        };
        void Promise.resolve(
          sendRef.current({
            text: trimmed,
            attachments: [],
            quotedSnippets: [],
            browserComments: [],
            diffComments: [],
            replyToCard,
          }),
        ).catch(() => {});
        return;
      }
      void Promise.resolve(sendRef.current(trimmed)).catch(() => {});
    },
    [
      markCaptainCardActed,
      handleAcknowledgeCaptainNotification,
      onInboxSummaryNeedsRefresh,
      t,
    ],
  );

  const sendRef = useRef(send);
  sendRef.current = send;
  const consumedAutoSendTokenRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialAutoSendPrompt) return;
    if (consumedAutoSendTokenRef.current === initialAutoSendPrompt.token) {
      return;
    }
    consumedAutoSendTokenRef.current = initialAutoSendPrompt.token;
    onConsumeInitialAutoSendPrompt?.();
    if (
      initialAutoSendPrompt.attachments &&
      initialAutoSendPrompt.attachments.length > 0
    ) {
      void sendRef.current({
        text: initialAutoSendPrompt.text,
        attachments: initialAutoSendPrompt.attachments,
        quotedSnippets: [],
        browserComments: [],
      });
    } else {
      void sendRef.current(initialAutoSendPrompt.text);
    }
  }, [initialAutoSendPrompt, onConsumeInitialAutoSendPrompt]);

  const focusComposerIfSafe = useCallback(() => {
    if (!effectiveIsFocused || isMobileViewport || isEditingTitle) return;
    if (!isPlanningDrawer && document.querySelector('[role="dialog"]')) return;
    const el = composerInputRef.current;
    if (!el || el.disabled) return;
    const active = document.activeElement;
    if (active === el) return;
    const activeTile = active?.closest?.("[data-tile-session-id]") ?? null;
    const ownTile = el.closest?.("[data-tile-session-id]") ?? null;
    const isOtherTileEditable = Boolean(activeTile && ownTile && activeTile !== ownTile);
    if (
      !isOtherTileEditable &&
      active instanceof HTMLElement &&
      (active.tagName === "INPUT" ||
        active.tagName === "TEXTAREA" ||
        active.tagName === "SELECT" ||
        active.isContentEditable)
    ) {
      return;
    }
    const selection = window.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      selection.toString().trim().length > 0
    ) {
      return;
    }
    el.focus({ preventScroll: true });
    const len = el.value.length;
    try {
      el.setSelectionRange(len, len);
    } catch {
      // ignore if environment rejects selection range
    }
  }, [effectiveIsFocused, isMobileViewport, isEditingTitle, isPlanningDrawer]);

  useEffect(() => {
    if (!effectiveIsFocused) return;
    const rafId = window.requestAnimationFrame(() => {
      focusComposerIfSafe();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [session.id, effectiveIsFocused, focusRequestToken, focusComposerIfSafe]);

  useEffect(() => {
    if (!effectiveIsFocused) return;
    const handleWindowFocus = () => {
      if (document.visibilityState === "hidden") return;
      window.requestAnimationFrame(() => {
        focusComposerIfSafe();
      });
    };
    window.addEventListener("focus", handleWindowFocus);
    document.addEventListener("visibilitychange", handleWindowFocus);
    return () => {
      window.removeEventListener("focus", handleWindowFocus);
      document.removeEventListener("visibilitychange", handleWindowFocus);
    };
  }, [effectiveIsFocused, focusComposerIfSafe]);

  useEffect(() => {
    const onSelectionChange = () => {
      const container = messagesContainerRef.current;
      const sel = window.getSelection();
      if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectionAction(null);
        return;
      }
      const range = sel.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) {
        setSelectionAction(null);
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () =>
      document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  useEffect(() => {
    if (!selectionAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectionAction(null);
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "l" &&
        !isReadOnlyChildSession
      ) {
        e.preventDefault();
        handleQuoteSelection(selectionAction.text);
      } else if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "e" &&
        onBtwQuestion
      ) {
        e.preventDefault();
        handleSideQuestionSelection(selectionAction.text);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectionAction, agentHasBtw, onBtwQuestion]);
  const hasChildWorkHint =
    swarmMembers.length > 0 ||
    liveSubagents.length > 0 ||
    toolCalls.some((tc) => {
      const n = (tc.name ?? "").toLowerCase();
      const t = (tc.title ?? "").toLowerCase();
      return (
        n === "swarm" ||
        n === "task" ||
        n === "wait" ||
        n.includes("invoke_subagent") ||
        /\bswarm\b/.test(t) ||
        t.includes("invoke_subagent") ||
        t === "task" ||
        t === "wait"
      );
    }) ||
    messages.some(
      (m) =>
        m.role === "subagent" ||
        (m.role === "tool" &&
          (m.content.includes('"swarm"') ||
            m.content.includes('"name":"swarm"') ||
            m.content.includes('"name":"task"') ||
            m.content.includes('"name":"wait"') ||
            m.content.includes("invoke_subagent"))),
    );
  const hasRunningSwarmMembers = swarmMembers.some(
    (m) => m.status === "running",
  );

  useEffect(() => {
    const rootAcpId = session.acp_session_id || session.id;
    if (!rootAcpId) return;
    if (!isLoading && !hasChildWorkHint) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let didPostIdlePoll = false;

    const poll = async () => {
      try {
        const rawNext = await readSwarmMembers(rootAcpId);
        if (cancelled) return;
        const next = Array.isArray(rawNext) ? rawNext : [];
        setSwarmMembers(next);
        const anyRunning = next.some((m) => m.status === "running");
        if (isLoading) {
          timer = setTimeout(poll, 1500);
        } else if (anyRunning) {
          timer = setTimeout(poll, 3000);
        } else if (!didPostIdlePoll) {
          didPostIdlePoll = true;
          timer = setTimeout(poll, 1500);
        }
      } catch {
        // ignore if agent does not use swarm/subagent roster
      }
    };

    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [session.acp_session_id, session.id, isLoading, hasChildWorkHint, hasRunningSwarmMembers]);

  const repliedCardActionsByMessageId = useMemo(() => {
    const map = new Map<string, { selectedLabel?: string }>();
    if (!isCaptainSession) return map;
    for (const m of messages) {
      if (m.role !== "user") continue;
      const { cleanContent: afterBrowser } = parseBrowserCommentsFromMessage(
        m.content,
      );
      const { cleanContent: afterDiff } =
        parseDiffCommentsFromMessage(afterBrowser);
      const { badges } = parseChatBadgesFromMessage(afterDiff);
      const reply = badges?.replyToCard;
      if (reply?.messageId) {
        const existing = map.get(reply.messageId);
        if (!existing || (!existing.selectedLabel && reply.selectedLabel)) {
          map.set(reply.messageId, {
            selectedLabel: reply.selectedLabel,
          });
        }
      }
    }
    return map;
  }, [isCaptainSession, messages]);

  const pendingQuestions = useMemo(
    () =>
      !isLoading && !isLocalSendInFlight
        ? extractPendingQuestions(displayMessages)
        : [],
    [isLoading, isLocalSendInFlight, displayMessages],
  );
  const pendingQuestionToolIndex = useMemo(
    () => findPendingQuestionToolIndex(displayMessages),
    [displayMessages],
  );
  const pendingQuestionMsg =
    pendingQuestionToolIndex !== null && pendingQuestionToolIndex >= 0
      ? displayMessages[pendingQuestionToolIndex]
      : null;

  const captainThreadCards = useMemo<CaptainThreadCardInput[]>(() => {
    if (!isCaptainSession) return [];
    const cards: CaptainThreadCardInput[] = [];
    for (const msg of displayMessages) {
      if (msg.role !== "assistant" || msg.visibility === "internal") continue;
      const meta = parseCaptainMessageMetadata(msg.metadata_json);
      const kind = meta?.captainMessageKind;
      if (kind !== "milestone" && kind !== "alert" && kind !== "question") {
        continue;
      }
      const notifState = resolveCaptainCardNotification(msg);
      const localActed = actedCaptainCards[msg.id];
      const repliedActed = repliedCardActionsByMessageId.get(msg.id);
      cards.push({
        messageId: msg.id,
        createdAt: msg.created_at,
        kind,
        title: meta?.title ?? null,
        content: msg.content,
        notificationId: notifState.notificationId,
        notificationStatus: notifState.status,
        isActed: Boolean(
          localActed ||
            repliedActed ||
            dismissedActionItemIds.has(`captain-card:${msg.id}`),
        ),
        suggestedActions: meta?.suggestedActions ?? [],
      });
    }
    return cards;
  }, [
    isCaptainSession,
    displayMessages,
    resolveCaptainCardNotification,
    actedCaptainCards,
    repliedCardActionsByMessageId,
    dismissedActionItemIds,
  ]);

  const captainPendingActions = usePendingActions({
    actionNeededItems: isCaptainSession ? inboxActionNeededItems : null,
    dismissedActionItemIds,
    actedCaptainCards,
    activeSessionId: isCaptainSession ? session.id : null,
    activeSessionTitle: session.title,
    activeProjectId: session.project_id,
    activeProjectName: projectName ?? null,
    pendingPermissions: isCaptainSession ? pendingPermissions : [],
    pendingQuestions: isCaptainSession ? pendingQuestions : [],
    pendingQuestionMessageId: pendingQuestionMsg?.id ?? null,
    pendingQuestionCreatedAt: pendingQuestionMsg?.created_at ?? null,
    captainCards: captainThreadCards,
    captainNotificationsLoaded,
  });

  // Only treat the inline workflow gate as rendered while its mission card is
  // actually in the chat timeline (the DAG canvas tab replaces the stream).
  const inlineVisibleGateIdentities = useMemo(() => {
    if (!activeTeamworkRun || teamworkCanvasTab === "dag") return [];
    const gateTask = resolveInlineGateTask(activeTeamworkRun, teamworkTasks);
    return gateTask
      ? [workflowGateIdentity(activeTeamworkRun.id, gateTask.id)]
      : [];
  }, [activeTeamworkRun, teamworkTasks, teamworkCanvasTab]);

  // Allow NeedsAttentionDrawer to route same-session Captain milestone actions
  // through handleTriggerCaptainSuggestedAction so the reply back-link pill &
  // in-thread acted state stay 100% in sync.
  useEffect(() => {
    if (!isCaptainSession || typeof window === "undefined") return;
    const onDrawerCardAction = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          sessionId: string;
          messageId: string;
          notificationId: string;
          prompt: string;
          label?: string;
          title?: string | null;
          kind?: string | null;
        }>
      ).detail;
      if (!detail || detail.sessionId !== session.id) return;
      handleTriggerCaptainSuggestedAction(
        detail.prompt,
        detail.label,
        detail.messageId,
        detail.notificationId,
        {
          title: detail.title,
          kind: detail.kind,
        },
      );
      if (!detail.notificationId) {
        onInboxSummaryNeedsRefresh?.();
      }
    };
    window.addEventListener(
      "helix-captain-drawer-card-action",
      onDrawerCardAction,
    );
    return () => {
      window.removeEventListener(
        "helix-captain-drawer-card-action",
        onDrawerCardAction,
      );
    };
  }, [
    isCaptainSession,
    session.id,
    handleTriggerCaptainSuggestedAction,
    onInboxSummaryNeedsRefresh,
  ]);
  let lastUserMessageIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUserMessageIndex = i;
      break;
    }
  }
  useEffect(() => {
    let active = true;
    setRemoteWorkerRuns([]);
    Promise.resolve(listRemoteDelegations(session.id))
      .then((list) => {
        if (active && Array.isArray(list)) {
          setRemoteWorkerRuns(list);
        }
      })
      .catch(() => {});

    let unlisten: UnlistenFn | null = null;
    void listen<RemoteDelegationSnapshot>("remote-worker-update", (event) => {
      if (!active) return;
      const incoming = event.payload;
      if (!incoming || incoming.parentSessionId !== session.id) return;
      setRemoteWorkerRuns((prev) => {
        const idx = prev.findIndex(
          (r) => r.remoteTaskId === incoming.remoteTaskId,
        );
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = incoming;
          return next;
        }
        return [...prev, incoming];
      });
    }).then((fn) => {
      if (active) {
        unlisten = fn;
      } else {
        fn();
      }
    });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [session.id]);

  const rawSubagentRuns = extractSubagentRuns(
    messages,
    toolCalls,
    liveSubagents,
    swarmMembers,
    isLoading,
  );
  const persistedSubagentTimestamps = useMemo(
    () =>
      isCaptainSession
        ? extractPersistedSubagentTimestamps(messages)
        : new Map<string, number>(),
    [isCaptainSession, messages],
  );
  const hasTerminalCaptainSubagents =
    isCaptainSession &&
    (rawSubagentRuns.some((r) => isTerminalCaptainSubagentStatus(r.status)) ||
      liveSubagents.some((s) => isTerminalCaptainSubagentStatus(s.status)));

  useEffect(() => {
    captainSubagentCompletedAtRef.current.clear();
    if (isCaptainSession) {
      setCaptainSubagentNowMs(Date.now());
    }
  }, [session.id, isCaptainSession]);

  useEffect(() => {
    if (!isCaptainSession) return;
    const now = Date.now();
    const map = captainSubagentCompletedAtRef.current;
    for (const run of rawSubagentRuns) {
      const key = run.conversationId || run.toolCallId;
      if (isTerminalCaptainSubagentStatus(run.status)) {
        const persistedTs =
          (run.conversationId
            ? persistedSubagentTimestamps.get(run.conversationId)
            : undefined) ?? persistedSubagentTimestamps.get(run.toolCallId);
        if (persistedTs !== undefined) {
          map.set(key, persistedTs);
          map.set(run.toolCallId, persistedTs);
        } else if (!map.has(key)) {
          map.set(key, now);
          map.set(run.toolCallId, now);
        }
      } else {
        map.delete(key);
        map.delete(run.toolCallId);
      }
    }
    for (const sub of liveSubagents) {
      if (isTerminalCaptainSubagentStatus(sub.status)) {
        if (!map.has(sub.sessionId)) {
          map.set(sub.sessionId, now);
        }
      } else {
        map.delete(sub.sessionId);
      }
    }
  }, [isCaptainSession, rawSubagentRuns, liveSubagents, persistedSubagentTimestamps]);

  useEffect(() => {
    if (!isCaptainSession) {
      prevCaptainSubagentLoadingRef.current = isLoading;
      return;
    }
    const wasLoading = prevCaptainSubagentLoadingRef.current;
    prevCaptainSubagentLoadingRef.current = isLoading;
    if (wasLoading && !isLoading) {
      const now = Date.now();
      setCaptainSubagentNowMs(now);
      setLiveSubagents((prev) => {
        if (prev.length === 0) return prev;
        const keptIds = new Set(
          pruneExpiredCaptainSubagents(
            prev.map((sub) => ({
              sessionId: sub.sessionId,
              status: sub.status,
              completedAtMs: captainSubagentCompletedAtRef.current.get(
                sub.sessionId,
              ),
            })),
            now,
            CAPTAIN_COMPLETED_SUBAGENT_TTL_MS,
          ).map((s) => s.sessionId),
        );
        return keptIds.size === prev.length
          ? prev
          : prev.filter((sub) => keptIds.has(sub.sessionId));
      });
    }
  }, [isCaptainSession, isLoading]);

  useEffect(() => {
    if (!hasTerminalCaptainSubagents) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setCaptainSubagentNowMs(now);
      setLiveSubagents((prev) => {
        if (prev.length === 0) return prev;
        const keptIds = new Set(
          pruneExpiredCaptainSubagents(
            prev.map((sub) => ({
              sessionId: sub.sessionId,
              status: sub.status,
              completedAtMs: captainSubagentCompletedAtRef.current.get(
                sub.sessionId,
              ),
            })),
            now,
            CAPTAIN_COMPLETED_SUBAGENT_TTL_MS,
          ).map((s) => s.sessionId),
        );
        return keptIds.size === prev.length
          ? prev
          : prev.filter((sub) => keptIds.has(sub.sessionId));
      });
    }, CAPTAIN_SUBAGENT_PRUNE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasTerminalCaptainSubagents]);

  const subagentRuns = isCaptainSession
    ? pruneExpiredCaptainSubagents(
        rawSubagentRuns.map((run) => {
          const key = run.conversationId || run.toolCallId;
          const completedAtMs =
            (run.conversationId
              ? persistedSubagentTimestamps.get(run.conversationId)
              : undefined) ??
            persistedSubagentTimestamps.get(run.toolCallId) ??
            captainSubagentCompletedAtRef.current.get(key) ??
            captainSubagentCompletedAtRef.current.get(run.toolCallId);
          return completedAtMs !== undefined
            ? { ...run, completedAtMs }
            : run;
        }),
        captainSubagentNowMs,
        CAPTAIN_COMPLETED_SUBAGENT_TTL_MS,
      )
    : rawSubagentRuns;
  const runningSubagentCount = subagentRuns.filter((r) =>
    ["running", "pending", "in_progress"].includes(r.status.toLowerCase()),
  ).length;
  const showComposerSubagentChip = !isCaptainSession && subagentRuns.length > 0;

  const toggleToolCallItem = useCallback((itemKey: string) => {
    setExpandedToolCalls((prev) => ({
      ...prev,
      [itemKey]: !prev[itemKey],
    }));
  }, []);

  const toggleToolCallGroup = useCallback((groupKey: string) => {
    setExpandedToolCallGroups((prev) => ({
      ...prev,
      [groupKey]: !prev[groupKey],
    }));
  }, []);

  const captainWorkstreamById = useMemo(() => {
    const map = new Map<string, CaptainWorkstreamSummary>();
    for (const ws of captainWorkstreams) {
      map.set(ws.sessionId, ws);
    }
    return map;
  }, [captainWorkstreams]);

  const mergedTimelineData = useMemo(
    () =>
      mergeMessagesWithOptimistic(displayMessages, sessionOptimisticMessages),
    [displayMessages, sessionOptimisticMessages],
  );

  const timelinePrecomputed = useMemo(() => {
    const timelineInputMessages = mergedTimelineData.messages;
    const timelineMessages = buildTimelineMessagesWithTeamworkPrompt(
      timelineInputMessages,
      activeTeamworkRun,
    );
    const teamworkCardInsertIndex = computeTeamworkCardInsertIndex(
      timelineMessages,
      activeTeamworkRun,
    );
    const hasTeamworkRun = Boolean(activeTeamworkRun);
    const hiddenMessageCount = Math.max(
      0,
      timelineMessages.length - visibleMessageCount,
    );
    const visibleStartIdx = hiddenMessageCount;
    const visibleMessages =
      hiddenMessageCount > 0
        ? timelineMessages.slice(visibleStartIdx)
        : timelineMessages;

    const answeredQuestionsByUserIdx = new Map<number, ParsedQuestion[]>();
    const answeredQuestionToolIndices = new Set<number>();
    const answeredUserIndices = new Set<number>();
    for (
      let visibleOffset = 0;
      visibleOffset < visibleMessages.length;
      visibleOffset++
    ) {
      const msg = visibleMessages[visibleOffset];
      if (msg.role !== "user") continue;
      const idx = visibleStartIdx + visibleOffset;
      const msgAttachments = parseMessageAttachments(msg.attachments);
      if (msgAttachments.length > 0) continue;
      const { comments: msgComments, cleanContent: afterBrowserComments } =
        parseBrowserCommentsFromMessage(msg.content);
      if (msgComments.length > 0) continue;
      const { comments: msgDiffComments, cleanContent: afterComments } =
        parseDiffCommentsFromMessage(afterBrowserComments);
      if (msgDiffComments.length > 0) continue;
      const parsedBadges = parseChatBadgesFromMessage(afterComments);
      const legacySkill = parsedBadges.badges
        ? { skill: null, cleanContent: parsedBadges.cleanContent }
        : parseLegacySkillSlashMessage(afterComments, agentSkills);
      const msgBadges: ChatMessageBadges | null =
        parsedBadges.badges ??
        (legacySkill.skill ? { skill: legacySkill.skill } : null);
      const cleanContent = parsedBadges.badges
        ? parsedBadges.cleanContent
        : legacySkill.cleanContent;
      const hasBadges = Boolean(
        msgBadges?.command ||
          msgBadges?.skill ||
          (msgBadges?.macros?.length ?? 0) > 0 ||
          (msgBadges?.quotes?.length ?? 0) > 0 ||
          (msgBadges?.workstreams?.length ?? 0) > 0,
      );
      if (!cleanContent || hasBadges) continue;
      const match = extractAnsweredQuestionMatchForUserMessage(
        timelineInputMessages,
        idx,
        {
          requireExplicitMatch: isCaptainSession || isPlanningSession,
          answerContent: cleanContent,
        },
      );
      if (match && match.questions.length > 0) {
        answeredQuestionsByUserIdx.set(idx, match.questions);
        answeredUserIndices.add(idx);
        if (match.toolIndex !== null) {
          answeredQuestionToolIndices.add(match.toolIndex);
        }
      }
    }

    const visibleEntries: Array<
      | { kind: "message"; msg: Message; idx: number }
      | {
          kind: "inlineQuestion";
          msg: Message;
          idx: number;
          questions: ParsedQuestion[];
        }
      | {
          kind: "toolGroup";
          groupKey: string;
          items: ToolCallGroupItem[];
          firstIdx: number;
        }
    > = [];
    let pendingToolItems: ToolCallGroupItem[] = [];
    let pendingToolGroupKey = "";
    let pendingToolFirstIdx = -1;
    const flushPendingTools = () => {
      if (pendingToolItems.length > 0) {
        visibleEntries.push({
          kind: "toolGroup",
          groupKey: pendingToolGroupKey,
          items: pendingToolItems,
          firstIdx: pendingToolFirstIdx,
        });
        pendingToolItems = [];
        pendingToolGroupKey = "";
        pendingToolFirstIdx = -1;
      }
    };
    for (
      let visibleOffset = 0;
      visibleOffset < visibleMessages.length;
      visibleOffset++
    ) {
      const msg = visibleMessages[visibleOffset];
      const idx = visibleStartIdx + visibleOffset;
      if (idx === teamworkCardInsertIndex && hasTeamworkRun) {
        flushPendingTools();
      }
      if (msg.role === "subagent") {
        if (idx === teamworkCardInsertIndex && hasTeamworkRun) {
          visibleEntries.push({ kind: "message", msg, idx });
        }
        continue;
      }
      if (msg.role === "tool") {
        const parsedTc = parsePersistedToolCall(msg.content);
        const captainMeta = parseCaptainMessageMetadata(msg.metadata_json);
        const isCaptainQuestionMsg =
          captainMeta?.captainMessageKind === "question";
        const inlineQuestions = parsedTc
          ? extractInlineAskQuestionsForToolMessage(
              displayMessages,
              idx,
              parsedTc,
              { allowEmptyOptions: isCaptainQuestionMsg },
            )
          : [];
        if (inlineQuestions.length > 0) {
          const isPendingAtBottom = idx === pendingQuestionToolIndex;
          const isRenderedAsAnsweredBelow =
            answeredQuestionToolIndices.has(idx);
          if (isPendingAtBottom || isRenderedAsAnsweredBelow) {
            if (isCaptainSession || isCaptainQuestionMsg) {
              if (idx === teamworkCardInsertIndex && hasTeamworkRun) {
                flushPendingTools();
                visibleEntries.push({ kind: "message", msg, idx });
              }
              continue;
            }
          } else {
            flushPendingTools();
            visibleEntries.push({
              kind: "inlineQuestion",
              msg,
              idx,
              questions: inlineQuestions,
            });
            continue;
          }
        }
        if (activeSettings.showToolCalls) {
          if (parsedTc) {
            const normalizedTc = normalizePersistedAskQuestionToolCall(
              displayMessages,
              idx,
              parsedTc,
            );
            if (pendingToolItems.length === 0) {
              pendingToolGroupKey = `tool-group-${msg.id}`;
              pendingToolFirstIdx = idx;
            }
            pendingToolItems.push({
              key: `msg-${msg.id}`,
              toolCall: normalizedTc,
            });
          }
        } else if (idx === teamworkCardInsertIndex && hasTeamworkRun) {
          visibleEntries.push({ kind: "message", msg, idx });
        }
        continue;
      }
      flushPendingTools();
      visibleEntries.push({ kind: "message", msg, idx });
    }
    flushPendingTools();

    return {
      timelineMessages,
      teamworkCardInsertIndex,
      hiddenMessageCount,
      visibleStartIdx,
      visibleMessages,
      answeredQuestionsByUserIdx,
      answeredUserIndices,
      visibleEntries,
    };
  }, [
    mergedTimelineData.messages,
    displayMessages,
    activeTeamworkRun,
    visibleMessageCount,
    agentSkills,
    isCaptainSession,
    isPlanningSession,
    pendingQuestionToolIndex,
    activeSettings.showToolCalls,
  ]);

  useEffect(() => {
    // Measure the actual chat/DAG content column (excluding static side panels
    // and the Teamwork Board) so narrow-pane behavior keys off the width the
    // main content really has.
    const el = contentColumnRef.current ?? paneRootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const updateWidth = (width: number) => {
      if (width > 0) {
        setIsNarrowPane(width < 650);
      }
    };
    updateWidth(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateWidth(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!showHeaderOverflowMenu) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !headerOverflowRef.current?.contains(target) &&
        !headerOverflowPopoverRef.current?.contains(target)
      ) {
        setShowHeaderOverflowMenu(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowHeaderOverflowMenu(false);
    };
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [showHeaderOverflowMenu]);

  const captainHeaderDisplay = isCaptainSession
    ? getCaptainHeaderDisplay(title, session.project_id, projectName)
    : null;
  const hideCaptainInlineRename = isSimpleMode && isCaptainSession;
  // In Simple Mode the switcher already labels default-titled Captains; keep
  // the project chip and "/" out so it never dangles with no title after it.
  const hideCaptainHeaderProjectChip =
    isSimpleMode && isCaptainSession && !captainHeaderDisplay?.showTitle;
  const captainHeaderLeftHasContent = Boolean(
    !isCaptainSession ||
      isEditingTitle ||
      captainHeaderDisplay?.showTitle ||
      !isSimpleMode ||
      (projectName && !hideCaptainHeaderProjectChip) ||
      onBack ||
      compact ||
      onTileHeaderPointerDown,
  );
  const compactSimpleCaptainHeaderRow =
    isMobileViewport && !captainHeaderLeftHasContent;

  return (
    <div
      ref={paneRootRef}
      onDragEnter={handlePaneDragEnter}
      onDragOver={handlePaneDragOver}
      onDragLeave={handlePaneDragLeave}
      onDrop={handlePaneDrop}
      className="relative flex-1 h-full min-h-0 overflow-hidden flex flex-col bg-background helix-glass-canvas"
    >
      {isDraggingFiles && (
        <div
          data-testid="chat-file-drop-overlay"
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center bg-background/70 backdrop-blur-[1px] p-4"
        >
          <div className="flex flex-col items-center gap-2 rounded-xl border-2 border-dashed border-primary bg-card/95 px-6 py-5 shadow-lg text-center">
            <Upload className="h-6 w-6 text-primary" />
            <p className="text-sm font-medium text-foreground">
              Drop files to attach
            </p>
            <p className="text-xs text-muted-foreground">
              Up to 20 MB per file
            </p>
          </div>
        </div>
      )}
      {!isPlanningDrawer && (
      <div
        data-pane-header="true"
        data-pane-focused={compact ? (isFocused ? "true" : "false") : undefined}
        onPointerDown={onTileHeaderPointerDown}
        className={cn(
          "shrink-0 flex flex-nowrap items-center justify-between border-b gap-1.5 md:gap-2 min-w-0 overflow-hidden transition-colors",
          compact
            ? cn(
                "h-8 px-2.5 py-0 border-t-2",
                isFocused
                  ? "border-t-primary bg-primary/[0.06] border-b-primary/25"
                  : "border-t-transparent bg-background helix-glass-header border-b-border",
              )
            : "h-10 md:h-11 px-2 sm:px-3 py-0 bg-background helix-glass-header border-b-border",
          onTileHeaderPointerDown && "cursor-grab active:cursor-grabbing select-none",
        )}
      >
        <div
          className={cn(
            "flex items-center gap-1 md:gap-1.5 min-w-0 overflow-hidden",
            compactSimpleCaptainHeaderRow ? "hidden" : "flex-1",
          )}
        >
          {onTileHeaderPointerDown && (
            <GripVertical
              className="h-3.5 w-3.5 text-muted-foreground/50 shrink-0"
              aria-hidden="true"
            />
          )}
          {compact && (
            <span
              aria-hidden="true"
              className={cn(
                "h-1.5 w-1.5 rounded-full shrink-0",
                isFocused ? "bg-primary" : "bg-muted-foreground/30",
              )}
            />
          )}
          {onBack && (
            <Button variant="ghost" size="xs" onClick={onBack}>
              ← Back
            </Button>
          )}
          {projectName && !hideCaptainHeaderProjectChip && (
            <>
              <button
                type="button"
                onClick={onOpenProject}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-secondary text-secondary-foreground text-xs font-medium hover:bg-secondary/80 shrink-0"
                title={`Open ${projectName} settings`}
              >
                <FolderKanban className="h-3 w-3" />
                <span className="truncate max-w-[84px] sm:max-w-[110px]">{projectName}</span>
              </button>
              <span className="text-muted-foreground text-xs">/</span>
            </>
          )}
          {isEditingTitle && !isReadOnlyChildSession ? (
            <Input
              aria-label="Rename chat"
              autoFocus
              className="h-7 text-sm font-semibold px-2 w-44"
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onBlur={saveTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  saveTitle();
                } else if (e.key === "Escape") {
                  setDraftTitle(title);
                  setIsEditingTitle(false);
                }
              }}
            />
          ) : (
            <div className="group flex items-center gap-1 min-w-0 overflow-hidden">
              {isCaptainSession ? (() => {
                const captainHeader = getCaptainHeaderDisplay(
                  title,
                  session.project_id,
                  projectName,
                );
                return (
                  <>
                    {!isSimpleMode && (
                      <span
                        data-testid="session-captain-badge"
                        onDoubleClick={
                          !isReadOnlyChildSession && !captainHeader.showTitle
                            ? () => setIsEditingTitle(true)
                            : undefined
                        }
                        title={(() => {
                          const scopeLabel = session.project_id
                            ? t("captain:header.projectScopedCaptain")
                            : t("captain:header.workspaceWideCaptain");
                          return !isReadOnlyChildSession &&
                            !captainHeader.showTitle
                            ? t("captain:header.doubleClickToRename", {
                                label: scopeLabel,
                              })
                            : scopeLabel;
                        })()}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full bg-primary/15 text-primary text-[11px] font-semibold min-w-0 max-w-full overflow-hidden md:shrink-0",
                          captainHeader.badgeLabel
                            ? "px-2 py-0.5 mr-0.5 md:mr-1"
                            : "p-1 mr-0.5",
                          !isReadOnlyChildSession &&
                            !captainHeader.showTitle &&
                            "cursor-pointer",
                        )}
                      >
                        <Compass className="h-3 w-3 shrink-0" />
                        {captainHeader.badgeLabel && (
                          <span className="truncate">
                            {captainHeader.badgeLabel}
                          </span>
                        )}
                      </span>
                    )}
                    {captainHeader.showTitle && (
                      <h2
                        onDoubleClick={
                          !isReadOnlyChildSession
                            ? () => setIsEditingTitle(true)
                            : undefined
                        }
                        className={cn(
                          "font-semibold text-sm truncate",
                          !isReadOnlyChildSession && "cursor-pointer",
                        )}
                        title={
                          !isReadOnlyChildSession
                            ? "Double-click to rename"
                            : undefined
                        }
                      >
                        {captainHeader.displayTitle}
                      </h2>
                    )}
                  </>
                );
              })() : (
                <h2
                  onDoubleClick={
                    !isReadOnlyChildSession
                      ? () => setIsEditingTitle(true)
                      : undefined
                  }
                  className={cn(
                    "font-semibold text-sm truncate",
                    !isReadOnlyChildSession && "cursor-pointer",
                  )}
                  title={
                    !isReadOnlyChildSession
                      ? "Double-click to rename"
                      : undefined
                  }
                >
                  {title}
                </h2>
              )}
              {!isReadOnlyChildSession && !hideCaptainInlineRename && (
                <button
                  type="button"
                  aria-label="Rename chat"
                  onClick={() => {
                    setDraftTitle(title);
                    setIsEditingTitle(true);
                  }}
                  className={cn(
                    "hidden md:inline-flex group-hover:opacity-100 focus:opacity-100 p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0 transition-opacity",
                    compact ? "opacity-0" : "opacity-60",
                  )}
                >
                  <Pencil className="h-3 w-3" />
                </button>
              )}
            </div>
          )}
        </div>
        <div
          data-testid="session-header-actions"
          className={cn(
            "flex items-center gap-1 shrink-0",
            compactSimpleCaptainHeaderRow && "flex-1 min-w-0 justify-end",
          )}
        >
          {isCaptainSession && (
            <>
              <CaptainWakeupsPill
                wakeups={captainWakeups}
                onCancel={handleCancelCaptainWakeup}
              />
              <button
                type="button"
                data-testid="captain-workstreams-toggle"
                aria-label={t("captain:header.toggleWorkstreams")}
                aria-expanded={showCaptainWorkstreams}
                onClick={() => {
                  setShowCaptainWorkstreams((v) => {
                    const next = !v;
                    if (next) {
                      if (isSimpleMode || isMobileViewport) {
                        setShowSidePanel(false);
                      }
                      void refreshCaptainWorkstreams();
                    }
                    return next;
                  });
                }}
                className={cn(
                  "inline-flex items-center gap-1 sm:gap-1.5 h-8 sm:h-7 px-2 rounded-md border text-xs font-medium transition-colors cursor-pointer shrink-0",
                  showCaptainWorkstreams
                    ? "border-primary/40 bg-primary/15 text-primary"
                    : "border-border/80 bg-muted/40 hover:bg-accent text-foreground/85 hover:text-foreground",
                )}
              >
                <GitFork className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">
                  {t("captain:header.workstreams")}
                </span>
                <span
                  data-testid="captain-workstreams-toggle-count"
                  className="tabular-nums text-[11px] px-1 rounded bg-background/70"
                >
                  {inFlightCaptainWorkstreamCount}
                </span>
                {attentionCaptainWorkstreamCount > 0 && (
                  <span
                    data-testid="captain-workstreams-attention-dot"
                    className="h-1.5 w-1.5 rounded-full bg-amber-500"
                    aria-hidden="true"
                  />
                )}
                {runningCaptainWorkstreamCount > 0 && (
                  <span
                    data-testid="captain-workstreams-running-dot"
                    className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse"
                    aria-hidden="true"
                  />
                )}
                {watchingCaptainWorkstreamCount > 0 && (
                  <span
                    data-testid="captain-workstreams-watching-dot"
                    className="h-1.5 w-1.5 rounded-full bg-sky-500 animate-pulse"
                    aria-hidden="true"
                  />
                )}
                {queuedCaptainWorkstreamCount > 0 && (
                  <>
                    {attentionCaptainWorkstreamCount === 0 && (
                      <span
                        className="sm:hidden h-1.5 w-1.5 rounded-full bg-amber-500"
                        aria-hidden="true"
                      />
                    )}
                    <span
                      data-testid="captain-workstreams-header-queued-chip"
                      title={t("captain:header.queuedTooltip")}
                      className="hidden sm:inline-flex items-center px-1 py-0 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 text-[10px] font-medium tabular-nums"
                    >
                      {t("captain:header.queuedCount", {
                        count: queuedCaptainWorkstreamCount,
                      })}
                    </span>
                  </>
                )}
              </button>
              <button
                type="button"
                data-testid="captain-plan-toggle"
                aria-label={t("captain:header.togglePlanDrawer")}
                aria-expanded={showCaptainPlanDrawer}
                onClick={() => {
                  setShowCaptainPlanDrawer((v) => {
                    const next = !v;
                    if (next) void refreshCaptainPlans();
                    return next;
                  });
                }}
                className={cn(
                  "inline-flex items-center gap-1 sm:gap-1.5 h-8 sm:h-7 px-2 rounded-md border text-xs font-medium transition-colors cursor-pointer shrink-0",
                  showCaptainPlanDrawer
                    ? "border-primary/40 bg-primary/15 text-primary"
                    : "border-border/80 bg-muted/40 hover:bg-accent text-foreground/85 hover:text-foreground",
                )}
              >
                <ClipboardList className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">
                  {captainPlans.length > 0
                    ? t("captain:header.plans")
                    : t("captain:header.plan")}
                </span>
                {captainPlans.length > 0 && (
                  <span
                    data-testid="captain-plan-count-badge"
                    className="tabular-nums text-[11px] px-1 rounded bg-background/70"
                  >
                    {captainPlans.length}
                  </span>
                )}
              </button>
              {showFullControls && (
              <button
                type="button"
                data-testid="captain-internal-log-toggle"
                aria-label={t("captain:header.toggleInternalLog")}
                aria-pressed={showSidePanel && sidePanelTab === "captain-log"}
                onClick={() => {
                  if (showSidePanel && sidePanelTab === "captain-log") {
                    setShowSidePanel(false);
                  } else {
                    openSidePanelTab("captain-log");
                  }
                }}
                className={cn(
                  "hidden md:inline-flex items-center gap-1.5 h-7 px-2 rounded-md border text-xs font-medium transition-colors cursor-pointer shrink-0",
                  showSidePanel && sidePanelTab === "captain-log"
                    ? "border-primary/40 bg-primary/15 text-primary"
                    : "border-border/80 bg-muted/40 hover:bg-accent text-foreground/85 hover:text-foreground",
                )}
              >
                <Terminal className="h-3.5 w-3.5 shrink-0" />
                <span className="hidden sm:inline">
                  {t("captain:header.internalLog")}
                </span>
              </button>
              )}
            </>
          )}
          {showFullControls && effectiveWorkerNodeId && (
            <SessionWorkerPill
              session={session}
              workerNode={activeWorkerNode}
              workerNodes={workerNodes}
              remoteWorkingDir={
                session.remote_working_dir ?? pendingRemoteWorkingDir
              }
              remoteSyncMode={
                session.remote_sync_mode ?? pendingRemoteSyncMode
              }
              reachability={workerReachability}
              onRefreshReachability={() =>
                setWorkerProbeTrigger((t) => t + 1)
              }
              onHandoff={async (input) => {
                const updated = await handoffSessionWorker(input);
                onSessionUpdated?.(updated);
                setSelectedWorkerNodeId(updated.worker_node_id ?? null);
                setPendingRemoteWorkingDir(updated.remote_working_dir ?? null);
                setPendingRemoteSyncMode(
                  (updated.remote_sync_mode as import("../types").RemoteSyncMode | null) ??
                    null,
                );
                setSelectedRemoteAgentId(
                  updated.remote_agent_connection_id ?? "",
                );
                setHasExplicitRemoteAgentChoice(
                  Boolean(updated.remote_agent_connection_id),
                );
                setRemoteConfigOptions([]);
                setRemoteConfigProbeError(null);
                await loadMessages();
                void refreshSessionGitBranch(updated.id);
              }}
              compact={compact || isNarrowPane}
              openRequestToken={workerPillOpenToken}
            />
          )}
          {(showFullControls ||
            !isCaptainSession ||
            Boolean(activeTeamworkRun || (!isCaptainSession && teamworkEnabled))) && (() => {
            const isWorktreeSession = Boolean(
              session.worktree_path || session.worktree_branch,
            );
            const displayedGitBranch =
              liveGitBranchLoadedForSessionId === session.id
                ? liveGitBranch
                : (session.worktree_branch ?? null);
            if (!displayedGitBranch) return null;
            const tooltip = isWorktreeSession
              ? session.worktree_path
                ? `Worktree: ${session.worktree_path} (${displayedGitBranch})`
                : `Worktree: ${displayedGitBranch}`
              : `Branch: ${displayedGitBranch}`;
            return (
              <span
                data-testid="session-git-branch-badge"
                data-branch-kind={isWorktreeSession ? "worktree" : "repo"}
                title={tooltip}
                className={cn(
                  "hidden md:inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-mono max-w-[96px] sm:max-w-[140px] md:max-w-[180px] truncate shrink-0",
                  isWorktreeSession
                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                    : "border-border bg-muted/50 text-muted-foreground",
                )}
              >
                <GitBranch className="h-3 w-3 shrink-0" />
                <span className="truncate">{displayedGitBranch}</span>
              </span>
            );
          })()}
          {showFullControls && (
          <SessionSourceControlChips
            sessionId={session.id}
            onOpenPullRequest={onOpenPullRequest}
            onOpenIssue={onOpenIssue}
            onFixFailingChecks={
              !isReadOnlyChildSession && session.project_id
                ? (prNum) => {
                    void handleFixFailingChecks(prNum).catch((err) =>
                      setError(String(err)),
                    );
                  }
                : undefined
            }
            onAddressPrReviewComments={
              !isReadOnlyChildSession && session.project_id
                ? (prNum) => {
                    void handleAddressPrReviewComments(prNum).catch((err) =>
                      setError(String(err)),
                    );
                  }
                : undefined
            }
          />
          )}
          {showFullControls &&
            agentConnections.find((a) => a.id === selectedAgentId)?.transport ===
            "devin-cloud" && (
            <DevinSessionControls
              sessionId={session.id}
              acpSessionId={session.acp_session_id}
              isLoading={isLoading}
              refreshTrigger={devinRefreshTrigger}
              compact={compact || isNarrowPane}
              onInfoChange={setDevinSessionInfo}
              onMessagesSynced={() => {
                void loadMessages();
              }}
            />
          )}
          {isSimpleMode && !showFullControls && showSidePanel && (
            <Button
              type="button"
              variant="secondary"
              size="icon"
              aria-label={t("sidePanel.toggleSidePanel")}
              title={t("sidePanel.backToChat")}
              onClick={() => setShowSidePanel(false)}
              className="h-7 w-7 text-foreground shrink-0"
            >
              <PanelRightClose className="h-3.5 w-3.5" />
            </Button>
          )}
          {isSimpleMode && (
            <Button
              type="button"
              variant={showSimpleAdvancedControls ? "secondary" : "ghost"}
              size="icon"
              data-testid="simple-expand-controls-toggle"
              aria-label={
                showSimpleAdvancedControls
                  ? "Hide advanced controls"
                  : "Show advanced controls"
              }
              aria-expanded={showSimpleAdvancedControls}
              title={
                showSimpleAdvancedControls
                  ? "Hide advanced controls"
                  : "Show Internal Log, branch & worker controls"
              }
              onClick={() => setShowSimpleAdvancedControls((v) => !v)}
              className="h-7 w-7 text-muted-foreground hover:text-foreground shrink-0"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </Button>
          )}
          {showFullControls && (isNarrowPane || isMobileViewport ? (
            <div ref={headerOverflowRef} className="relative">
              <Button
                type="button"
                variant={showHeaderOverflowMenu ? "secondary" : "ghost"}
                size="icon"
                aria-label="More tile actions"
                aria-expanded={showHeaderOverflowMenu}
                title="More actions"
                onClick={() => setShowHeaderOverflowMenu((v) => !v)}
                className="h-8 w-8 md:h-6 md:w-6 relative"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
                {(browserState.isOpen || activeTerminalCount > 0) && (
                  <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-emerald-500" />
                )}
              </Button>
              {showHeaderOverflowMenu &&
                createPortal(
                  <div
                    ref={headerOverflowPopoverRef}
                    role="menu"
                    aria-label="Tile actions"
                    style={{
                      position: "fixed",
                      left: headerOverflowPosition?.left ?? 8,
                      width: headerOverflowPosition?.width ?? 192,
                      maxHeight: headerOverflowPosition?.maxHeight,
                      ...(headerOverflowPosition?.top !== undefined
                        ? { top: headerOverflowPosition.top }
                        : headerOverflowPosition?.bottom !== undefined
                          ? { bottom: headerOverflowPosition.bottom }
                          : { top: 8 }),
                    }}
                    className="z-[90] overflow-y-auto rounded-lg border border-border bg-card text-card-foreground shadow-xl p-1 text-xs"
                  >
                  {!isReadOnlyChildSession && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowHeaderOverflowMenu(false);
                        setDraftTitle(title);
                        setIsEditingTitle(true);
                      }}
                      className="md:hidden w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left hover:bg-accent"
                    >
                      <Pencil className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>Rename chat</span>
                    </button>
                  )}
                  {isCaptainSession && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowHeaderOverflowMenu(false);
                        if (showSidePanel && sidePanelTab === "captain-log") {
                          setShowSidePanel(false);
                        } else {
                          openSidePanelTab("captain-log");
                        }
                      }}
                      className="md:hidden w-full flex items-center justify-between px-2.5 py-1.5 rounded text-left hover:bg-accent"
                    >
                      <span className="flex items-center gap-2">
                        <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>Internal Log</span>
                      </span>
                      {showSidePanel && sidePanelTab === "captain-log" && (
                        <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                      )}
                    </button>
                  )}
                  {!isReadOnlyChildSession && !session.worktree_branch && session.project_id && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={isCreatingWorktree}
                      onClick={async () => {
                        setShowHeaderOverflowMenu(false);
                        setIsCreatingWorktree(true);
                        setError(null);
                        try {
                          const updated = await createSessionWorktree(
                            session.id,
                          );
                          onSessionUpdated?.(updated);
                          void refreshSessionGitBranch(updated.id);
                        } catch (err) {
                          setError(String(err));
                        } finally {
                          setIsCreatingWorktree(false);
                        }
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left hover:bg-accent disabled:opacity-50"
                    >
                      <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>
                        {isCreatingWorktree ? "Creating…" : "Create git worktree"}
                      </span>
                    </button>
                  )}
                  {activeTeamworkRun && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowHeaderOverflowMenu(false);
                        setShowTeamworkDrawer((v) => !v);
                      }}
                      className="w-full flex items-center justify-between px-2.5 py-1.5 rounded text-left hover:bg-accent"
                    >
                      <span className="flex items-center gap-2">
                        <Users className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>Team Board</span>
                      </span>
                      {activeTeamworkRun.status === "running" && (
                        <span className="h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
                      )}
                    </button>
                  )}
                  {!isReadOnlyChildSession && onDelegateToAgent && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowHeaderOverflowMenu(false);
                        setShowDelegateModal(true);
                      }}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left hover:bg-accent"
                    >
                      <GitFork className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>Delegate to agent</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowHeaderOverflowMenu(false);
                      if (showSidePanel && sidePanelTab === "terminal") {
                        setShowSidePanel(false);
                      } else {
                        openSidePanelTab("terminal");
                      }
                    }}
                    className="w-full flex items-center justify-between px-2.5 py-1.5 rounded text-left hover:bg-accent"
                  >
                    <span className="flex items-center gap-2">
                      <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>Terminal</span>
                    </span>
                    {activeTerminalCount > 0 && (
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    )}
                  </button>
                  {showScreenPanelOption && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowHeaderOverflowMenu(false);
                        if (showSidePanel && sidePanelTab === "screen") {
                          setShowSidePanel(false);
                        } else {
                          openSidePanelTab("screen");
                        }
                      }}
                      className="w-full flex items-center justify-between px-2.5 py-1.5 rounded text-left hover:bg-accent"
                    >
                      <span className="flex items-center gap-2">
                        <Monitor className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>Screen</span>
                      </span>
                      {screenStatus?.active && (
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setShowHeaderOverflowMenu(false);
                      setShowSidePanel((v) => !v);
                    }}
                    className="w-full flex items-center justify-between px-2.5 py-1.5 rounded text-left hover:bg-accent"
                  >
                    <span className="flex items-center gap-2">
                      <PanelRight className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>Side panel</span>
                    </span>
                    {browserState.isOpen && (
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    )}
                  </button>
                  {onDetachWindow && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={isDetachButtonDisabled}
                      onClick={() => {
                        setShowHeaderOverflowMenu(false);
                        triggerDetachWindow();
                      }}
                      className="md:hidden w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left hover:bg-accent disabled:opacity-50 disabled:pointer-events-none"
                    >
                      <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" />
                      <span>Pop out to window</span>
                    </button>
                  )}
                  {onClose && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowHeaderOverflowMenu(false);
                        onClose();
                      }}
                      className="md:hidden w-full flex items-center gap-2 px-2.5 py-1.5 rounded text-left text-destructive hover:bg-destructive/10"
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>Close chat</span>
                    </button>
                  )}
                </div>,
                document.body,
              )}
            </div>
          ) : (
            <>
              {activeTeamworkRun && (
                <Button
                  type="button"
                  variant={showTeamworkDrawer ? "secondary" : "ghost"}
                  size="icon"
                  aria-label="Team Board"
                  title={
                    showTeamworkDrawer
                      ? "Close Teamwork Board"
                      : "Open Teamwork Board"
                  }
                  onClick={() => setShowTeamworkDrawer((v) => !v)}
                  className={cn(
                    "h-7 w-7 relative",
                    showTeamworkDrawer
                      ? "text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Users className="h-3.5 w-3.5" />
                  {activeTeamworkRun.status === "running" && (
                    <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
                  )}
                </Button>
              )}
              {!isReadOnlyChildSession && !session.worktree_branch && session.project_id && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Create git worktree"
                  title={
                    isCreatingWorktree
                      ? "Creating git worktree…"
                      : "Isolate session in a Git worktree"
                  }
                  disabled={isCreatingWorktree}
                  className="h-7 w-7 text-muted-foreground hover:text-foreground"
                  onClick={async () => {
                    setIsCreatingWorktree(true);
                    setError(null);
                    try {
                      const updated = await createSessionWorktree(session.id);
                      onSessionUpdated?.(updated);
                      void refreshSessionGitBranch(updated.id);
                    } catch (err) {
                      setError(String(err));
                    } finally {
                      setIsCreatingWorktree(false);
                    }
                  }}
                >
                  {isCreatingWorktree ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <GitBranch className="h-3.5 w-3.5" />
                  )}
                </Button>
              )}
              {!isReadOnlyChildSession && onDelegateToAgent && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Delegate to agent"
                  title="Delegate sub-task to another ACP agent"
                  onClick={() => setShowDelegateModal(true)}
                  className="h-7 w-7 text-muted-foreground hover:text-foreground"
                >
                  <GitFork className="h-3.5 w-3.5" />
                </Button>
              )}
              <ShortcutTooltip
                label={t("sidePanel.terminal")}
                shortcut={activeSettings.workspaceShortcuts.toggleTerminal}
                placement="bottom"
              >
                <Button
                  variant={
                    showSidePanel && sidePanelTab === "terminal"
                      ? "secondary"
                      : "ghost"
                  }
                  size="icon"
                  aria-label="Open terminal"
                  onClick={() => {
                    if (showSidePanel && sidePanelTab === "terminal") {
                      setShowSidePanel(false);
                    } else {
                      openSidePanelTab("terminal");
                    }
                  }}
                  className={cn(
                    "h-7 w-7 relative",
                    showSidePanel && sidePanelTab === "terminal"
                      ? "text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Terminal className="h-3.5 w-3.5" />
                  {activeTerminalCount > 0 && (
                    <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  )}
                </Button>
              </ShortcutTooltip>
              {showScreenPanelOption && (
                <Button
                  variant={
                    showSidePanel && sidePanelTab === "screen"
                      ? "secondary"
                      : "ghost"
                  }
                  size="icon"
                  aria-label="Open screen"
                  title={
                    screenStatus?.active
                      ? `Virtual display (${screenStatus.display || "active"})`
                      : "Virtual display screen"
                  }
                  onClick={() => {
                    if (showSidePanel && sidePanelTab === "screen") {
                      setShowSidePanel(false);
                    } else {
                      openSidePanelTab("screen");
                    }
                  }}
                  className={cn(
                    "h-7 w-7 relative",
                    showSidePanel && sidePanelTab === "screen"
                      ? "text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Monitor className="h-3.5 w-3.5" />
                  {screenStatus?.active && (
                    <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  )}
                </Button>
              )}
              <ShortcutTooltip
                label={t("sidePanel.toggleDiffReview")}
                shortcut={activeSettings.workspaceShortcuts.toggleDiffReview}
                placement="bottom"
              >
                <Button
                  variant={showSidePanel ? "secondary" : "ghost"}
                  size="icon"
                  aria-label="Toggle side panel"
                  onClick={() => setShowSidePanel((v) => !v)}
                  className={cn(
                    "h-7 w-7 relative",
                    showSidePanel
                      ? "text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <PanelRight className="h-3.5 w-3.5" />
                  {browserState.isOpen && (
                    <span className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-emerald-500" />
                  )}
                </Button>
              </ShortcutTooltip>
            </>
          ))}
          {!compact && (onExpandTile || onClose) && (
            <span
              className="hidden md:inline-block h-4 w-px bg-border/70 mx-0.5 shrink-0"
              aria-hidden="true"
            />
          )}
          {onDetachWindow && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={isDetachButtonDisabled}
              aria-label="Pop out to window"
              title="Pop out to new window"
              onClick={(e) => {
                e.stopPropagation();
                triggerDetachWindow();
              }}
              className={cn(
                compact ? "h-6 w-6" : "hidden md:inline-flex md:h-7 md:w-7",
                "text-muted-foreground hover:text-foreground",
              )}
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </Button>
          )}
          {onDockToMainWindow && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={isDockingLocal}
              aria-label="Dock to main window"
              title="Dock back into main window"
              onClick={(e) => {
                e.stopPropagation();
                triggerDockToMainWindow();
              }}
              className="h-9 w-9 md:h-7 md:w-7 text-muted-foreground hover:text-foreground"
            >
              <ArrowDownLeft className="h-3.5 w-3.5" />
            </Button>
          )}
          {onExpandTile && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Expand tile"
              title="Expand to single pane"
              onClick={(e) => {
                e.stopPropagation();
                onExpandTile();
              }}
              className="h-6 w-6"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </Button>
          )}
          {onClose && (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Close session"
              title={onExpandTile ? "Close pane" : "Close chat"}
              onClick={(e) => {
                e.stopPropagation();
                onClose();
              }}
              className={cn(
                compact ? "h-6 w-6" : "hidden md:inline-flex md:h-7 md:w-7",
                "text-muted-foreground hover:text-foreground",
              )}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          )}
        </div>
      </div>
      )}

      {isCaptainSession && !isPlanningDrawer && showCaptainPlanDrawer && (
        <CaptainPlanDrawer
          captainSession={session}
          plans={captainPlans}
          loading={captainPlansLoading}
          projects={projects}
          currentProjectName={projectName}
          agents={agentConnections}
          defaultAgentId={selectedAgentId}
          configOptions={activeWorkerNode ? remoteConfigOptions : configOptions}
          voiceSupported={voiceSupported}
          voiceLiveStreaming={Boolean(activeSettings.voiceLiveStreaming)}
          onOpenAgents={onOpenAgents ?? (() => setShowAgents(true))}
          onPlansChange={setCaptainPlans}
          onSendToCaptain={(handoffText) => {
            setShowCaptainPlanDrawer(false);
            void send(handoffText);
          }}
          onInsertIntoComposer={(handoffText) => {
            setShowCaptainPlanDrawer(false);
            setInput(handoffText);
            window.requestAnimationFrame(() => {
              composerInputRef.current?.focus();
            });
          }}
          onClose={() => setShowCaptainPlanDrawer(false)}
          prefill={planPrefill}
          onPrefillConsumed={onConsumePlanPrefill}
          renderPlanningSession={({
            session: planSession,
            projectName: planProjectName,
            initialAutoSendPrompt: planInitialAutoSend,
            onConsumeInitialAutoSendPrompt: onConsumePlanAutoSend,
            onMessagesChange: onPlanMessagesChange,
            onSessionUpdated: onPlanSessionUpdated,
          }) => (
            <SessionView
              key={planSession.id}
              session={planSession}
              projectName={planProjectName}
              projects={projects}
              settings={settings}
              onUpdateSettings={onUpdateSettings}
              onOpenSession={onOpenSession}
              onOpenAgents={onOpenAgents}
              onOpenSettingsTab={onOpenSettingsTab}
              isPlanningDrawer
              compact
              isFocused
              initialAutoSendPrompt={planInitialAutoSend}
              onConsumeInitialAutoSendPrompt={onConsumePlanAutoSend}
              onMessagesChange={onPlanMessagesChange}
              onSessionUpdated={onPlanSessionUpdated}
            />
          )}
        />
      )}

      <div className="relative flex-1 flex min-h-0">
        <div
          ref={contentColumnRef}
          className="flex-1 flex flex-col min-w-0 min-h-0"
        >
          {!worktreeSetupDismissed && (
            <WorktreeSetupBanner
              state={worktreeSetupState}
              canRunSetup={Boolean(
                session.worktree_path &&
                  (worktreeConfig?.setupCommands.length ||
                    worktreeSetupState.setupCommands?.length),
              )}
              isRunningSetup={isRunningWorktreeSetup}
              onReviewTrust={() => setTrustModalOpen(true)}
              onRerunSetup={() => void handleRerunWorktreeSetup()}
              onDismiss={() => setWorktreeSetupDismissed(true)}
            />
          )}
          {session.parent_session_id && !isPlanningSession && (
            <div
              data-testid="teamwork-child-session-banner"
              role="region"
              aria-label="Teamwork subtask context"
              className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 border-b border-violet-500/25 bg-violet-500/8 text-xs"
            >
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-violet-500/15 text-violet-400 font-semibold text-[11px] shrink-0">
                  <Users className="h-3 w-3 shrink-0" />
                  <span>
                    {parentTeamworkContext?.task ||
                    parentTeamworkContext?.run ||
                    !parentTeamworkContext?.loaded ||
                    /^\[T\d+\]|teamwork/i.test(session.title)
                      ? "Teamwork Subtask"
                      : "Child Session"}
                  </span>
                </span>
                {parentTeamworkContext?.task?.task_key && (
                  <span
                    data-testid="teamwork-child-task-key"
                    className="px-1.5 py-0.5 rounded bg-violet-500/20 text-violet-400 font-mono text-[10px] font-semibold shrink-0"
                  >
                    {parentTeamworkContext.task.task_key}
                  </span>
                )}
                {parentTeamworkContext?.task?.assigned_role && (
                  <span className="px-1.5 py-0.5 rounded bg-muted/80 text-muted-foreground text-[10px] font-medium shrink-0">
                    {parentTeamworkContext.task.assigned_role.replace(/_/g, " ")}
                  </span>
                )}
                <nav
                  aria-label="Teamwork session breadcrumb"
                  className="inline-flex items-center gap-1 min-w-0 text-muted-foreground"
                >
                  {onOpenSession ? (
                    <button
                      type="button"
                      onClick={() => onOpenSession(session.parent_session_id!)}
                      className="truncate max-w-[200px] sm:max-w-[260px] text-foreground/90 hover:text-violet-400 hover:underline font-medium transition-colors cursor-pointer"
                      title={
                        parentTeamworkContext?.parentSessionTitle ??
                        "Parent Teamwork Session"
                      }
                    >
                      {parentTeamworkContext?.parentSessionTitle ??
                        "Parent Teamwork Session"}
                    </button>
                  ) : (
                    <span className="truncate max-w-[200px] sm:max-w-[260px] text-foreground/90 font-medium">
                      {parentTeamworkContext?.parentSessionTitle ??
                        "Parent Teamwork Session"}
                    </span>
                  )}
                  <ChevronRight className="h-3 w-3 shrink-0 opacity-60" />
                  <span className="truncate max-w-[220px] sm:max-w-[320px] text-foreground">
                    {parentTeamworkContext?.task?.title ?? session.title}
                  </span>
                </nav>
              </div>
              {onOpenSession && !hideParentBackButton && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="teamwork-back-to-parent-btn"
                  onClick={() => onOpenSession(session.parent_session_id!)}
                  className="shrink-0 border-violet-500/35 bg-violet-500/10 hover:bg-violet-500/20 text-violet-400 hover:text-violet-300"
                >
                  <ArrowLeft className="h-3 w-3 mr-1" />
                  Back to Parent Teamwork
                </Button>
              )}
            </div>
          )}
          {((!isCaptainSession && teamworkEnabled) || activeTeamworkRun) && (
            <div className="shrink-0 h-10 flex items-center justify-between gap-2 px-3.5 border-b border-border bg-card/30">
              <div
                role="tablist"
                aria-label="Session views"
                className="inline-flex items-center rounded-lg border border-border/80 bg-background/60 p-0.5 text-xs"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={teamworkCanvasTab === "chat"}
                  onClick={() => setTeamworkCanvasTab("chat")}
                  className={cn(
                    "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border-b-2 transition-colors font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                    teamworkCanvasTab === "chat"
                      ? "bg-card text-foreground shadow-xs border-primary"
                      : "text-muted-foreground hover:text-foreground border-transparent",
                  )}
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  <span>Chat</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={teamworkCanvasTab === "dag"}
                  onClick={openTeamworkDagView}
                  className={cn(
                    "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border-b-2 transition-colors font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50",
                    teamworkCanvasTab === "dag"
                      ? "bg-card text-foreground shadow-xs border-violet-500"
                      : "text-muted-foreground hover:text-foreground border-transparent",
                  )}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                  <span>{compact ? "Graph" : "Execution Graph"}</span>
                  {teamworkTasks.length > 0 && (
                    <span className="px-1.5 py-0 rounded-full bg-violet-500/15 text-violet-400 text-[10px]">
                      {teamworkTasks.length}
                    </span>
                  )}
                  {teamworkTasks.some((t) => t.status === "in_progress") && (
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-full bg-violet-400 animate-pulse"
                    />
                  )}
                </button>
              </div>
              {activeTeamworkRun && (
                <TeamworkRunDurationBadge
                  run={activeTeamworkRun}
                  compact={compact || isNarrowPane}
                />
              )}
            </div>
          )}

          {teamworkCanvasTab === "dag" &&
            ((!isCaptainSession && teamworkEnabled) || activeTeamworkRun) ? (
            activeTeamworkRun && teamworkTasks.length > 0 ? (
              <TeamworkDagGraph
                run={activeTeamworkRun}
                tasks={teamworkTasks}
                notes={teamworkNotes}
                stats={teamworkStats}
                agents={agentConnections}
                workflows={availableWorkflows}
                workerNodes={workerNodes}
                onApprove={(runId) => {
                  void approveTeamworkRun(runId).catch((e) =>
                    setError(String(e)),
                  );
                }}
                onResume={handleResumeTeamworkRun}
                onInspectWorker={(taskId) => {
                  setSelectedWorkerTaskId(taskId);
                  setTeamworkDrawerTab("workers");
                  setShowTeamworkDrawer(true);
                }}
                onOpenWorkerSession={onOpenSession}
                onOpenWorkspaceFile={openWorkspaceFile}
                onRetryTask={(taskId, role, agentId, configOptions, roleOverrides) => {
                  void retryTeamworkTask(
                    taskId,
                    role,
                    agentId,
                    configOptions,
                    roleOverrides,
                  ).catch((e) => setError(String(e)));
                }}
                onUpdateRunConfig={(runId, patch) => {
                  void updateTeamworkRunConfig(runId, patch).catch((e) =>
                    setError(String(e)),
                  );
                }}
                onUpdateTask={(taskId, patch) => {
                  void updateTeamworkTask(taskId, patch).catch((e) =>
                    setError(String(e)),
                  );
                }}
                onSkipTask={(taskId) => {
                  void skipTeamworkTask(taskId).catch((e) =>
                    setError(String(e)),
                  );
                }}
                mergingTaskIds={mergingTaskIds}
                mergeErrorsByTaskId={mergeErrorsByTaskId}
                onMergeWorktree={handleMergeWorktree}
                onSaveAsWorkflow={handleSaveAsWorkflowFromRun}
                onGateResolved={handleWorkflowGateResolved}
              />
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3 text-muted-foreground">
                <LayoutGrid className="h-8 w-8 opacity-40" />
                <div className="text-sm font-medium text-foreground">
                  {isReadOnlyChildSession
                    ? "Waiting for execution stages"
                    : "No execution graph yet"}
                </div>
                <p className="text-xs max-w-md">
                  {isReadOnlyChildSession ? (
                    <>
                      Waiting for the parent workflow to create execution
                      stages.
                    </>
                  ) : teamworkConfig.autoRoles && !teamworkConfig.presetId ? (
                    <>
                      Describe your goal in the composer below — Helix will
                      automatically design tailored roles and a parallel DAG
                      execution graph for you to approve.
                    </>
                  ) : (
                    <>
                      Describe your goal in the composer below to let your{" "}
                      {teamworkConfig.roles.filter((r) => r.enabled !== false)
                        .length}
                      -agent team generate a parallel DAG execution graph.
                    </>
                  )}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setTeamworkCanvasTab("chat")}
                >
                  <MessageSquare className="h-3.5 w-3.5 mr-1.5" />
                  Back to Chat
                </Button>
              </div>
            )
          ) : (
          <OverlayScrollArea
            viewportRef={messagesContainerRef}
            onMouseUp={updateSelectionAction}
            onKeyUp={updateSelectionAction}
            onScroll={handleMessagesScroll}
            onWheel={handleTranscriptWheel}
            onPointerDown={handleTranscriptPointerDown}
            onTouchStart={handleTranscriptTouchStart}
            onTouchMove={handleTranscriptTouchMove}
            onScrollbarInteractStart={handleScrollbarInteractStart}
            onScrollbarInteractEnd={handleScrollbarInteractEnd}
            className={isCenteredEmptyChat ? "flex-none mt-auto" : "flex-1 min-h-0"}
            viewportClassName={cn(
              "overscroll-contain [overflow-anchor:none]",
              compact || activeSettings.compactMessages
                ? "px-3"
                : "px-3 sm:px-6",
            )}
          >
            <div
              data-testid="reading-column"
              className={cn(
                "mx-auto flex w-full min-w-0 max-w-[840px] flex-col",
                compact || activeSettings.compactMessages
                  ? "gap-3 py-3"
                  : "gap-5 py-5",
              )}
            >
        {displayMessages.length === 0 &&
          sessionOptimisticMessages.length === 0 &&
          (!isMessagesForCurrentContext ||
            !(
              isLoading ||
              Boolean(streamingThought) ||
              toolCalls.length > 0 ||
              planEntries.length > 0
            )) &&
          (isMessagesLoading ? (
            <div
              data-testid="messages-loading-state"
              role="status"
              aria-live="polite"
              className={cn(
                "flex flex-col items-center justify-center gap-5 px-6 text-center mx-auto w-full max-w-lg",
                compact ? "py-10 min-h-[180px]" : "py-14 min-h-[280px]",
              )}
            >
              <div
                aria-hidden="true"
                className="w-full space-y-3 opacity-80"
              >
                <div className="flex justify-end">
                  <div className="h-9 w-2/5 max-w-[190px] rounded-2xl border border-border/50 bg-muted/55 animate-pulse" />
                </div>
                <div className="flex items-start gap-2.5">
                  <div className="h-6 w-6 shrink-0 rounded-lg border border-border/50 bg-muted/60 animate-pulse" />
                  <div className="flex-1 space-y-2 pt-0.5">
                    <div className="h-3.5 w-3/4 rounded-md bg-muted/60 animate-pulse" />
                    <div className="h-3.5 w-1/2 rounded-md bg-muted/45 animate-pulse" />
                  </div>
                </div>
              </div>
              <div className="inline-flex items-center gap-2 rounded-full border border-border/60 bg-card/70 px-3.5 py-1.5 text-xs text-muted-foreground shadow-xs">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-primary/80 shrink-0" />
                <span>{t("chat:loadingState.loadingConversation")}</span>
              </div>
            </div>
          ) : isMessagesError ? (
            <div
              data-testid="messages-load-error-state"
              role="alert"
              className={cn(
                "flex flex-col items-center justify-center gap-3 px-6 text-center mx-auto max-w-md",
                compact ? "py-10 min-h-[180px]" : "py-14 min-h-[260px]",
              )}
            >
              <div className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-destructive/25 bg-destructive/10 text-destructive">
                <AlertTriangle className="h-4 w-4" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">
                  {t("chat:loadingState.loadFailed")}
                </p>
                <p className="text-xs text-muted-foreground break-words [overflow-wrap:anywhere]">
                  {messagesLoadState.error ||
                    t("chat:loadingState.loadFailedHint")}
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void retryLoadMessages()}
                className="gap-1.5"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t("chat:loadingState.retry")}
              </Button>
            </div>
          ) : isReadOnlyChildSession ? (
            <div
              data-testid="readonly-child-empty-state"
              className="flex flex-col items-center gap-1.5 px-6 mt-10 text-center text-muted-foreground"
            >
              <p className="text-xs">No output recorded yet.</p>
            </div>
          ) : !isCaptainSession && teamworkEnabled ? (
            <div
              className={cn(
                "flex flex-col items-center justify-center text-center px-6 space-y-4",
                isCenteredEmptyChat ? "py-2" : "h-full min-h-[260px] py-10",
              )}
            >
              <div className="flex flex-wrap items-center justify-center gap-2">
                <div className="rounded-xl border border-violet-500/30 bg-violet-500/10 px-3.5 py-2.5 text-xs font-medium text-violet-300">
                  Team Plan
                </div>
                <ArrowRight className="h-4 w-4 text-muted-foreground" />
                <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-3.5 py-2.5 text-xs font-medium text-sky-300">
                  Shared Task Board
                </div>
                <ArrowRight className="h-4 w-4 text-muted-foreground" />
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs font-medium text-emerald-300">
                  Verify &amp; Synthesize
                </div>
              </div>
              <div className="space-y-1.5 max-w-md">
                <h3 className="text-sm font-semibold text-foreground">
                  {teamworkConfig.autoRoles && !teamworkConfig.presetId ? (
                    <>
                      Describe your goal — Helix will automatically design the
                      right team roles and plan for you to approve.
                    </>
                  ) : (
                    <>
                      Define your goal and let the{" "}
                      {teamworkConfig.roles.filter((r) => r.enabled !== false).length}
                      -agent team orchestrate the solution.
                    </>
                  )}
                </h3>
                <button
                  type="button"
                  onClick={() => openCurrentTeamModal()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-violet-500/40 text-violet-600 dark:text-violet-300 hover:bg-violet-500/10 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50"
                >
                  <Users className="h-3 w-3" />
                  Configure Team &amp; Roles
                </button>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {(() => {
                  const activeRoles = teamworkConfig.roles
                    .map((r, idx) => ({ r, idx }))
                    .filter(({ r }) => r.enabled !== false);
                  return activeRoles.map(({ r, idx }, pos) => {
                    const meta = getRoleVisualMeta(r.role);
                    return (
                      <span
                        key={`${r.role}-${idx}`}
                        className="inline-flex items-center gap-1.5"
                      >
                        <button
                          type="button"
                          onClick={() => openCurrentTeamModal(idx)}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-border bg-card/70 text-foreground hover:bg-muted/60 text-[11px] font-medium transition-colors"
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              "h-1.5 w-1.5 rounded-full",
                              meta.dotColorClass,
                            )}
                          />
                          {r.label}
                        </button>
                        {pos < activeRoles.length - 1 && (
                          <ArrowRight className="h-3 w-3 text-muted-foreground/60" />
                        )}
                      </span>
                    );
                  });
                })()}
              </div>
            </div>
          ) : isCaptainSession ? (
            <div
              data-testid="captain-empty-state"
              className={cn(
                "flex flex-col items-center gap-3.5 px-6 text-center max-w-xl mx-auto",
                isCenteredEmptyChat ? "mt-0 pb-1" : "mt-8",
              )}
            >
              <div className="flex flex-col items-center gap-2">
                <div className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-primary/15 text-primary border border-primary/20">
                  <Compass className="h-4 w-4" />
                </div>
                <p className="text-sm font-medium text-foreground/90 max-w-md leading-relaxed">
                  {session.project_id ? (
                    <>
                      {t("captain:emptyState.projectCoordinatorBefore")}{" "}
                      <code className="px-1.5 py-0.5 rounded bg-muted text-foreground font-mono text-[13px]">
                        {projectName ||
                          t("captain:emptyState.projectCoordinatorDefaultProject")}
                      </code>
                      {t("captain:emptyState.projectCoordinatorAfter")}
                    </>
                  ) : (
                    t("captain:emptyState.workspaceCoordinator")
                  )}
                </p>
              </div>
              {!compact && !hasComposerDraft && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 w-full max-w-md">
                  {[
                    t("captain:emptyState.prompts.parallelBugfixes"),
                    t("captain:emptyState.prompts.needsAttention"),
                    t("captain:emptyState.prompts.planFeature"),
                    t("captain:emptyState.prompts.reviewPrs"),
                  ].map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => {
                        setInput(prompt);
                        composerInputRef.current?.focus();
                      }}
                      className="px-3 py-1.5 rounded-full border border-border/70 bg-card/50 hover:bg-accent/60 hover:border-primary/35 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              )}
              {!compact && (
                <p className="text-[11px] text-muted-foreground/75 italic">
                  {t("captain:emptyState.footerHint")}
                </p>
              )}
            </div>
          ) : (
            <div
              className={cn(
                "flex flex-col items-center gap-3 px-6 text-center",
                isCenteredEmptyChat ? "mt-0 pb-1" : "mt-8",
              )}
            >
              <p className="text-sm font-medium text-foreground/80">
                What would you like to work on?
              </p>
              {!compact && !hasComposerDraft && (
                <div className="flex flex-wrap items-center justify-center gap-1.5">
                  {[
                    "Explain this codebase",
                    "Review recent changes",
                    "Debug an issue",
                  ].map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => {
                        setInput(prompt);
                        composerInputRef.current?.focus();
                      }}
                      className="px-2.5 py-1 rounded-full border border-border/70 bg-card/50 hover:bg-accent/60 text-xs text-muted-foreground hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              )}
              {!hasComposerDraft && (
                <button
                  type="button"
                  onClick={() => {
                    setTeamworkEnabled(true);
                    openCurrentTeamModal();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-violet-500/30 bg-violet-500/5 hover:bg-violet-500/10 text-xs text-muted-foreground hover:text-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50"
                >
                  <Users className="h-3.5 w-3.5 text-violet-400" />
                  <span>Coordinate a multi-agent team</span>
                </button>
              )}
              {!compact && (
                <p className="text-[11px] text-muted-foreground/70">
                  Type / for commands · @ to mention files · ! for{" "}
                  {onOpenSettingsTab ? (
                    <button
                      type="button"
                      onClick={() => onOpenSettingsTab("macros")}
                      className="underline decoration-dotted underline-offset-2 text-muted-foreground hover:text-primary transition-colors cursor-pointer"
                    >
                      macros
                    </button>
                  ) : (
                    "macros"
                  )}{" "}
                  · $ for{" "}
                  {onOpenSettingsTab ? (
                    <button
                      type="button"
                      onClick={() => onOpenSettingsTab("skills")}
                      className="underline decoration-dotted underline-offset-2 text-muted-foreground hover:text-primary transition-colors cursor-pointer"
                    >
                      skills
                    </button>
                  ) : (
                    "skills"
                  )}
                </p>
              )}
            </div>
          )
        )}
        {(() => {
          const {
            timelineMessages,
            teamworkCardInsertIndex,
            hiddenMessageCount,
            answeredQuestionsByUserIdx,
            answeredUserIndices,
            visibleEntries,
          } = timelinePrecomputed;
          const teamworkMissionCardNode = activeTeamworkRun ? (
            <TeamworkMissionCard
              run={activeTeamworkRun}
              tasks={teamworkTasks}
              notes={teamworkNotes}
              stats={teamworkStats}
              artifacts={teamworkArtifacts}
              workflows={availableWorkflows}
              onOpenArtifact={openWorkspaceFile}
              isBoardOpen={showTeamworkDrawer}
              plannerLivePreview={
                activeTeamworkRun.status === "planning"
                  ? {
                      streamingText:
                        messages[messages.length - 1]?.role === "assistant"
                          ? messages[messages.length - 1].content
                          : "",
                      streamingThought,
                      activeToolTitle:
                        [...toolCalls]
                          .reverse()
                          .find(
                            (tc) =>
                              tc.status === "in_progress" ||
                              tc.status === "pending",
                          )?.title ?? null,
                    }
                  : null
              }
              onOpenBoard={() => {
                setTeamworkDrawerTab("board");
                setShowTeamworkDrawer((v) => !v);
              }}
              onOpenDag={openTeamworkDagView}
              onInspectWorker={(taskId) => {
                setSelectedWorkerTaskId(taskId);
                setTeamworkDrawerTab("workers");
                setShowTeamworkDrawer(true);
              }}
              onApprove={(runId) => {
                void approveTeamworkRun(runId).catch((e) => setError(String(e)));
              }}
              onResume={handleResumeTeamworkRun}
              onRefinePlan={async (runId, feedback) => {
                try {
                  await refineTeamworkPlan(runId, feedback);
                } catch (e) {
                  setError(String(e));
                }
              }}
              onCancel={(runId) => {
                void cancelTeamworkRun(runId).catch((e) => setError(String(e)));
              }}
              mergingTaskIds={mergingTaskIds}
              mergeErrorsByTaskId={mergeErrorsByTaskId}
              onMergeWorktree={handleMergeWorktree}
              onSaveAsWorkflow={handleSaveAsWorkflowFromRun}
              onGateResolved={handleWorkflowGateResolved}
            />
          ) : null;
          const handleLoadEarlierMessages = () => {
            const el = messagesContainerRef.current;
            const prevScrollHeight = el?.scrollHeight ?? 0;
            const prevScrollTop = el?.scrollTop ?? 0;
            const nextCount = visibleMessageCount + INITIAL_VISIBLE_MESSAGES;
            setVisibleMessageCount(nextCount);
            if (el) {
              window.requestAnimationFrame(() => {
                const delta = el.scrollHeight - prevScrollHeight;
                if (delta > 0) {
                  el.scrollTop = prevScrollTop + delta;
                  lastKnownScrollTopRef.current = el.scrollTop;
                }
                setSessionScrollState(sessionIdRef.current, {
                  scrollTop: el.scrollTop,
                  isNearBottom: isNearBottomRef.current,
                  visibleMessageCount: nextCount,
                });
              });
            }
          };
          const hasAssistantMessages = messages.some(
            (m) => m.role === "assistant",
          );
          // One stable live Thought process card for the whole turn: it stays
          // mounted above the live ToolCallGroup across phase/tool transitions
          // instead of swapping between separate "Thinking…" / footer cards.
          // When the turn is over and an assistant message exists, the card is
          // rendered inside that last assistant message instead (see above).
          const showLiveThoughtCard =
            activeSettings.showThinking &&
            Boolean(streamingThought) &&
            (isCaptainSession
              ? toolCalls.length > 0 && !(!isLoading && hasAssistantMessages)
              : isLoading || !hasAssistantMessages);

          return (
            <>
              {hiddenMessageCount > 0 && (
                <div className="flex justify-center pb-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleLoadEarlierMessages}
                    className="h-7 rounded-full px-3 text-xs text-muted-foreground hover:text-foreground"
                  >
                    Show earlier messages ({hiddenMessageCount} hidden)
                  </Button>
                </div>
              )}
              {visibleEntries.map((entry) => {
                if (entry.kind === "inlineQuestion") {
                  const inlineAnswered = answeredInlineQuestions[entry.msg.id];
                  const laterAnswerMessage = inlineAnswered
                    ? null
                    : findLaterAnswerMessageForQuestions(
                        messages,
                        entry.idx,
                        entry.questions,
                        answeredUserIndices,
                      );
                  const laterAnswer =
                    inlineAnswered ?? laterAnswerMessage?.content.trim() ?? null;
                  const cardNode = (
                    <div
                      key={`inline-question-${entry.msg.id}`}
                      data-message-id={entry.msg.id}
                      data-highlighted={
                        highlightedMessageId === entry.msg.id ? "true" : undefined
                      }
                      className={cn(
                        "flex min-w-0 justify-start transition-all duration-300",
                        highlightedMessageId === entry.msg.id &&
                          "ring-2 ring-primary/80 ring-offset-2 ring-offset-background rounded-xl bg-primary/10 dark:bg-primary/15 p-1 -m-1",
                      )}
                    >
                      {laterAnswer ? (
                        <AnsweredQuestionCard
                          questions={entry.questions}
                          answerContent={laterAnswer}
                          renderMarkdown={isMarkdownUserMessage(
                            laterAnswerMessage?.metadata_json,
                          )}
                          sessionId={session.id}
                          onOpenFile={openWorkspaceFile}
                          knownFiles={teamworkArtifacts}
                        />
                      ) : (
                        <InlineQuestionCard
                          questions={entry.questions}
                          disabled={isLoading}
                          onSubmit={(answer) => {
                            setAnsweredInlineQuestions((prev) => ({
                              ...prev,
                              [entry.msg.id]: answer,
                            }));
                            if (isCaptainSession) {
                              const firstQ = entry.questions[0];
                              const qTitle =
                                firstQ?.header?.trim() ||
                                firstQ?.question?.trim() ||
                                t("captain:messageCard.kinds.question");
                              void send({
                                text: answer,
                                attachments: [],
                                quotedSnippets: [],
                                browserComments: [],
                                diffComments: [],
                                replyToCard: {
                                  messageId: entry.msg.id,
                                  title: qTitle.slice(0, 80),
                                  kind: "question",
                                },
                              });
                            } else {
                              void send(answer);
                            }
                          }}
                          sessionId={session.id}
                          onOpenFile={openWorkspaceFile}
                          knownFiles={teamworkArtifacts}
                        />
                      )}
                    </div>
                  );
                  if (
                    entry.idx === teamworkCardInsertIndex &&
                    teamworkMissionCardNode
                  ) {
                    return (
                      <Fragment key={`inline-question-${entry.msg.id}`}>
                        {teamworkMissionCardNode}
                        {cardNode}
                      </Fragment>
                    );
                  }
                  return cardNode;
                }
                if (entry.kind === "toolGroup") {
                  const groupNode = (
                    <ToolCallGroup
                      key={entry.groupKey}
                      groupKey={entry.groupKey}
                      items={entry.items}
                      isGroupExpanded={!!expandedToolCallGroups[entry.groupKey]}
                      onToggleGroup={toggleToolCallGroup}
                      expandedItems={expandedToolCalls}
                      onToggleItem={toggleToolCallItem}
                      workingDir={projectWorkingDir}
                    />
                  );
                  if (
                    entry.firstIdx === teamworkCardInsertIndex &&
                    teamworkMissionCardNode
                  ) {
                    return (
                      <Fragment key={entry.groupKey}>
                        {teamworkMissionCardNode}
                        {groupNode}
                      </Fragment>
                    );
                  }
                  return groupNode;
                }
                const { msg, idx } = entry;
                const renderedMsg = (() => {
          if (
            isReadOnlyChildSession &&
            msg.role === "user" &&
            msg.content.trim() === "/login"
          ) {
            return null;
          }
          if (msg.role === "subagent") {
            return null;
          }
          if (msg.role === "compaction") {
            const parsedCompaction = parsePersistedCompaction(msg.content);
            if (!parsedCompaction) return null;
            return (
              <CompactionDivider key={msg.id} item={parsedCompaction} />
            );
          }
          if (msg.role === "handoff") {
            const parsedHandoff = parsePersistedHandoff(msg.content);
            if (!parsedHandoff) return null;
            return <HandoffDivider key={msg.id} item={parsedHandoff} />;
          }
          if (msg.role === "context_reset") {
            return (
              <div
                key={msg.id}
                className="my-4 flex items-center gap-3 text-xs text-muted-foreground select-none"
                data-testid="context-reset-divider"
              >
                <div className="h-px flex-1 bg-border/70" />
                <span className="px-2.5 py-0.5 rounded-full border border-border/60 bg-muted/40">
                  {msg.content || "Context cleared — fresh AI session"}
                </span>
                <div className="h-px flex-1 bg-border/70" />
              </div>
            );
          }
          if (msg.role === "tool") {
            return null;
          }
          if (msg.role === "plan") {
            let parsedPlan: PlanEntry[] = [];
            try {
              const raw = JSON.parse(msg.content);
              if (Array.isArray(raw)) {
                parsedPlan = raw;
              }
            } catch {
              parsedPlan = [];
            }
            if (parsedPlan.length === 0) return null;
            return (
              <PlanChecklistCard
                key={msg.id}
                entries={parsedPlan}
                isLive={false}
              />
            );
          }
          if (msg.role === "changes") {
            if (!activeSettings.showFileDiffs) return null;
            const parsedChanges = parseChangesPayload(msg.content);
            if (parsedChanges.length === 0) return null;
            const totalAdded = parsedChanges.reduce((s, c) => s + (c.added ?? 0), 0);
            const totalRemoved = parsedChanges.reduce((s, c) => s + (c.removed ?? 0), 0);
            const hasPrunedDiff = parsedChanges.some(
              (c) => getDiffOmissionReason(c) === "pruned",
            );
            const allDiffsOmitted =
              hasPrunedDiff && parsedChanges.every((c) => !c.diff || !c.diff.trim());
            const isExpanded =
              expandedChangeCards[msg.id] ?? activeSettings.expandFileDiffsByDefault;
            const openReview = (focusPath?: string) => {
              setReviewChanges(parsedChanges);
              turnScopedChangesRef.current = parsedChanges;
              setReviewDiffScope("auto");
              setFocusedDiffPath(focusPath ?? parsedChanges[0]?.path ?? null);
              setFocusedDiffRequestId((n) => n + 1);
              openSidePanelTab("changes");
              if (showSidePanel && sidePanelTab === "changes") {
                void refreshSessionDiffRef.current(session.id, "auto", {
                  preserveTurnChanges: true,
                });
              }
            };
            const fileIconColor = (fileName: string) => {
              const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
              if (ext === "rs") return "text-orange-400";
              if (ext === "tsx" || ext === "ts") return "text-sky-400";
              if (ext === "js" || ext === "jsx" || ext === "json") return "text-amber-400";
              if (ext === "css" || ext === "scss") return "text-purple-400";
              if (ext === "html") return "text-rose-400";
              if (ext === "md") return "text-emerald-400";
              return "text-muted-foreground";
            };
            return (
              <div
                key={msg.id}
                className="rounded-xl border border-border/70 bg-card/80 text-xs overflow-hidden"
              >
                <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedChangeCards((prev) => ({
                        ...prev,
                        [msg.id]: !isExpanded,
                      }))
                    }
                    className="flex items-center gap-2 font-medium text-foreground/90 hover:text-foreground text-left cursor-pointer min-w-0"
                  >
                    <span className="truncate">
                      {parsedChanges.length}{" "}
                      {parsedChanges.length === 1 ? "file" : "files"} changed
                    </span>
                    <span className="flex items-center gap-1 font-mono text-[11px] shrink-0">
                      <span className="text-emerald-500">+{totalAdded}</span>
                      <span className="text-rose-500">-{totalRemoved}</span>
                    </span>
                    {allDiffsOmitted && (
                      <span
                        title="Raw diff text was pruned to save storage space"
                        className="rounded border border-border/70 bg-muted/70 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground shrink-0"
                      >
                        Diffs pruned
                      </span>
                    )}
                    {isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    )}
                  </button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-7 px-2.5 rounded-md border-border/80 bg-background/60 hover:bg-accent shrink-0"
                    onClick={() => openReview()}
                  >
                    <FileDiff className="h-3.5 w-3.5" />
                    Review
                  </Button>
                </div>
                {isExpanded && (
                  <div className="border-t border-border/50 py-1.5">
                    {parsedChanges.map((entry) => {
                      const normalized = entry.path.replace(/\\/g, "/");
                      const slash = normalized.lastIndexOf("/");
                      const fileName = slash === -1 ? normalized : normalized.slice(slash + 1);
                      const dirName = slash === -1 ? "" : normalized.slice(0, slash);
                      const omissionReason = getDiffOmissionReason(entry);
                      return (
                        <button
                          key={entry.path}
                          type="button"
                          onClick={() => openReview(entry.path)}
                          className="w-full flex items-center justify-between gap-2 px-3.5 py-1.5 text-left hover:bg-accent/50 transition-colors cursor-pointer"
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <FileCode2
                              className={cn("h-3.5 w-3.5 shrink-0", fileIconColor(fileName))}
                            />
                            <span className="font-mono font-medium text-foreground truncate">
                              {fileName}
                            </span>
                            {dirName && (
                              <span className="font-mono text-[11px] text-muted-foreground truncate">
                                {dirName}
                              </span>
                            )}
                          </span>
                          <span className="flex items-center gap-1.5 font-mono text-[11px] shrink-0">
                            {omissionReason && (
                              <span
                                className={cn(
                                  "font-sans text-[10px] font-medium px-1.5 py-0.5 rounded border",
                                  omissionReason === "truncated"
                                    ? "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                                    : "border-border/70 bg-muted/70 text-muted-foreground",
                                )}
                              >
                                {omissionReason === "lockfile"
                                  ? "Lockfile"
                                  : omissionReason === "truncated"
                                    ? "Truncated"
                                    : "Pruned"}
                              </span>
                            )}
                            <span className="text-emerald-500">+{entry.added}</span>
                            <span className="text-rose-500">-{entry.removed}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          }
          if (msg.role === "error") {
            return (
              <div
                key={msg.id}
                className="min-w-0 p-3 rounded-lg bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-200 border border-red-300 dark:border-red-800 text-xs whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
              >
                {msg.content}
              </div>
            );
          }
          const turnCheckpointForMsg =
            !isReadOnlyChildSession && msg.role === "user"
              ? checkpointsByMessageId.get(msg.id)
              : undefined;
          const optimisticMeta =
            msg.role === "user"
              ? mergedTimelineData.optimisticByMessageId.get(msg.id)
              : undefined;
          const msgNotificationId =
            parseCaptainMessageMetadata(msg.metadata_json)?.notificationId ??
            undefined;
          return (
            <div
              key={msg.id}
              data-message-id={msg.id}
              data-optimistic-status={optimisticMeta?.status}
              data-notification-id={msgNotificationId}
              data-highlighted={
                highlightedMessageId === msg.id ? "true" : undefined
              }
              className={cn(
                "flex min-w-0 transition-all duration-300",
                msg.role === "user"
                  ? turnCheckpointForMsg || optimisticMeta
                    ? "flex-col items-end justify-end gap-1"
                    : "justify-end"
                  : "justify-start",
                highlightedMessageId === msg.id &&
                  "ring-2 ring-primary/80 ring-offset-2 ring-offset-background rounded-xl bg-primary/10 dark:bg-primary/15 p-1 -m-1",
              )}
            >
              {msg.role === "user" ? (
                (() => {
                  const msgAttachments = parseMessageAttachments(msg.attachments);
                  const { comments: msgComments, cleanContent: afterBrowserComments } =
                    parseBrowserCommentsFromMessage(msg.content);
                  const { comments: msgDiffComments, cleanContent: afterComments } =
                    parseDiffCommentsFromMessage(afterBrowserComments);
                  const parsedBadges = parseChatBadgesFromMessage(afterComments);
                  const legacySkill = parsedBadges.badges
                    ? { skill: null, cleanContent: parsedBadges.cleanContent }
                    : parseLegacySkillSlashMessage(afterComments, agentSkills);
                  const msgBadges: ChatMessageBadges | null =
                    parsedBadges.badges ??
                    (legacySkill.skill ? { skill: legacySkill.skill } : null);
                  const cleanContent = parsedBadges.badges
                    ? parsedBadges.cleanContent
                    : legacySkill.cleanContent;
                  const renderUserMarkdown = isMarkdownUserMessage(
                    msg.metadata_json,
                  );
                  const hasBadges = Boolean(
                    msgBadges?.command ||
                      msgBadges?.skill ||
                      (msgBadges?.macros?.length ?? 0) > 0 ||
                      (msgBadges?.quotes?.length ?? 0) > 0 ||
                      (msgBadges?.workstreams?.length ?? 0) > 0 ||
                      msgBadges?.replyToCard ||
                      msgBadges?.dispatchTarget,
                  );
                  const isCommentOnly =
                    (msgComments.length > 0 || msgDiffComments.length > 0) &&
                    !cleanContent &&
                    !hasBadges &&
                    msgAttachments.length === 0;
                  const isOptimisticSending = optimisticMeta?.status === "sending";
                  const isOptimisticFailed = optimisticMeta?.status === "failed";
                  const canRestoreToComposer =
                    input.trim().length === 0 &&
                    attachments.length === 0 &&
                    quotedSnippets.length === 0 &&
                    attachedMacros.length === 0 &&
                    attachedSkill === null &&
                    attachedSlashCommand === null &&
                    attachedWorkstreams.length === 0 &&
                    browserComments.length === 0 &&
                    diffComments.length === 0;
                  const optimisticStatusFooter = optimisticMeta ? (
                    isOptimisticSending ? (
                      <div
                        role="status"
                        aria-live="polite"
                        data-testid="optimistic-message-status-sending"
                        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground px-1 select-none"
                      >
                        <Loader2
                          className="h-3 w-3 animate-spin shrink-0"
                          aria-hidden="true"
                        />
                        <span>{t("optimistic.sending")}</span>
                      </div>
                    ) : (
                      <div
                        role="alert"
                        data-testid="optimistic-message-status-failed"
                        className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1.5 max-w-full sm:max-w-[75%] px-1 text-xs"
                      >
                        <span className="inline-flex items-center gap-1 text-destructive font-medium min-w-0">
                          <AlertCircle
                            className="h-3.5 w-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="shrink-0">
                            {t("optimistic.failedToSend")}
                          </span>
                          {optimisticMeta.errorMessage && (
                            <span
                              className="text-muted-foreground font-normal truncate max-w-[180px] sm:max-w-[260px]"
                              title={optimisticMeta.errorMessage}
                            >
                              — {optimisticMeta.errorMessage}
                            </span>
                          )}
                        </span>
                        <div className="inline-flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            data-testid="optimistic-retry-btn"
                            onClick={() =>
                              void handleRetryOptimisticMessage(
                                optimisticMeta.clientId,
                              )
                            }
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-destructive/40 bg-destructive/10 hover:bg-destructive/20 text-destructive font-medium transition-colors cursor-pointer"
                          >
                            <RotateCcw
                              className="h-3 w-3 shrink-0"
                              aria-hidden="true"
                            />
                            <span>{t("optimistic.retry")}</span>
                          </button>
                          {canRestoreToComposer ? (
                            <button
                              type="button"
                              data-testid="optimistic-restore-btn"
                              onClick={() =>
                                handleRestoreOptimisticMessage(
                                  optimisticMeta.clientId,
                                )
                              }
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-border/80 bg-background/80 hover:bg-accent text-muted-foreground hover:text-foreground font-medium transition-colors cursor-pointer"
                            >
                              <Pencil
                                className="h-3 w-3 shrink-0"
                                aria-hidden="true"
                              />
                              <span>{t("optimistic.edit")}</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              data-testid="optimistic-copy-btn"
                              onClick={() =>
                                void handleCopyOptimisticMessage(
                                  optimisticMeta.clientId,
                                )
                              }
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-border/80 bg-background/80 hover:bg-accent text-muted-foreground hover:text-foreground font-medium transition-colors cursor-pointer"
                            >
                              {copiedOptimisticId === optimisticMeta.clientId ? (
                                <>
                                  <Check
                                    className="h-3 w-3 shrink-0 text-emerald-500"
                                    aria-hidden="true"
                                  />
                                  <span>{t("messageActions.copied")}</span>
                                </>
                              ) : (
                                <>
                                  <Copy
                                    className="h-3 w-3 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span>{t("optimistic.copy")}</span>
                                </>
                              )}
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid="optimistic-dismiss-btn"
                            aria-label={t("optimistic.dismissAria")}
                            title={t("optimistic.dismiss")}
                            onClick={() =>
                              handleDismissOptimisticMessage(
                                optimisticMeta.clientId,
                              )
                            }
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors cursor-pointer"
                          >
                            <X
                              className="h-3 w-3 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="sr-only sm:not-sr-only">
                              {t("optimistic.dismiss")}
                            </span>
                          </button>
                        </div>
                      </div>
                    )
                  ) : null;
                  const answeredQuestions =
                    answeredQuestionsByUserIdx.get(idx) ?? [];
                  if (answeredQuestions.length > 0) {
                    return (
                      <div className="w-full flex flex-col items-end gap-1">
                        <AnsweredQuestionCard
                          questions={answeredQuestions}
                          answerContent={cleanContent}
                          renderMarkdown={renderUserMarkdown}
                          sessionId={session.id}
                          onOpenFile={openWorkspaceFile}
                          knownFiles={teamworkArtifacts}
                        />
                        {optimisticStatusFooter}
                        {turnCheckpointForMsg && (
                          <button
                            type="button"
                            data-testid="timeline-restore-checkpoint-btn"
                            title={`Restore worktree to before this turn (${turnCheckpointForMsg.commitSha.slice(0, 8)})`}
                            onClick={() => setRestoringCheckpoint(turnCheckpointForMsg)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-border/70 bg-background/70 hover:bg-accent text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                          >
                            <RotateCcw className="h-2.5 w-2.5 shrink-0" />
                            <span>Restore Checkpoint</span>
                          </button>
                        )}
                      </div>
                    );
                  }
                  return (
                    <>
                    <div
                      className={cn(
                        isCommentOnly
                          ? cn(
                              "max-w-full min-w-0 px-2 py-1 rounded-full border-border/70",
                              !isOptimisticFailed &&
                                "bg-secondary helix-glass-bubble",
                            )
                          : cn(
                              "max-w-full sm:max-w-[75%] min-w-0 overflow-hidden px-3 sm:px-4 py-2 rounded-2xl break-words [overflow-wrap:anywhere] rounded-br-none space-y-2 border-border/70",
                              !isOptimisticFailed &&
                                "bg-secondary helix-glass-bubble text-secondary-foreground",
                            ),
                        !isCommentOnly &&
                          !renderUserMarkdown &&
                          "whitespace-pre-wrap",
                        isOptimisticSending && "opacity-85",
                        isOptimisticFailed &&
                          "border border-destructive/50 bg-destructive/10 dark:bg-destructive/15 text-foreground",
                      )}
                    >
                      {(msgComments.length > 0 || msgDiffComments.length > 0) && (
                        <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
                          {msgComments.length > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setViewingComments({
                                  comments: msgComments,
                                  editable: false,
                                })
                              }
                              className={
                                isCommentOnly
                                  ? "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-transparent hover:bg-black/5 dark:hover:bg-white/10 text-sky-600 dark:text-sky-400/90 dark:hover:text-sky-300 text-xs font-medium transition-colors"
                                  : "inline-flex items-center gap-1.5 px-2 py-0.5 -ml-1 rounded-md bg-transparent hover:bg-black/5 dark:hover:bg-white/10 text-sky-600 hover:text-sky-700 dark:text-sky-400/90 dark:hover:text-sky-300 text-xs font-medium transition-colors"
                              }
                            >
                              <MessageSquare className="h-3 w-3 shrink-0" />
                              <span>
                                {msgComments.length === 1
                                  ? "1 Comment"
                                  : `${msgComments.length} Comments`}
                              </span>
                            </button>
                          )}
                          {msgDiffComments.length > 0 && (
                            <button
                              type="button"
                              data-testid="sent-diff-comments-pill"
                              onClick={() =>
                                setViewingDiffComments({
                                  comments: msgDiffComments,
                                  editable: false,
                                })
                              }
                              className={
                                isCommentOnly
                                  ? "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-transparent hover:bg-black/5 dark:hover:bg-white/10 text-sky-600 dark:text-sky-400/90 dark:hover:text-sky-300 text-xs font-medium transition-colors"
                                  : "inline-flex items-center gap-1.5 px-2 py-0.5 -ml-1 rounded-md bg-transparent hover:bg-black/5 dark:hover:bg-white/10 text-sky-600 hover:text-sky-700 dark:text-sky-400/90 dark:hover:text-sky-300 text-xs font-medium transition-colors"
                              }
                            >
                              <FileDiff className="h-3 w-3 shrink-0" />
                              <span>
                                {msgDiffComments.length === 1
                                  ? "1 Diff Note"
                                  : `${msgDiffComments.length} Diff Notes`}
                              </span>
                            </button>
                          )}
                        </div>
                      )}
                      {msgAttachments.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 min-w-0 max-w-full">
                          {msgAttachments.map((att, idx) => {
                            const label =
                              att.name ??
                              (isImageAttachment(att) ? "Attached image" : "Attached file");
                            const sizeText = formatFileSize(att.size);
                            if (isImageAttachment(att)) {
                              return (
                                <button
                                  key={`${att.id ?? label}-${idx}`}
                                  type="button"
                                  onClick={() => {
                                    void resolveAttachmentSrc(att, "full").then((fullSrc) => {
                                      if (fullSrc) {
                                        setPreviewImage({ src: fullSrc, alt: label });
                                      }
                                    });
                                  }}
                                  title={`Preview ${label}`}
                                  aria-label={`Preview ${label}`}
                                  className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-muted/50 hover:bg-muted text-foreground text-xs border border-border transition-colors max-w-[min(200px,100%)] min-w-0"
                                >
                                  <AttachmentThumbnail
                                    att={att}
                                    alt={label}
                                    className="h-5 w-5 rounded object-cover shrink-0 bg-black/20"
                                  />
                                  <span className="min-w-0 truncate">{label}</span>
                                </button>
                              );
                            }
                            return (
                              <button
                                key={`${att.id ?? label}-${idx}`}
                                type="button"
                                onClick={() => {
                                  void downloadAttachment(att);
                                }}
                                title={`Download ${label}`}
                                aria-label={`Download ${label}`}
                                className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-muted/50 hover:bg-muted text-foreground text-xs border border-border transition-colors max-w-[min(240px,100%)] min-w-0"
                              >
                                <FileText className="h-4 w-4 shrink-0" />
                                <span className="min-w-0 truncate">{label}</span>
                                {sizeText && (
                                  <span className="text-[10px] opacity-80 shrink-0">
                                    {sizeText}
                                  </span>
                                )}
                                <Download className="h-3 w-3 shrink-0 opacity-80" />
                              </button>
                            );
                          })}
                        </div>
                      )}
                      {hasBadges && (
                        <div className="space-y-1.5 min-w-0 max-w-full">
                          <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
                            {msgBadges?.dispatchTarget && (
                              <span
                                data-testid="sent-dispatch-target-badge"
                                title={`${t("captain:dispatchTarget.sentBadgePrefix")} ${msgBadges.dispatchTarget.summary}`}
                                className={cn(
                                  "inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium max-w-[min(280px,100%)] min-w-0",
                                  msgBadges.dispatchTarget.tone === "sky"
                                    ? "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300"
                                    : msgBadges.dispatchTarget.tone === "cyan"
                                      ? "border-cyan-500/35 bg-cyan-500/12 text-cyan-700 dark:text-cyan-300"
                                      : msgBadges.dispatchTarget.tone === "violet"
                                        ? "border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300"
                                        : msgBadges.dispatchTarget.tone === "emerald"
                                          ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                                          : "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300",
                                )}
                              >
                                {msgBadges.dispatchTarget.destination === "remote" ? (
                                  <Server className="h-3 w-3 shrink-0 opacity-85" />
                                ) : msgBadges.dispatchTarget.destination === "cloud_acp" ? (
                                  <Cloud className="h-3 w-3 shrink-0 opacity-85" />
                                ) : msgBadges.dispatchTarget.destination === "local" ? (
                                  <Laptop className="h-3 w-3 shrink-0 opacity-85" />
                                ) : (
                                  <Route className="h-3 w-3 shrink-0 opacity-85" />
                                )}
                                <span className="min-w-0 truncate">
                                  {msgBadges.dispatchTarget.summary}
                                </span>
                              </span>
                            )}
                            {msgBadges?.replyToCard && (
                              <button
                                type="button"
                                data-testid={`sent-reply-to-card-${msgBadges.replyToCard.messageId}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  scrollToMessageInTimeline(
                                    msgBadges.replyToCard!.messageId,
                                  );
                                }}
                                title={t("captain:messageCard.jumpToCardTooltip", {
                                  title: msgBadges.replyToCard.title,
                                })}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-border/80 bg-background/60 hover:bg-background/90 text-muted-foreground hover:text-foreground text-[11px] font-medium transition-colors max-w-[min(280px,100%)] min-w-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50"
                              >
                                <CornerUpLeft className="h-3 w-3 shrink-0 opacity-80" />
                                <span className="min-w-0 truncate">
                                  {t("captain:messageCard.replyToCardLabel", {
                                    title: msgBadges.replyToCard.title,
                                  })}
                                </span>
                              </button>
                            )}
                            {msgBadges?.command && (
                              <span
                                title={
                                  msgBadges.command.description ||
                                  `Command: /${msgBadges.command.name}`
                                }
                                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-sky-500/35 bg-sky-500/15 text-sky-600 dark:text-sky-300 text-xs font-mono font-medium max-w-full min-w-0"
                              >
                                <Terminal className="h-3 w-3 shrink-0" />
                                <span className="min-w-0 truncate">
                                  /{msgBadges.command.name}
                                </span>
                              </span>
                            )}
                            {msgBadges?.skill && (
                              <span
                                title={
                                  msgBadges.skill.description ||
                                  `Skill: ${msgBadges.skill.name}`
                                }
                                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-violet-500/35 bg-violet-500/15 text-violet-600 dark:text-violet-300 text-xs font-mono font-medium max-w-full min-w-0"
                              >
                                <Sparkles className="h-3 w-3 shrink-0" />
                                <span className="min-w-0 truncate">
                                  ${msgBadges.skill.name}
                                </span>
                              </span>
                            )}
                            {msgBadges?.macros?.map((macro, macroIdx) => {
                              const expandKey = `${msg.id}:${macroIdx}`;
                              const isExpanded = Boolean(
                                expandedSentMacros[expandKey],
                              );
                              return (
                                <button
                                  key={`${macro.trigger}-${macroIdx}`}
                                  type="button"
                                  aria-expanded={isExpanded}
                                  title={
                                    macro.description
                                      ? `${macro.description} — Click to view sent text`
                                      : "Click to view sent macro text"
                                  }
                                  onClick={() =>
                                    setExpandedSentMacros((prev) => ({
                                      ...prev,
                                      [expandKey]: !prev[expandKey],
                                    }))
                                  }
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-primary/30 bg-primary/15 hover:bg-primary/20 text-primary text-xs font-mono font-medium transition-colors max-w-full min-w-0 cursor-pointer"
                                >
                                  <Zap className="h-3 w-3 shrink-0 opacity-85" />
                                  <span className="min-w-0 truncate">
                                    !{macro.trigger}
                                  </span>
                                  {isExpanded ? (
                                    <ChevronDown className="h-3 w-3 shrink-0 opacity-75" />
                                  ) : (
                                    <ChevronRight className="h-3 w-3 shrink-0 opacity-75" />
                                  )}
                                </button>
                              );
                            })}
                            {msgBadges?.quotes?.map((quote, quoteIdx) => (
                              <SentQuoteBadge
                                key={`${msg.id}-quote-${quoteIdx}`}
                                text={quote.text}
                              />
                            ))}
                            {msgBadges?.workstreams?.map((wsBadge) => {
                              const liveWs = captainWorkstreams.find(
                                (w) => w.sessionId === wsBadge.sessionId,
                              );
                              const displayTitle = liveWs?.title || wsBadge.title;
                              const isDeleted = Boolean(
                                isCaptainSession &&
                                  captainWorkstreamsLoaded &&
                                  !liveWs,
                              );
                              const canOpen = Boolean(onOpenSession) && !isDeleted;
                              const Icon = wsBadge.isProjectCaptain
                                ? Compass
                                : GitFork;
                              if (!canOpen) {
                                return (
                                  <span
                                    key={`${msg.id}-ws-${wsBadge.sessionId}`}
                                    data-testid={`sent-workstream-badge-${wsBadge.sessionId}`}
                                    data-workstream-deleted={
                                      isDeleted ? "true" : undefined
                                    }
                                    title={
                                      isDeleted
                                        ? t(
                                            "captain:workstreamRefs.sentBadgeDeletedTitle",
                                          )
                                        : displayTitle
                                    }
                                    className={cn(
                                      "inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-xs font-medium max-w-[min(240px,100%)] min-w-0",
                                      isDeleted
                                        ? "border-dashed border-border/80 bg-muted/40 text-muted-foreground/80 line-through opacity-75"
                                        : "border-border/80 bg-muted/50 text-foreground",
                                    )}
                                  >
                                    <Icon className="h-3 w-3 shrink-0 opacity-75" />
                                    <span className="min-w-0 truncate">
                                      {displayTitle}
                                    </span>
                                  </span>
                                );
                              }
                              return (
                                <button
                                  key={`${msg.id}-ws-${wsBadge.sessionId}`}
                                  type="button"
                                  data-testid={`sent-workstream-badge-${wsBadge.sessionId}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenSession?.(wsBadge.sessionId);
                                  }}
                                  title={t(
                                    "captain:workstreamRefs.sentBadgeOpenTitle",
                                    { title: displayTitle },
                                  )}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-indigo-500/35 bg-indigo-500/12 hover:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300 text-xs font-medium transition-colors max-w-[min(240px,100%)] min-w-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/50"
                                >
                                  <Icon className="h-3 w-3 shrink-0 opacity-85" />
                                  <span className="min-w-0 truncate">
                                    {displayTitle}
                                  </span>
                                  <ArrowUpRight className="h-3 w-3 shrink-0 opacity-75" />
                                </button>
                              );
                            })}
                          </div>
                          {msgBadges?.macros?.map((macro, macroIdx) => {
                            const expandKey = `${msg.id}:${macroIdx}`;
                            if (!expandedSentMacros[expandKey]) return null;
                            return (
                              <div
                                key={`expanded-${macro.trigger}-${macroIdx}`}
                                className="rounded-lg border border-border/70 bg-background/60 px-2.5 py-2 text-xs space-y-1 text-left min-w-0 max-w-full"
                              >
                                <div className="flex items-center gap-1.5 min-w-0 text-[11px] font-medium text-muted-foreground">
                                  <Zap className="h-3 w-3 text-primary shrink-0" />
                                  <span className="font-mono text-foreground min-w-0 truncate">
                                    !{macro.trigger}
                                  </span>
                                  {macro.description && (
                                    <span className="min-w-0 truncate">
                                      — {macro.description}
                                    </span>
                                  )}
                                </div>
                                <div className="text-foreground/90 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                                  {macro.expandedText}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {cleanContent && (
                        <CollapsibleUserMessage
                          content={cleanContent}
                          forceExpanded={highlightedMessageId === msg.id}
                          renderMarkdown={renderUserMarkdown}
                          sessionId={session.id}
                          onOpenFile={openWorkspaceFile}
                          knownFiles={teamworkArtifacts}
                        />
                      )}
                    </div>
                    {optimisticStatusFooter}
                    {turnCheckpointForMsg && (
                      <button
                        type="button"
                        data-testid="timeline-restore-checkpoint-btn"
                        title={`Restore worktree to before this turn (${turnCheckpointForMsg.commitSha.slice(0, 8)})`}
                        onClick={() => setRestoringCheckpoint(turnCheckpointForMsg)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-border/70 bg-background/70 hover:bg-accent text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                      >
                        <RotateCcw className="h-2.5 w-2.5 shrink-0" />
                        <span>Restore Checkpoint</span>
                      </button>
                    )}
                    </>
                  );
                })()
              ) : (() => {
                const durationMs = computeMessageDurationMs(
                  messages,
                  idx,
                  responseDurations,
                );
                const isPlannerTableMsg =
                  Boolean(activeTeamworkRun) &&
                  teamworkTasks.length > 0 &&
                  (/\|[^\n]*task[^\n]*\|[^\n]*role[^\n]*\|/i.test(msg.content) ||
                    /```json\s+teamwork-plan/i.test(msg.content));
                const stagesForCard = isPlannerTableMsg
                  ? computeDagStages(teamworkTasks)
                  : [];
                const parallelCount = stagesForCard.filter(
                  (s) => s.length > 1,
                ).length;

                const tooltipClass =
                  "pointer-events-none absolute bottom-full right-0 mb-1.5 whitespace-nowrap rounded-lg bg-popover text-popover-foreground px-2.5 py-1 text-[11px] font-medium shadow-xl border border-border opacity-0 group-hover/tip:opacity-100 group-focus-visible/tip:opacity-100 transition-opacity z-50";

                const actionButtons = (
                  <>
                    {!isReadOnlyChildSession && (
                      <button
                        type="button"
                        aria-label="Remember message"
                        disabled={rememberingMessageId === msg.id}
                        onClick={() => {
                          if (rememberingMessageIdRef.current === msg.id) return;
                          rememberingMessageIdRef.current = msg.id;
                          setRememberingMessageId(msg.id);
                          const scope = session.project_id
                            ? { scope: "project", projectId: session.project_id }
                            : { scope: "global" };
                          retainMemory(scope, msg.content, [], "chat", false)
                            .then(() => {
                              setRememberedMessageId(msg.id);
                              setTimeout(() => setRememberedMessageId(null), 1500);
                            })
                            .catch((err) => {
                              setError(
                                `Failed to save memory: ${err instanceof Error ? err.message : String(err)}`,
                              );
                            })
                            .finally(() => {
                              if (rememberingMessageIdRef.current === msg.id) {
                                rememberingMessageIdRef.current = null;
                              }
                              setRememberingMessageId((curr) =>
                                curr === msg.id ? null : curr,
                              );
                            });
                        }}
                        className="relative group/tip p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {rememberingMessageId === msg.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : rememberedMessageId === msg.id ? (
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <BookmarkPlus className="h-3.5 w-3.5" />
                        )}
                        <span role="tooltip" className={tooltipClass}>
                          {rememberingMessageId === msg.id
                            ? t("messageActions.savingToMemory")
                            : rememberedMessageId === msg.id
                              ? t("messageActions.savedToMemory")
                              : t("messageActions.saveToMemory")}
                        </span>
                      </button>
                    )}
                    {!isReadOnlyChildSession && (
                      <button
                        type="button"
                        aria-label={t("messageActions.quoteMessage")}
                        onClick={() => handleQuoteSelection(msg.content)}
                        className="relative group/tip p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                      >
                        <Quote className="h-3.5 w-3.5" />
                        <span role="tooltip" className={tooltipClass}>
                          {t("messageActions.quoteMessage")}
                        </span>
                      </button>
                    )}
                    {onBtwQuestion && (
                      <button
                        type="button"
                        aria-label={t("messageActions.startSideChat")}
                        onClick={() => handleSideQuestionSelection(msg.content)}
                        className="relative group/tip p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                      >
                        <MessageSquarePlus className="h-3.5 w-3.5" />
                        <span role="tooltip" className={tooltipClass}>
                          {t("messageActions.startSideChat")}
                        </span>
                      </button>
                    )}
                    {!isReadOnlyChildSession && (
                      <button
                        type="button"
                        aria-label={t("messageActions.forkFromHere")}
                        disabled={isLoading || forkingMessageId !== null}
                        onClick={() => void handleForkFromMessage(msg.id)}
                        className="relative group/tip p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {forkingMessageId === msg.id ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <GitFork className="h-3.5 w-3.5" />
                        )}
                        <span role="tooltip" className={tooltipClass}>
                          {forkingMessageId === msg.id
                            ? t("messageActions.forking")
                            : t("messageActions.forkFromHere")}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={t("messageActions.copyMessage")}
                      onClick={() => {
                        if (navigator.clipboard) {
                          navigator.clipboard.writeText(msg.content).catch(() => {});
                        }
                        setCopiedMessageId(msg.id);
                        setTimeout(() => setCopiedMessageId(null), 1500);
                      }}
                      className="relative group/tip p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                    >
                      {copiedMessageId === msg.id ? (
                        <Check className="h-3.5 w-3.5 text-emerald-500" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      <span role="tooltip" className={tooltipClass}>
                        {copiedMessageId === msg.id
                          ? t("messageActions.copied")
                          : t("messageActions.copyMessage")}
                      </span>
                    </button>
                  </>
                );

                const isLastAssistantMsg =
                  !isLoading &&
                  Boolean(activeSettings.showThinking && streamingThought) &&
                  (() => {
                    for (let i = messages.length - 1; i >= 0; i--) {
                      if (messages[i].role === "assistant") {
                        return messages[i].id === msg.id;
                      }
                    }
                    return false;
                  })();

                const turnQuestions = extractQuestionsForAssistantMessage(
                  messages,
                  idx,
                  toolCalls,
                );
                const questionsToStrip =
                  turnQuestions.length > 0
                    ? turnQuestions
                    : pendingQuestions.length > 0 && idx > lastUserMessageIndex
                      ? pendingQuestions
                      : [];
                const displayContent =
                  questionsToStrip.length > 0
                    ? stripRenderedQuestionsFromContent(
                        msg.content,
                        questionsToStrip,
                      )
                    : msg.content;

                if (!displayContent.trim() && !isLastAssistantMsg) {
                  return null;
                }

                return (
                <div className="w-full min-w-0 flex flex-col gap-2">
                {isLastAssistantMsg && (
                  <div className="max-w-3xl rounded-xl border border-border bg-muted/30 helix-glass-tool-card px-3 py-2 text-xs">
                    <button
                      type="button"
                      aria-expanded={showThought}
                      aria-label="Thought process"
                      onClick={() => setShowThought((v) => !v)}
                      className="flex items-center gap-2 font-medium text-muted-foreground hover:text-foreground w-full text-left"
                    >
                      <Brain className="h-3.5 w-3.5 text-primary/80 shrink-0" />
                      <span>Thought process</span>
                      {showThought ? (
                        <ChevronDown className="h-3.5 w-3.5 ml-auto" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 ml-auto" />
                      )}
                    </button>
                    {showThought && (
                      <pre className="mt-2 whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono text-[11px] text-muted-foreground border-t border-border/60 pt-2 max-h-60 overflow-auto">
                        {streamingThought}
                      </pre>
                    )}
                  </div>
                )}
                {displayContent.trim() && (
                <div
                  className={cn(
                    "group relative w-full min-w-0 text-foreground",
                    compact ? "px-1.5 py-1" : "px-1 py-1.5",
                  )}
                >
                  {isPlannerTableMsg ? (
                    <div className="space-y-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded-full bg-violet-500/15 text-violet-400 border border-violet-500/30 text-[10px] font-semibold">
                            Plan Generated
                          </span>
                          <span className="font-medium text-foreground">
                            {teamworkTasks.length} tasks ·{" "}
                            {stagesForCard.length} stages
                            {parallelCount > 0
                              ? ` (${parallelCount} parallel wave${parallelCount > 1 ? "s" : ""})`
                              : ""}
                          </span>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          className="h-7 px-2.5 text-[11px]"
                          onClick={openTeamworkDagView}
                        >
                          <LayoutGrid className="h-3 w-3 mr-1 text-violet-400" />
                          Open Execution Graph
                        </Button>
                      </div>
                      <details className="rounded-lg border border-border/70 bg-background/50 px-2.5 py-1.5">
                        <summary className="cursor-pointer text-[11px] text-muted-foreground select-none">
                          Show raw planner output
                        </summary>
                        <div className="mt-2 pt-2 border-t border-border/50">
                          <MarkdownMessage
                            content={displayContent}
                            sessionId={session.id}
                            onOpenFile={openWorkspaceFile}
                            knownFiles={teamworkArtifacts}
                            isStreaming={isLoading && msg.id.startsWith("streaming-")}
                          />
                        </div>
                      </details>
                    </div>
                  ) : isCaptainSession ? (
                    (() => {
                      const notifState = resolveCaptainCardNotification(msg);
                      const cardMeta = parseCaptainMessageMetadata(
                        msg.metadata_json,
                      );
                      const localActed = actedCaptainCards[msg.id];
                      const repliedActed = repliedCardActionsByMessageId.get(
                        msg.id,
                      );
                      const isCardActed = Boolean(
                        localActed ||
                          repliedActed ||
                          dismissedActionItemIds.has(`captain-card:${msg.id}`),
                      );
                      const selectedActionLabel =
                        localActed?.selectedLabel ??
                        repliedActed?.selectedLabel ??
                        null;
                      return (
                        <CaptainMessageCard
                          message={msg}
                          contentOverride={displayContent}
                          sessionId={session.id}
                          workstreams={captainWorkstreams}
                          workstreamById={captainWorkstreamById}
                          onOpenSession={onOpenSession}
                          onReferenceWorkstream={attachWorkstreamById}
                          onOpenFile={openWorkspaceFile}
                          knownFiles={teamworkArtifacts}
                          notificationId={notifState.notificationId}
                          notificationStatus={notifState.status}
                          captainNotificationsLoaded={captainNotificationsLoaded}
                          isActed={isCardActed}
                          selectedActionLabel={selectedActionLabel}
                          onAcknowledgeNotification={(nid) =>
                            handleAcknowledgeCaptainNotification(nid, msg.id)
                          }
                          onAcknowledgeCard={markCaptainCardActed}
                          onTriggerSuggestedAction={(prompt, label) =>
                            handleTriggerCaptainSuggestedAction(
                              prompt,
                              label,
                              msg.id,
                              notifState.notificationId,
                              {
                                title: cardMeta?.title,
                                kind: cardMeta?.captainMessageKind,
                                fallbackContent: displayContent,
                              },
                            )
                          }
                          onResumeMonitoring={handleResumeCaptainMonitoring}
                          loopGuardPaused={Boolean(
                            captainLiveState?.loopGuardPaused,
                          )}
                          isCaptainRunning={
                            isLoading || Boolean(captainLiveState?.activeTurnKind)
                          }
                        />
                      );
                    })()
                  ) : (
                    <MarkdownMessage
                      content={displayContent}
                      sessionId={session.id}
                      onOpenFile={openWorkspaceFile}
                      knownFiles={teamworkArtifacts}
                      isStreaming={isLoading && msg.id.startsWith("streaming-")}
                    />
                  )}
                  <div className="mt-2 pt-1.5 border-t border-border/40 flex items-center justify-between gap-2">
                    {durationMs !== null ? (
                      <span
                        aria-label={`Response time: ${formatResponseDuration(durationMs)}`}
                        title={`Response time: ${formatResponseDuration(durationMs)}`}
                        className="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums text-muted-foreground"
                      >
                        <Clock className="h-3 w-3 shrink-0" />
                        <span>{formatResponseDuration(durationMs)}</span>
                      </span>
                    ) : (
                      <span />
                    )}
                    <div className="flex items-center gap-1 opacity-60 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                      {actionButtons}
                    </div>
                  </div>
                </div>
                )}
                </div>
                );
              })()}
            </div>
          );
                })();
                if (idx === teamworkCardInsertIndex && teamworkMissionCardNode) {
                  return (
                    <Fragment key={msg.id}>
                      {teamworkMissionCardNode}
                      {renderedMsg}
                    </Fragment>
                  );
                }
                return renderedMsg;
              })}
              {liveCompactions.map((c) => (
                <CompactionDivider key={`live-compact-${c.compactionId}`} item={c} />
              ))}
              {planEntries.length > 0 && (
                <PlanChecklistCard entries={planEntries} isLive={isLoading} />
              )}
              {showLiveThoughtCard && (
                <div
                  data-testid="live-thought-process-card"
                  className="max-w-3xl shrink-0 rounded-xl border border-border bg-muted/30 helix-glass-tool-card px-3 py-2 text-xs"
                >
                  <button
                    type="button"
                    aria-expanded={showThought}
                    aria-label="Thought process"
                    onClick={() => setShowThought((v) => !v)}
                    className="flex h-4 w-full items-center gap-2 whitespace-nowrap font-medium text-muted-foreground hover:text-foreground text-left"
                  >
                    <Brain className="h-3.5 w-3.5 text-primary/80 shrink-0" />
                    <span className="min-w-0 truncate">Thought process</span>
                    {showThought ? (
                      <ChevronDown className="h-3.5 w-3.5 ml-auto shrink-0" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 ml-auto shrink-0" />
                    )}
                  </button>
                  {showThought && (
                    <pre className="mt-2 whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono text-[11px] text-muted-foreground border-t border-border/60 pt-2 max-h-60 overflow-auto">
                      {streamingThought}
                    </pre>
                  )}
                </div>
              )}
              {activeSettings.showToolCalls && toolCalls.length > 0 && (
                <ToolCallGroup
                  groupKey="live-tool-calls"
                  items={liveToolGroupItems}
                  isGroupExpanded={!!expandedToolCallGroups["live-tool-calls"]}
                  onToggleGroup={toggleToolCallGroup}
                  expandedItems={expandedToolCalls}
                  onToggleItem={toggleToolCallItem}
                  workingDir={projectWorkingDir}
                  isLive={isLoading}
                />
              )}
              {teamworkCardInsertIndex === timelineMessages.length &&
                teamworkMissionCardNode}
            </>
          );
        })()}
        {pendingPermissions.map((perm) => (
          <PermissionRequestCard
            key={perm.requestId}
            perm={perm}
            hasProject={Boolean(session.project_id)}
            onRespond={handlePermission}
            onOpenSession={onOpenSession}
          />
        ))}
        {!isCaptainSession && isLoading && !showDockedWorkingBar && (() => {
          const isShowingToolPhase = displayedActivityPhase === "tool";
          const statusLabel =
            displayedActivityPhase === "thinking"
              ? "Thinking…"
              : isShowingToolPhase
                ? "Running tool…"
                : displayedActivityPhase === "responding"
                  ? "Responding…"
                  : "Working…";

          return (
            <div
              role="status"
              aria-label="Agent is working"
              className="inline-flex max-w-full shrink-0 items-center gap-2 whitespace-nowrap px-3 py-1.5 rounded-xl border border-border bg-muted/40 text-xs text-muted-foreground"
            >
              <span className="flex shrink-0 items-center gap-1">
                <span className="h-1.5 w-1.5 rounded-full bg-primary animate-bounce" />
                <span
                  className="h-1.5 w-1.5 rounded-full bg-primary animate-bounce"
                  style={{ animationDelay: "150ms" }}
                />
                <span
                  className="h-1.5 w-1.5 rounded-full bg-primary animate-bounce"
                  style={{ animationDelay: "300ms" }}
                />
              </span>
              {displayedActivityPhase === "thinking" ? (
                <Brain className="h-3.5 w-3.5 text-primary/80 shrink-0" />
              ) : isShowingToolPhase ? (
                <Wrench className="h-3.5 w-3.5 text-primary/80 shrink-0" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-primary/80 shrink-0" />
              )}
              <span className="min-w-0 truncate">{statusLabel}</span>
              <TurnElapsedDuration startedAt={turnStartedAt} />
            </div>
          );
        })()}
        {isCaptainSession && captainMemoryGroups.length > 0 && (
          <div
            className={cn(
              "flex flex-col gap-1 my-1",
              isCenteredEmptyChat && "items-center",
            )}
            data-testid="captain-memory-saved-list"
          >
            {captainMemoryGroups.map((group) => (
              <CaptainMemorySavedChip
                key={group.id}
                group={group}
                onUndo={handleUndoCaptainMemory}
                undoneIds={undoneCaptainMemoryIds}
                undoingIds={undoingCaptainMemoryIds}
                failedIds={failedCaptainMemoryUndoIds}
              />
            ))}
          </div>
        )}
        {isCaptainSession && isLoading && !showDockedWorkingBar && (
          <CaptainWorkingIndicator
            startedAt={turnStartedAt}
            liveState={captainLiveState}
            displayedActivityPhase={displayedActivityPhase}
            seed={captainPhraseSeed}
          />
        )}
        {pendingQuestions.length > 0 && (
          <QuestionChoiceCard
            questions={pendingQuestions}
            disabled={isLoading}
            prefixCustomAnswer={isCaptainSession || isPlanningSession}
            onSubmit={(answer) => {
              const pendingQuestionMsg =
                pendingQuestionToolIndex !== null &&
                pendingQuestionToolIndex >= 0
                  ? messages[pendingQuestionToolIndex]
                  : null;
              if (isCaptainSession && pendingQuestionMsg) {
                const firstQ = pendingQuestions[0];
                const qTitle =
                  firstQ?.header?.trim() ||
                  firstQ?.question?.trim() ||
                  t("captain:messageCard.kinds.question");
                void send({
                  text: answer,
                  attachments: [],
                  quotedSnippets: [],
                  browserComments: [],
                  diffComments: [],
                  replyToCard: {
                    messageId: pendingQuestionMsg.id,
                    title: qTitle.slice(0, 80),
                    kind: "question",
                  },
                });
              } else {
                void send(answer);
              }
            }}
            sessionId={session.id}
            onOpenFile={openWorkspaceFile}
            knownFiles={teamworkArtifacts}
          />
        )}
        {error && (
          <div
            role="alert"
            className="p-3 rounded bg-red-100 text-red-700 dark:bg-red-900 dark:text-red-100 flex items-start justify-between gap-2"
          >
            <span className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
              {error}
            </span>
            <button
              type="button"
              onClick={() => setError(null)}
              className="text-red-700/80 hover:text-red-900 dark:text-red-100/80 dark:hover:text-red-50 shrink-0 mt-0.5"
              aria-label="Dismiss error"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        {composerNotice && (
          <div className="p-2.5 rounded border border-primary/30 bg-primary/10 text-xs text-foreground flex items-center justify-between gap-2">
            <div className="min-w-0 truncate">
              {composerNotice.url ? (
                <a
                  href={composerNotice.url}
                  target="_blank"
                  rel="noreferrer"
                  className="hover:underline text-primary font-medium"
                >
                  {composerNotice.message}
                </a>
              ) : (
                <span>{composerNotice.message}</span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setComposerNotice(null)}
              className="text-muted-foreground hover:text-foreground shrink-0"
              aria-label="Dismiss notice"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
        <div ref={bottomRef} />
            </div>
      </OverlayScrollArea>
          )}

      {selectionAction && (!isReadOnlyChildSession || Boolean(onBtwQuestion)) && (
        <div
          role="toolbar"
          aria-label="Text selection actions"
          style={{ left: selectionAction.left, top: selectionAction.top }}
          className="fixed z-50 rounded-full border border-border bg-card/95 backdrop-blur-sm shadow-lg overflow-hidden text-xs flex items-center"
        >
          {!isReadOnlyChildSession && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleQuoteSelection(selectionAction.text)}
              className="flex items-center gap-1.5 px-3 py-1.5 hover:bg-accent text-foreground transition-colors"
            >
              <span className="font-medium">Quote</span>
              <kbd className="text-[10px] text-muted-foreground font-mono">
                Ctrl+L
              </kbd>
            </button>
          )}
          {onBtwQuestion && (
            <>
              {!isReadOnlyChildSession && <div className="h-4 w-px bg-border" />}
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() =>
                  handleSideQuestionSelection(selectionAction.text)
                }
                className="flex items-center gap-1.5 px-3 py-1.5 hover:bg-accent text-foreground transition-colors"
              >
                <span className="font-medium">Side Question</span>
                <kbd className="text-[10px] text-muted-foreground font-mono">
                  Ctrl+E
                </kbd>
              </button>
            </>
          )}
        </div>
      )}

      <div
        data-centered={isCenteredEmptyChat ? "true" : "false"}
        className={cn(
          "bg-background helix-glass-canvas shrink-0",
          Boolean(activeTeamworkRun) && teamworkCanvasTab === "dag" && "hidden",
          isReadOnlyChildSession
            ? "border-t border-border/50 px-3 sm:px-6 py-2"
            : isInactiveTile
              ? "px-2 py-1.5"
              : isMobileCompactComposer
                ? "px-2.5 pt-1.5 pb-2"
                : compact
                  ? "px-3 py-2"
                  : "px-2.5 sm:px-6 pt-2 pb-2 sm:py-3",
          isCenteredEmptyChat && "mb-auto pb-8",
        )}
      >
        <div
          ref={composerColumnRef}
          data-testid="composer-column"
          className="mx-auto w-full max-w-[840px] relative"
          onBlur={(e) => {
            if (!isMobileViewport) return;
            const nextFocused = e.relatedTarget as Node | null;
            if (
              nextFocused &&
              composerColumnRef.current?.contains(nextFocused)
            ) {
              return;
            }
            if (!hasComposerDraft && !hasActiveComposerModifier && openMenu === null) {
              setIsMobileComposerExpanded(false);
            }
          }}
        >
        {showJumpToLatest &&
          !isCenteredEmptyChat &&
          !(activeTeamworkRun && teamworkCanvasTab === "dag") && (
            <div className="pointer-events-none absolute -top-12 left-1/2 -translate-x-1/2 z-20 flex justify-center">
              <button
                type="button"
                aria-label={t("navigation.jumpToLatestAria")}
                onClick={handleJumpToLatest}
                className={cn(
                  "pointer-events-auto inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium shadow-lg backdrop-blur-md transition-all cursor-pointer",
                  hasUnreadBelow
                    ? "border-primary/60 bg-primary text-primary-foreground hover:bg-primary/90"
                    : "border-border bg-card/95 text-foreground hover:bg-accent",
                )}
              >
                <ArrowDown className="h-3.5 w-3.5" />
                <span>
                  {hasUnreadBelow
                    ? t("navigation.newMessages")
                    : t("navigation.jumpToLatest")}
                </span>
              </button>
            </div>
          )}
        {isCaptainSession &&
          !isReadOnlyChildSession &&
          !(Boolean(activeTeamworkRun) && teamworkCanvasTab === "dag") && (
          <div className="mb-2 space-y-1.5 empty:hidden">
            <CaptainFocusTriageDeck
              sessionId={session.id}
              items={captainPendingActions.sessionItems}
              totalPendingCount={
                totalPendingAttentionCount ??
                captainPendingActions.allItems.length
              }
              inlineVisibleGateIdentities={inlineVisibleGateIdentities}
              onOpenAllDrawer={onOpenNeedsAttentionDrawer}
              onJumpToMessage={(messageId, notificationId) => {
                if (messageId) {
                  focusAndHighlightMessageElement(messageId, notificationId);
                } else {
                  handleJumpToLatest();
                }
              }}
              onTriggerSuggestedAction={(item: PendingActionItem, prompt: string, label?: string) => {
                if (item.actionNeededItem) {
                  dismissActionItemAndSync(item.actionNeededItem.id);
                }
                handleTriggerCaptainSuggestedAction(
                  prompt,
                  label,
                  item.messageId ?? undefined,
                  item.notificationId,
                  {
                    title: item.title,
                    kind: item.captainMessageKind ?? item.kind,
                    fallbackContent: item.summary,
                  },
                );
                if (!item.notificationId) {
                  onInboxSummaryNeedsRefresh?.();
                }
              }}
              onReplyToItem={(item: PendingActionItem, text: string) => {
                if (item.actionNeededItem) {
                  dismissActionItemAndSync(item.actionNeededItem.id);
                }
                handleTriggerCaptainSuggestedAction(
                  text,
                  undefined,
                  item.messageId ?? undefined,
                  item.notificationId,
                  {
                    title: item.title,
                    kind: item.captainMessageKind ?? item.kind,
                    fallbackContent: item.summary,
                  },
                );
                if (!item.notificationId) {
                  onInboxSummaryNeedsRefresh?.();
                }
              }}
              onResolvePermission={async (item: PendingActionItem, decision) => {
                if (item.permissionEvent) {
                  const evt = item.permissionEvent;
                  if (decision === "deny") {
                    await handlePermission(evt.requestId, null);
                  } else {
                    const allowOpt =
                      evt.options.find((o) =>
                        o.kind?.toLowerCase().startsWith("allow"),
                      ) ?? evt.options[0];
                    await handlePermission(
                      evt.requestId,
                      allowOpt?.optionId ?? "allow_once",
                      decision === "allow_session" ? "session_tool" : "once",
                    );
                  }
                } else if (item.permissionRequestId) {
                  await runPermissionResolution(
                    {
                      requestId: item.permissionRequestId,
                      sessionId: item.sessionId ?? session.id,
                      toolName: item.title,
                    },
                    decision,
                  );
                }
                onInboxSummaryNeedsRefresh?.();
              }}
              onResolveWorkflowGate={async (
                item: PendingActionItem,
                decision,
                note,
                routeTo,
              ) => {
                const gatePayload =
                  item.workflowGatePayload ??
                  (item.actionNeededItem?.kind === "workflow_approval_gate"
                    ? (item.actionNeededItem
                        .payload as WorkflowApprovalGateActionPayload)
                    : undefined);
                if (!gatePayload) return;
                await resolveWorkflowGate({
                  runId: gatePayload.runId,
                  taskId: gatePayload.taskId,
                  decision,
                  note: note?.trim() ? note.trim() : undefined,
                  routeTo: routeTo ?? undefined,
                });
                onInboxSummaryNeedsRefresh?.();
              }}
              onDismissItem={(item: PendingActionItem) => {
                if (item.messageId) {
                  markCaptainCardActed(item.messageId);
                }
                if (item.actionNeededItem) {
                  dismissActionItemAndSync(item.actionNeededItem.id);
                }
                if (item.notificationId) {
                  void handleAcknowledgeCaptainNotification(item.notificationId)
                    .catch(() => {})
                    .finally(() => {
                      onInboxSummaryNeedsRefresh?.();
                    });
                } else {
                  onInboxSummaryNeedsRefresh?.();
                }
              }}
            />
            {!isSimpleMode && (
              <CaptainStatusBar
                liveState={captainLiveState}
                workstreamCount={inFlightCaptainWorkstreamCount}
                runningWorkstreamCount={runningCaptainWorkstreamCount}
                queuedWorkstreamCount={queuedCaptainWorkstreamCount}
                attentionWorkstreamCount={attentionCaptainWorkstreamCount}
                pendingAttentionCount={
                  pendingPermissions.length +
                  pendingQuestions.length +
                  attentionCaptainWorkstreamCount
                }
                isBusy={isLoading}
                onToggleWorkstreams={() => {
                  setShowCaptainWorkstreams((v) => {
                    const next = !v;
                    if (next) void refreshCaptainWorkstreams();
                    return next;
                  });
                }}
                onToggleInternalLog={() => {
                  if (showSidePanel && sidePanelTab === "captain-log") {
                    setShowSidePanel(false);
                  } else {
                    openSidePanelTab("captain-log");
                  }
                }}
                internalLogOpen={showSidePanel && sidePanelTab === "captain-log"}
                onResumeMonitoring={handleResumeCaptainMonitoring}
              />
            )}
          </div>
        )}
        {!isReadOnlyChildSession && (showComposerSubagentChip || remoteWorkerRuns.length > 0) && (
          <div className="mb-2 flex flex-wrap items-center gap-2">
            {showComposerSubagentChip && (
              <div className="relative flex items-center">
                <button
                  type="button"
                  onClick={() => setShowSubagentPopover((v) => !v)}
                  className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border border-border/80 bg-muted/40 hover:bg-muted text-xs text-foreground cursor-pointer"
                >
                  {runningSubagentCount > 0 ? (
                    <Loader2 className="h-3.5 w-3.5 text-primary animate-spin" />
                  ) : (
                    <Bot className="h-3.5 w-3.5 text-primary" />
                  )}
                  <span>
                    {subagentRuns.length}{" "}
                    {subagentRuns.length === 1 ? "subagent" : "subagents"}
                    {runningSubagentCount > 0
                      ? ` · ${runningSubagentCount} running`
                      : ""}
                  </span>
                  {showSubagentPopover ? (
                    <ChevronDown className="h-3 w-3 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-3 w-3 text-muted-foreground" />
                  )}
                </button>
                {showSubagentPopover && (
                  <div className="absolute bottom-full left-0 mb-1.5 w-80 max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-card text-card-foreground shadow-xl p-1.5 z-50 space-y-1">
                    <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Background Tasks / Subagents
                    </div>
                    {subagentRuns.map((run) => {
                      const st = run.status.toLowerCase();
                      const statusTone =
                        st === "running" || st === "pending" || st === "in_progress"
                          ? "text-primary"
                          : st === "waiting"
                            ? "text-info"
                            : st === "failed" || st === "error"
                              ? "text-danger"
                              : st === "cancelled" ||
                                  st === "killed" ||
                                  st === "stopped"
                                ? "text-warning"
                                : "text-success";
                      return (
                        <button
                          key={run.toolCallId}
                          type="button"
                          onClick={() => {
                            setSelectedSubagentId(run.toolCallId);
                            openSidePanelTab("subagents");
                            setShowSubagentPopover(false);
                          }}
                          className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left text-xs hover:bg-accent cursor-pointer"
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <ChevronRight className="h-3 w-3 text-muted-foreground shrink-0" />
                            <span className="min-w-0">
                              <span className="block truncate font-medium">
                                {run.role}
                              </span>
                              {run.description && run.description !== run.role && (
                                <span className="block truncate text-[10px] text-muted-foreground">
                                  {run.description}
                                </span>
                              )}
                            </span>
                            <span className="text-[10px] font-mono text-muted-foreground shrink-0">
                              {run.typeName}
                            </span>
                          </span>
                          <span className={cn("text-[10px] shrink-0", statusTone)}>
                            {run.status}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            <RemoteWorkersBadge
              runs={remoteWorkerRuns}
              onOpenSession={onOpenSession}
            />
          </div>
        )}
        {isSlashOpen && (
          <div className="absolute bottom-full left-3 right-3 mb-1.5 rounded-lg border border-border bg-card text-card-foreground shadow-lg z-50 overflow-hidden flex flex-col">
            {isSlashArgOpen && slashArgMatch ? (
              <>
                <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    {slashArgMatch.configOption.name}
                  </span>
                  <span className="text-[10px] font-mono text-muted-foreground">
                    ({slashArgMatch.choices.length})
                  </span>
                </div>
                <div
                  role="listbox"
                  aria-label={`${slashArgMatch.configOption.name} options`}
                  className="max-h-56 overflow-y-auto p-1"
                >
                  {slashArgMatch.choices.map((choice, idx) => {
                    const isSelected = idx === selectedSlashIndex;
                    const isCurrent =
                      choice.value === slashArgMatch.configOption.currentValue;
                    return (
                      <button
                        key={choice.value}
                        ref={(el) => {
                          slashItemRefs.current[idx] = el;
                        }}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={isSelected}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setSelectedSlashIndex(idx)}
                        onClick={() =>
                          selectSlashConfigChoice(
                            slashArgMatch.configOption,
                            choice,
                          )
                        }
                        className={cn(
                          "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                          isSelected
                            ? "bg-accent text-accent-foreground"
                            : "hover:bg-accent/60",
                        )}
                      >
                        <div className="min-w-0 flex items-center gap-1.5">
                          <span className="font-medium truncate">
                            {choice.name}
                          </span>
                          {isCurrent && (
                            <span className="px-1 py-0.5 rounded bg-success/15 text-success text-[9px] font-semibold shrink-0">
                              Current
                            </span>
                          )}
                        </div>
                        {choice.description && (
                          <span className="text-[11px] text-muted-foreground truncate">
                            {choice.description}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </>
            ) : isSlashResumeOpen && slashResumeMatch ? (
              <>
                <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Resume Session
                  </span>
                  <span className="text-[10px] font-mono text-muted-foreground">
                    ({slashResumeMatch.targets.length})
                  </span>
                </div>
                <div
                  role="listbox"
                  aria-label="Resume sessions"
                  className="max-h-56 overflow-y-auto p-1"
                >
                  {slashResumeMatch.targets.map((target, idx) => {
                    const isSelected = idx === selectedSlashIndex;
                    const isSameProject =
                      target.kind === "helix" &&
                      Boolean(session.project_id) &&
                      target.session.project_id === session.project_id;
                    return (
                      <button
                        key={`${target.kind}:${target.id}`}
                        ref={(el) => {
                          slashItemRefs.current[idx] = el;
                        }}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={isSelected}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setSelectedSlashIndex(idx)}
                        onClick={() => void selectResumeTarget(target)}
                        className={cn(
                          "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                          isSelected
                            ? "bg-accent text-accent-foreground"
                            : "hover:bg-accent/60",
                        )}
                      >
                        <div className="min-w-0 flex items-center gap-1.5">
                          <span className="font-medium truncate">
                            {target.title}
                          </span>
                          {isSameProject && (
                            <span className="px-1 py-0.5 rounded bg-primary/15 text-primary text-[9px] font-semibold shrink-0">
                              Current project
                            </span>
                          )}
                          {target.kind === "external" && (
                            <span className="px-1 py-0.5 rounded bg-success/15 text-success text-[9px] font-semibold shrink-0">
                              {activeAgent?.name ?? "Agent"}
                            </span>
                          )}
                        </div>
                        <span className="text-[10px] font-mono text-muted-foreground shrink-0 truncate max-w-[140px]">
                          {target.kind === "external" && target.cwdLabel
                            ? `${target.cwdLabel}${target.updatedAt ? ` · ${target.updatedAt.slice(0, 10)}` : ""}`
                            : target.updatedAt.slice(0, 10)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            ) : isSlashLinkOpen && slashLinkMatch ? (
              <>
                <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Link Issue or Pull Request
                  </span>
                  <span className="text-[10px] font-mono text-muted-foreground">
                    {linkableLoading
                      ? "Loading..."
                      : `(${slashLinkMatch.items.length})`}
                  </span>
                </div>
                <div
                  role="listbox"
                  aria-label="Linkable issues and pull requests"
                  className="max-h-56 overflow-y-auto p-1"
                >
                  {linkableLoading && slashLinkMatch.items.length === 0 ? (
                    <div className="px-2.5 py-2 text-xs text-muted-foreground flex items-center gap-2">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      Loading open issues and pull requests...
                    </div>
                  ) : (
                    slashLinkMatch.items.map((item, idx) => {
                      const isSelected = idx === selectedSlashIndex;
                      const isPr = item.kind === "pull_request";
                      return (
                        <button
                          key={`${item.kind}:${item.key}`}
                          ref={(el) => {
                            slashItemRefs.current[idx] = el;
                          }}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={isSelected}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setSelectedSlashIndex(idx)}
                          onClick={() => void selectLinkTarget(item)}
                          className={cn(
                            "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                            isSelected
                              ? "bg-accent text-accent-foreground"
                              : "hover:bg-accent/60",
                          )}
                        >
                          <div className="min-w-0 flex items-center gap-1.5">
                            {isPr ? (
                              <GitPullRequest className="h-3.5 w-3.5 text-primary shrink-0" />
                            ) : (
                              <CircleDot className="h-3.5 w-3.5 text-success shrink-0" />
                            )}
                            <span className="font-mono font-semibold shrink-0">
                              {item.displayKey}
                            </span>
                            <span className="truncate">{item.title}</span>
                          </div>
                          <span className="text-[10px] font-mono text-muted-foreground shrink-0">
                            {item.state}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </>
            ) : isSlashWorkstreamOpen && slashWorkstreamMatch ? (
              <>
                <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                    <GitFork className="h-3 w-3 text-agent" />
                    {t("captain:workstreamRefs.pickerTitle")}
                  </span>
                  <span className="text-[10px] text-muted-foreground truncate">
                    {t("captain:workstreamRefs.pickerHint")} (
                    {slashWorkstreamMatch.workstreams.length})
                  </span>
                </div>
                <div
                  role="listbox"
                  data-testid="slash-workstream-picker"
                  aria-label={t("captain:workstreamRefs.pickerAriaLabel")}
                  className="max-h-56 overflow-y-auto p-1"
                >
                  {slashWorkstreamMatch.workstreams.length === 0 ? (
                    <div className="px-2.5 py-2 text-xs text-muted-foreground">
                      {slashWorkstreamMatch.query.trim()
                        ? t("captain:workstreamRefs.pickerEmpty")
                        : t("captain:workstreamRefs.pickerEmptyActive")}
                    </div>
                  ) : (
                    slashWorkstreamMatch.workstreams.map((ws, idx) => {
                      const isSelected = idx === selectedSlashIndex;
                      const wsState: WorkstreamPickerState =
                        resolveWorkstreamPickerState(ws);
                      const isArchived = Boolean(ws.dismissedAt);
                      const WsIcon = ws.isProjectCaptain ? Compass : GitFork;
                      return (
                        <button
                          key={ws.sessionId}
                          ref={(el) => {
                            slashItemRefs.current[idx] = el;
                          }}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={isSelected}
                          data-testid={`workstream-picker-option-${ws.sessionId}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setSelectedSlashIndex(idx)}
                          onClick={() => selectSlashWorkstream(ws)}
                          className={cn(
                            "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                            isSelected
                              ? "bg-accent text-accent-foreground"
                              : "hover:bg-accent/60",
                          )}
                        >
                          <div className="min-w-0 flex items-center gap-1.5">
                            <WsIcon className="h-3.5 w-3.5 text-agent shrink-0" />
                            <span className="font-medium truncate">
                              {ws.title}
                            </span>
                            {ws.projectName && (
                              <span className="text-[10px] text-muted-foreground truncate max-w-[110px]">
                                {ws.projectName}
                              </span>
                            )}
                            {ws.worktreeBranch && (
                              <span className="hidden sm:inline-flex items-center gap-0.5 text-[10px] font-mono text-muted-foreground truncate max-w-[120px]">
                                <GitBranch className="h-2.5 w-2.5 shrink-0" />
                                <span className="truncate">
                                  {ws.worktreeBranch}
                                </span>
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {isArchived && (
                              <span
                                data-testid={`workstream-picker-archived-${ws.sessionId}`}
                                className="px-1.5 py-0.5 rounded bg-muted text-muted-foreground border border-border/70 text-[9px] font-semibold"
                              >
                                {t("captain:workstreamRefs.pickerArchivedBadge")}
                              </span>
                            )}
                            <span
                              className={cn(
                                "px-1.5 py-0.5 rounded text-[9px] font-semibold capitalize",
                                wsState === "needs_you" || wsState === "queued"
                                  ? "bg-warning/15 text-warning"
                                  : wsState === "failed"
                                    ? "bg-danger/15 text-danger"
                                    : wsState === "running"
                                      ? "bg-info/15 text-info"
                                      : wsState === "ready" || wsState === "merged"
                                        ? "bg-success/15 text-success"
                                        : "bg-muted text-muted-foreground",
                              )}
                            >
                              {wsState.replace("_", " ")}
                            </span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </>
            ) : isSlashWorkflowOpen && slashWorkflowMatch ? (
              <>
                <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1 shrink-0">
                    <Zap className="h-3 w-3 text-success" />
                    {t("workflows:slash.headerTitle")} (
                    {slashWorkflowMatch.workflows.length})
                  </span>
                  <span className="text-[10px] text-muted-foreground truncate">
                    {t("workflows:slash.headerHint")}
                  </span>
                </div>
                <div
                  ref={slashWorkflowListRef}
                  role="listbox"
                  data-testid="slash-workflow-picker"
                  aria-label={t("workflows:slash.headerTitle")}
                  className="max-h-[248px] overflow-y-auto p-1"
                >
                  {slashWorkflowMatch.workflows.length === 0 ? (
                    <div
                      data-testid="slash-workflow-empty"
                      className="px-2.5 py-3 text-center space-y-2"
                    >
                      <div className="text-xs text-muted-foreground">
                        {slashWorkflowMatch.query.trim()
                          ? t("workflows:slash.emptyQuery", {
                              query: slashWorkflowMatch.query.trim(),
                            })
                          : t("workflows:slash.emptyTitle")}
                      </div>
                      <div className="flex flex-wrap items-center justify-center gap-1.5">
                        {slashWorkflowMatch.query.trim() && (
                          <button
                            type="button"
                            data-testid="slash-workflow-empty-clear"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setInput(`/${slashWorkflowMatch.commandName} `);
                              setComposerCursor(
                                slashWorkflowMatch.commandName.length + 2,
                              );
                              setSelectedSlashIndex(0);
                              setSlashDismissed(false);
                              composerInputRef.current?.focus();
                            }}
                            className="inline-flex items-center h-7 px-2.5 rounded-md border border-border bg-background hover:bg-accent text-[11px] font-semibold text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {t("workflows:picker.empty.clearSearch")}
                          </button>
                        )}
                        {onBrowseWorkflowLibrary && (
                          <button
                            type="button"
                            data-testid="slash-workflow-empty-browse"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setInput("");
                              setComposerCursor(0);
                              setSlashDismissed(true);
                              onBrowseWorkflowLibrary(session.project_id ?? null);
                            }}
                            className="inline-flex items-center h-7 px-2.5 rounded-md border border-border bg-background hover:bg-accent text-[11px] font-semibold text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {t("workflows:picker.empty.browseLibrary")}
                          </button>
                        )}
                        {onCreateNewWorkflow && (
                          <button
                            type="button"
                            data-testid="slash-workflow-empty-new"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setInput("");
                              setComposerCursor(0);
                              setSlashDismissed(true);
                              onCreateNewWorkflow(session.project_id ?? null);
                            }}
                            className="inline-flex items-center h-7 px-2.5 rounded-md border border-border bg-background hover:bg-accent text-[11px] font-semibold text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {t("workflows:picker.empty.newWorkflow")}
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    slashWorkflowMatch.workflows.map((wf, idx) => {
                      const isSelected = idx === selectedSlashIndex;
                      const wfProjectName = resolveWorkflowProjectName(
                        wf,
                        projects ?? [],
                      );
                      const metaParts = [
                        t("workflows:picker.meta.steps", {
                          count: wf.stepCount,
                        }),
                      ];
                      if (wf.gateCount > 0) {
                        metaParts.push(
                          t("workflows:picker.meta.approvals", {
                            count: wf.gateCount,
                          }),
                        );
                      }
                      const wfInputCount = wf.inputs
                        ? Object.keys(wf.inputs).length
                        : 0;
                      if (wfInputCount > 0) {
                        metaParts.push(
                          t("workflows:picker.meta.inputs", {
                            count: wfInputCount,
                          }),
                        );
                      }
                      const wfMeta = metaParts.join(" · ");
                      return (
                        <button
                          key={wf.workflowId}
                          ref={(el) => {
                            slashItemRefs.current[idx] = el;
                          }}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={isSelected}
                          data-testid={`slash-workflow-option-${wf.slug}`}
                          data-workflow-id={wf.workflowId}
                          data-project-id={wf.projectId ?? ""}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setSelectedSlashIndex(idx)}
                          onClick={() => selectSlashWorkflow(wf)}
                          className={cn(
                            "w-full flex flex-col items-stretch gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                            isSelected
                              ? "bg-accent text-accent-foreground"
                              : "hover:bg-accent/60",
                          )}
                        >
                          <div className="min-w-0 flex flex-col gap-0.5 flex-1">
                            <div className="min-w-0 flex items-center gap-1.5">
                              <Zap className="h-3 w-3 text-success shrink-0" />
                              <span className="font-semibold truncate">
                                {wf.name}
                              </span>
                              <span
                                className={cn(
                                  "px-1.5 py-0.5 rounded-full border text-[9px] font-semibold leading-none shrink-0",
                                  wf.sourceKind === "repo"
                                    ? "border-success/40 bg-success/12 text-success"
                                    : wf.sourceKind === "workspace"
                                      ? "border-agent/40 bg-agent/12 text-agent"
                                      : "border-loop/40 bg-loop/12 text-loop",
                                )}
                              >
                                {t(`workflows:picker.sources.${wf.sourceKind}`)}
                              </span>
                              {wf.sourceKind === "repo" && wfProjectName && (
                                <span
                                  data-testid="slash-workflow-project-badge"
                                  data-project-id={wf.projectId ?? ""}
                                  className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded-full border border-border/80 bg-background/75 text-muted-foreground text-[10px] font-medium leading-none shrink-0"
                                >
                                  <FolderGit2
                                    className="h-2.5 w-2.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span className="truncate max-w-[120px]">
                                    {wfProjectName}
                                  </span>
                                </span>
                              )}
                            </div>
                            {wf.description && (
                              <span className="text-[10.5px] text-muted-foreground truncate">
                                {wf.description}
                              </span>
                            )}
                          </div>
                          <span
                            data-testid={`slash-workflow-meta-${wf.slug}`}
                            className="text-[10px] text-muted-foreground whitespace-nowrap shrink-0"
                          >
                            {wfMeta}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
                {slashWorkflowMoreBelow && (
                  <div
                    data-testid="slash-workflow-scroll-cue"
                    className="shrink-0 flex items-center justify-center gap-1 py-1 border-t border-border/60 bg-muted/30 text-[10px] font-medium text-muted-foreground"
                  >
                    <ChevronDown
                      className="h-3 w-3 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{t("workflows:picker.scrollMore")}</span>
                  </div>
                )}
              </>
            ) : isSlashProjectOpen && slashProjectMatch ? (
              <>
                <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1 shrink-0">
                    <FolderGit2 className="h-3 w-3 text-warning" />
                    {t("captain:projectTarget.pickerTitle")}
                  </span>
                  <span className="text-[10px] text-muted-foreground truncate">
                    {t("captain:projectTarget.pickerHint")} (
                    {slashProjectMatch.projects.length})
                  </span>
                </div>
                <div
                  role="listbox"
                  data-testid="slash-project-picker"
                  aria-label={t("captain:projectTarget.pickerAriaLabel")}
                  className="max-h-56 overflow-y-auto p-1"
                >
                  {slashProjectMatch.projects.length === 0 ? (
                    <div className="px-2.5 py-2 text-xs text-muted-foreground">
                      {(projects ?? []).length === 0
                        ? t("captain:projectTarget.pickerEmptyNone")
                        : t("captain:projectTarget.pickerEmpty")}
                    </div>
                  ) : (
                    slashProjectMatch.projects.map((project, idx) => {
                      const isSelected = idx === selectedSlashIndex;
                      const accentColor = project.accent_color?.trim() || null;
                      const activeWsCount =
                        activeWorkstreamCountByProjectId.get(project.id) ?? 0;
                      const dirLabel = project.working_dir?.trim() || "";
                      return (
                        <button
                          key={project.id}
                          ref={(el) => {
                            slashItemRefs.current[idx] = el;
                          }}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={isSelected}
                          data-testid={`slash-project-option-${project.id}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setSelectedSlashIndex(idx)}
                          onClick={() => selectSlashProject(project)}
                          className={cn(
                            "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors min-w-0",
                            isSelected
                              ? "bg-accent text-accent-foreground"
                              : "hover:bg-accent/60",
                          )}
                        >
                          <div className="min-w-0 flex items-center gap-2 flex-1">
                            <span
                              data-testid={`slash-project-accent-${project.id}`}
                              aria-hidden="true"
                              className="h-2.5 w-2.5 rounded-full shrink-0 bg-warning"
                              style={
                                accentColor
                                  ? { backgroundColor: accentColor }
                                  : undefined
                              }
                            />
                            <div className="min-w-0 flex flex-col flex-1">
                              <span className="font-medium truncate">
                                {project.name}
                              </span>
                              {dirLabel && (
                                <span
                                  title={dirLabel}
                                  className="text-[10px] font-mono text-muted-foreground truncate"
                                >
                                  {dirLabel}
                                </span>
                              )}
                            </div>
                          </div>
                          {activeWsCount > 0 && (
                            <span
                              data-testid={`slash-project-active-count-${project.id}`}
                              className="px-1.5 py-0.5 rounded bg-info/15 text-info text-[10px] font-semibold whitespace-nowrap shrink-0"
                            >
                              {t("captain:projectTarget.activeWorkstreams", {
                                count: activeWsCount,
                              })}
                            </span>
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between">
                  <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Slash Commands
                  </span>
                  <span className="text-[10px] font-mono text-muted-foreground">
                    ({matchingSlashCommands.length})
                  </span>
                </div>
                <div
                  role="listbox"
                  aria-label="Slash commands"
                  className="max-h-56 overflow-y-auto p-1"
                >
                  {matchingSlashCommands.map((cmd, idx) => {
                    const isSelected = idx === selectedSlashIndex;
                    return (
                      <button
                        key={cmd.name}
                        ref={(el) => {
                          slashItemRefs.current[idx] = el;
                        }}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={isSelected}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setSelectedSlashIndex(idx)}
                        onClick={() => selectSlashCommand(cmd)}
                        className={cn(
                          "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                          isSelected
                            ? "bg-accent text-accent-foreground"
                            : "hover:bg-accent/60",
                        )}
                      >
                        <span className="font-mono font-medium flex items-center gap-1.5 whitespace-nowrap shrink-0">
                          /{cmd.name}
                          {cmd.source === "config" && (
                            <span className="px-1 py-0.5 rounded bg-success/15 text-success text-[9px] font-sans font-semibold">
                              Config
                            </span>
                          )}
                          {cmd.source === "helix" && (
                            <span className="px-1 py-0.5 rounded bg-primary/15 text-primary text-[9px] font-sans font-semibold">
                              Helix
                            </span>
                          )}
                          {cmd.source === "agent" && (
                            <span className="px-1 py-0.5 rounded bg-muted text-muted-foreground text-[9px] font-sans font-semibold">
                              Agent
                            </span>
                          )}
                          {cmd.source === "skill" && (
                            <span className="px-1 py-0.5 rounded bg-loop/15 text-loop text-[9px] font-sans font-semibold">
                              Skill
                            </span>
                          )}
                        </span>
                        {cmd.description && (
                          <span className="text-[11px] text-muted-foreground truncate">
                            {cmd.description}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}

        {isWorkstreamOpen && activeWorkstreamToken && (
          <div className="absolute bottom-full left-3 right-3 mb-1.5 rounded-lg border border-border bg-card text-card-foreground shadow-lg z-50 overflow-hidden flex flex-col">
            <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                <Hash className="h-3 w-3 text-agent" />
                {t("captain:workstreamRefs.pickerTitle")}
              </span>
              <span className="text-[10px] text-muted-foreground truncate">
                {t("captain:workstreamRefs.pickerHint")} ({matchingWorkstreams.length})
              </span>
            </div>
            <div
              role="listbox"
              data-testid="hash-workstream-picker"
              aria-label={t("captain:workstreamRefs.pickerAriaLabel")}
              className="max-h-56 overflow-y-auto p-1"
            >
              {matchingWorkstreams.length === 0 ? (
                <div className="px-2.5 py-2 text-xs text-muted-foreground">
                  {activeWorkstreamToken.query.trim()
                    ? t("captain:workstreamRefs.pickerEmpty")
                    : t("captain:workstreamRefs.pickerEmptyActive")}
                </div>
              ) : (
                matchingWorkstreams.map((ws, idx) => {
                  const isSelected = idx === selectedWorkstreamIndex;
                  const wsState: WorkstreamPickerState =
                    resolveWorkstreamPickerState(ws);
                  const isArchived = Boolean(ws.dismissedAt);
                  const WsIcon = ws.isProjectCaptain ? Compass : GitFork;
                  return (
                    <button
                      key={ws.sessionId}
                      ref={(el) => {
                        workstreamItemRefs.current[idx] = el;
                      }}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={isSelected}
                      data-testid={`workstream-picker-option-${ws.sessionId}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => setSelectedWorkstreamIndex(idx)}
                      onClick={() => selectWorkstreamFromHash(ws)}
                      className={cn(
                        "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                        isSelected
                          ? "bg-accent text-accent-foreground"
                          : "hover:bg-accent/60",
                      )}
                    >
                      <div className="min-w-0 flex items-center gap-1.5">
                        <WsIcon className="h-3.5 w-3.5 text-agent shrink-0" />
                        <span className="font-medium truncate">{ws.title}</span>
                        {ws.projectName && (
                          <span className="text-[10px] text-muted-foreground truncate max-w-[110px]">
                            {ws.projectName}
                          </span>
                        )}
                        {ws.worktreeBranch && (
                          <span className="hidden sm:inline-flex items-center gap-0.5 text-[10px] font-mono text-muted-foreground truncate max-w-[120px]">
                            <GitBranch className="h-2.5 w-2.5 shrink-0" />
                            <span className="truncate">
                              {ws.worktreeBranch}
                            </span>
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {isArchived && (
                          <span
                            data-testid={`workstream-picker-archived-${ws.sessionId}`}
                            className="px-1.5 py-0.5 rounded bg-muted text-muted-foreground border border-border/70 text-[9px] font-semibold"
                          >
                            {t("captain:workstreamRefs.pickerArchivedBadge")}
                          </span>
                        )}
                        <span
                          className={cn(
                            "px-1.5 py-0.5 rounded text-[9px] font-semibold capitalize",
                            wsState === "needs_you" || wsState === "queued"
                              ? "bg-warning/15 text-warning"
                              : wsState === "failed"
                                ? "bg-danger/15 text-danger"
                                : wsState === "running"
                                  ? "bg-info/15 text-info"
                                  : wsState === "ready" || wsState === "merged"
                                    ? "bg-success/15 text-success"
                                    : "bg-muted text-muted-foreground",
                          )}
                        >
                          {wsState.replace("_", " ")}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        <div ref={composerMenuRef}>
        {!isCaptainSession && captainWakeups.length > 0 && (
          <SessionWakeupBar
            wakeups={captainWakeups}
            onCancel={handleCancelCaptainWakeup}
            compact={isInactiveTile}
          />
        )}
        {isReadOnlyChildSession ? (
          <div
            data-testid="readonly-child-session-footer"
            className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground min-w-0"
          >
            <span className="inline-flex items-start gap-1.5 min-w-0 max-w-full">
              <Users
                className="h-3.5 w-3.5 shrink-0 text-loop mt-0.5"
                aria-hidden="true"
              />
              <span
                className="min-w-0 break-words flex flex-col sm:inline"
                title={readOnlyChildFooterTooltip}
              >
                <span className="min-w-0 break-words">
                  Read-only subtask output — control this run from the{" "}
                  {onOpenSession && session.parent_session_id ? (
                    <button
                      type="button"
                      onClick={() => onOpenSession(session.parent_session_id!)}
                      className="underline decoration-dotted underline-offset-2 text-foreground/90 hover:text-loop transition-colors cursor-pointer"
                    >
                      parent session
                    </button>
                  ) : (
                    "parent session"
                  )}
                  {!readOnlyChildAgentName &&
                  !readOnlyChildModel &&
                  !readOnlyChildThinking
                    ? "."
                    : null}
                </span>
                {readOnlyChildFooterMetaItems.length > 0 ? (
                  <span
                    data-testid="readonly-child-session-footer-meta-mobile"
                    className="sm:hidden mt-0.5 block text-muted-foreground"
                  >
                    {readOnlyChildFooterMetaItems.join(" · ")}
                  </span>
                ) : null}
                {readOnlyChildAgentName ? (
                  <span className="hidden sm:inline">
                    {t("teamwork:readOnlyFooter.agent", {
                      name: readOnlyChildAgentName,
                    })}
                  </span>
                ) : null}
                {readOnlyChildModel ? (
                  <span className="hidden sm:inline">
                    {t("teamwork:readOnlyFooter.model", {
                      name: readOnlyChildModel,
                    })}
                  </span>
                ) : null}
                {readOnlyChildThinking ? (
                  <span className="hidden sm:inline">
                    {t("teamwork:readOnlyFooter.thinking", {
                      level: readOnlyChildThinking,
                    })}
                  </span>
                ) : null}
              </span>
            </span>
          </div>
        ) : (
        <>
        {isSwitchingContext && (
          <div
            role="status"
            data-testid="switching-context-banner"
            className="mb-1.5 flex items-center gap-2 rounded-lg border border-primary/30 bg-primary/10 px-3 py-1.5 text-xs text-primary"
          >
            <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
            <span className="truncate">
              {switchingContextLabel ?? "Switching context…"}
            </span>
          </div>
        )}
        {!isSwitchingContext &&
          pendingContextMode &&
          !dismissedPendingNotice &&
          !isInactiveTile && (
            <div
              role="status"
              data-testid="pending-context-indicator"
              className="mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground"
            >
              <span className="inline-flex items-center gap-1.5 min-w-0">
                <ArrowRightLeft
                  className="h-3 w-3 shrink-0 text-primary"
                  aria-hidden="true"
                />
                <span className="truncate">
                  {formatPendingContextNotice(pendingContextMode)}
                </span>
              </span>
              <button
                type="button"
                aria-label="Dismiss pending context notice"
                onClick={() => setDismissedPendingNotice(true)}
                className="h-4 w-4 inline-flex items-center justify-center rounded hover:bg-accent hover:text-foreground shrink-0"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}
        {contextTransferNotice && !isInactiveTile && (
          <div
            role="status"
            data-testid="context-transfer-notice"
            className="mb-1.5 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                {contextTransferNotice.summaryDegraded && (
                  <div
                    data-testid="context-transfer-degraded-notice"
                    className="flex items-start gap-1.5"
                  >
                    <AlertTriangle
                      className="h-3.5 w-3.5 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <span className="min-w-0">
                      <span className="font-medium">
                        {t("modals:contextTransfer.degraded.notice")}
                      </span>
                      <span className="block text-[11px] opacity-80 leading-relaxed">
                        {t("modals:contextTransfer.degraded.description")}
                      </span>
                    </span>
                  </div>
                )}
                {resolveContextTransferReplayNotice(contextTransferNotice) && (
                  <div
                    data-testid="context-transfer-replay-notice"
                    className="flex items-start gap-1.5"
                  >
                    <ArrowRightLeft
                      className="h-3.5 w-3.5 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <span>
                      {resolveContextTransferReplayNotice(contextTransferNotice)}
                    </span>
                  </div>
                )}
              </div>
              <button
                type="button"
                aria-label={t("modals:contextTransfer.notice.dismissAria")}
                onClick={() => setContextTransferNotice(null)}
                className="h-4 w-4 inline-flex items-center justify-center rounded hover:bg-accent hover:text-foreground shrink-0"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          </div>
        )}
        <PendingMessagesBar
          messages={pendingQueue.items}
          paused={pendingQueue.paused}
          priorityId={pendingQueue.priorityId}
          syncingIds={syncingPendingIds}
          compact={isInactiveTile}
          isBusy={isLoading}
          error={pendingCancelError}
          statusHint={
            isCaptainReviewingWakeup
              ? t("composer.queuedAfterCaptainReview")
              : isCaptainSession && isLoading
                ? t("composer.queuedCaptainNext")
                : undefined
          }
          onDismissError={() => setPendingCancelError(null)}
          onSendNow={(id) => void handleSendNow(id)}
          onRemove={handleRemovePending}
        />
        {showDockedWorkingBar && (
          <WorkingStatusBar
            isCaptainSession={isCaptainSession}
            startedAt={turnStartedAt}
            liveState={captainLiveState}
            displayedActivityPhase={displayedActivityPhase}
            seed={captainPhraseSeed}
            isStopping={isStopping}
            stopShortcut={activeSettings.workspaceShortcuts.stopTurn}
            compact={isInactiveTile}
            onStop={handleStop}
          />
        )}
        <SessionComposer
          textareaRef={composerInputRef}
          fileInputRef={fileInputRef}
          input={input}
          placeholder={
            isInactiveTile
              ? isLoading
                ? t("composer.placeholderWorking")
                : t("composer.placeholderReplyTo", { title })
              : isWorkflowActiveChipVisible && selectedWorkflow
                ? selectedWorkflowPrimaryInput
                  ? selectedWorkflowPrimaryInput.spec.placeholder ||
                    selectedWorkflowPrimaryInput.spec.label ||
                    t("workflows:composer.primaryPlaceholder", {
                      name: selectedWorkflow.name,
                    })
                  : t("workflows:composer.optionalPromptPlaceholder", {
                      name: selectedWorkflow.name,
                    })
              : activeTeamworkRun &&
                  (activeTeamworkRun.status === "running" ||
                    activeTeamworkRun.status === "paused" ||
                    activeTeamworkRun.status === "failed")
                ? t("composer.placeholderTeamworkOrchestrator")
                : activeTeamworkRun &&
                    (activeTeamworkRun.status === "planning" ||
                      activeTeamworkRun.status === "synthesizing")
                  ? t("composer.placeholderTeamworkNote")
                : isCaptainReviewingWakeup
                  ? t("composer.placeholderCaptainReviewing")
                : isCaptainSession && isLoading
                  ? t("composer.placeholderCaptainWorkingQueue")
                : isLoading && onBtwQuestion
                  ? agentHasBtw
                    ? t("composer.placeholderWorkingHelixBtw")
                    : t("composer.placeholderWorkingBtw")
                  : isLoading
                    ? t("composer.placeholderWorkingQueue")
                  : isCaptainSession && attachedWorkstreams.length > 0
                    ? attachedWorkstreams.length === 1
                      ? t("composer.placeholderCaptainWorkstreamRef")
                      : t("composer.placeholderCaptainWorkstreamRefs")
                  : isProjectTargetChipVisible && targetedProject
                    ? t("composer.placeholderCaptainProjectTarget", {
                        project: targetedProject.name,
                      })
                  : isCaptainSession && teamworkEnabled
                    ? t("composer.placeholderCaptainTeamwork")
                  : teamworkEnabled
                    ? activeTeamworkRun
                      ? t("composer.placeholderTeamworkFollowUp")
                      : t("composer.placeholderTeamworkTask")
                    : activeTeamworkRun
                      ? t("composer.placeholderAfterTeamwork")
                      : t("composer.placeholder")
          }
          onInputChange={(next, selStart) => {
            resetPromptHistoryNavigation();
            setInput(next);
            setComposerCursor(selStart);
            if (next.trim().length > 0) {
              onDraftActivity?.();
            }
            setMentionDismissed(false);
            setSlashDismissed(false);
            setMacroDismissed(false);
            setSkillDismissed(false);
            setWorkstreamDismissed(false);
          }}
          onCursorChange={setComposerCursor}
          onKeyDown={handleComposerKeyDown}
          onFocus={() => {
            if (isMobileViewport && !isInactiveTile) {
              setIsMobileComposerExpanded(true);
            }
          }}
          onClearInput={handleClearComposerText}
          onSubmit={() => {
            void send();
          }}
          disableClear={isConnectingAgent}
          primaryFieldLabel={
            isWorkflowActiveChipVisible &&
            selectedWorkflow &&
            selectedWorkflowPrimaryInput
              ? formatWorkflowInputLabel(
                  selectedWorkflowPrimaryInput.spec.label?.trim() ||
                    selectedWorkflowPrimaryInput.key.replace(/_/g, " "),
                ) || selectedWorkflowPrimaryInput.key
              : null
          }
          primaryFieldRequired={Boolean(
            selectedWorkflowPrimaryInput?.spec.required,
          )}
          isInactiveTile={isInactiveTile}
          isMobileCompactComposer={isMobileCompactComposer}
          isDraggingFiles={isDraggingFiles}
          onContainerClick={() => {
            if (isMobileViewport && !isInactiveTile) {
              setIsMobileComposerExpanded(true);
            }
          }}
          hideMcp={!showFullControls || isPlanningDrawer || isPlanningSession}
          hideTeamwork={
            (!showFullControls && !isCaptainSession) ||
            isPlanningDrawer ||
            isPlanningSession
          }
          attachments={attachments}
          supportsImages={supportsImages}
          onAttachFiles={(files) => {
            void handleAttachFiles(files);
          }}
          onRemoveAttachment={(idx) =>
            setAttachments((prev) => prev.filter((_, i) => i !== idx))
          }
          onPreviewAttachment={(att, label) => {
            void resolveAttachmentSrc(att, "full").then((fullSrc) => {
              if (fullSrc) {
                setPreviewImage({ src: fullSrc, alt: label });
              }
            });
          }}
          attachedSlashCommand={attachedSlashCommand}
          onRemoveSlashCommand={() => setAttachedSlashCommand(null)}
          attachedSkill={attachedSkill}
          onRemoveSkill={() => setAttachedSkill(null)}
          attachedMacros={attachedMacros}
          onRemoveMacro={(macroId) =>
            setAttachedMacros((prev) => prev.filter((m) => m.id !== macroId))
          }
          isMacroOpen={isMacroOpen}
          matchingMacros={matchingMacros}
          selectedMacroIndex={selectedMacroIndex}
          macroItemRefs={macroItemRefs}
          onSelectMacro={selectMacroItem}
          onHoverMacroIndex={setSelectedMacroIndex}
          isSkillOpen={isSkillOpen}
          matchingSkills={matchingSkills}
          selectedSkillIndex={selectedSkillIndex}
          skillItemRefs={skillItemRefs}
          onSelectSkill={selectSkillItem}
          onHoverSkillIndex={setSelectedSkillIndex}
          isMentionOpen={isMentionOpen}
          displayedFiles={displayedFiles}
          fileSearchFilter={fileSearchFilter}
          onFileSearchFilterChange={setFileSearchFilter}
          onMentionKeyDown={handleMentionKeyDown}
          selectedFileIndex={selectedFileIndex}
          fileItemRefs={fileItemRefs}
          onSelectMentionFile={selectMentionFile}
          onHoverMentionIndex={setSelectedFileIndex}
          voiceSupported={voiceSupported}
          voiceSessionId={session.id}
          voiceLiveStreaming={Boolean(activeSettings.voiceLiveStreaming)}
          voiceInputRef={voiceInputRef}
          voiceState={voiceState}
          showLiveTranscriptPreview={showLiveTranscriptPreview}
          onVoiceTranscript={handleVoiceTranscript}
          onVoiceNotice={handleVoiceNotice}
          onVoiceStateChange={setVoiceState}
          modelPickerProps={{
            agents: agentConnections,
            isCaptainSession,
            selectedAgentId: activeWorkerNode
              ? selectedRemoteAgentId
              : (selectedAgentId ?? ""),
            isConnectingAgent: activeWorkerNode
              ? isLoadingRemoteConfigOptions
              : isConnectingAgent,
            configOptions: activeWorkerNode
              ? remoteConfigOptions
              : configOptions,
            workerNodeName: activeWorkerNode?.name ?? null,
            remoteAgents: activeWorkerNode ? remoteWorkerAgents : undefined,
            isLoadingRemoteAgents: activeWorkerNode
              ? isLoadingRemoteAgents
              : false,
            remoteProbeError:
              activeWorkerNode && selectedRemoteAgentId && remoteConfigProbeError
                ? t("remoteWorker.modelsLoadFailed", {
                    worker: activeWorkerNode.name || "Remote worker",
                  })
                : null,
            remoteProbeRetryLabel: t("remoteWorker.retry"),
            onRetryRemoteProbe: () => {
              setRemoteConfigProbeError(null);
              setRemoteConfigProbeTrigger((value) => value + 1);
            },
            disabled: isLoading || isSwitchingContext,
            dimmed: !isCaptainSession && teamworkEnabled,
            roleBadge:
              isCaptainSession && activeCaptainDispatchOverride
                ? t("captain:dispatchTarget.captainBrainTag")
                : null,
            align: "right",
            open:
              openMenu === "model-picker" ||
              (activeWorkerNode ? remoteConfigOptions : configOptions).some(
                (o) => o.id === openMenu,
              ),
            onOpenChange: (nextOpen) => {
              setOpenMenu(nextOpen ? "model-picker" : null);
              if (!nextOpen) {
                window.requestAnimationFrame(() =>
                  composerInputRef.current?.focus(),
                );
              }
            },
            shortcutHint: formatShortcutForDisplay(
              activeSettings.workspaceShortcuts.openModelPicker,
            ),
            effortShortcutHint: (() => {
              const dec = formatShortcutForDisplay(
                activeSettings.workspaceShortcuts.decreaseEffort,
              );
              const inc = formatShortcutForDisplay(
                activeSettings.workspaceShortcuts.increaseEffort,
              );
              if (dec && inc) return `${dec} / ${inc}`;
              return dec || inc || null;
            })(),
            onSelectAgent: (id) => {
              if (activeWorkerNode) {
                setHasExplicitRemoteAgentChoice(true);
                setSelectedRemoteAgentId(id);
                setRemoteConfigProbeError(null);
                setRemoteConfigProbeTrigger((value) => value + 1);
                if (!id) {
                  setRemoteConfigOptions([]);
                }
              } else {
                void pickAgent(id);
              }
              window.requestAnimationFrame(() =>
                composerInputRef.current?.focus(),
              );
            },
            onChangeConfigOption: (configId, value) => {
              const currentOpts = activeWorkerNode
                ? remoteConfigOptions
                : configOptions;
              const matchedOpt = currentOpts.find((o) => o.id === configId);
              if (
                configId.toLowerCase() === "model" ||
                matchedOpt?.category?.toLowerCase() === "model"
              ) {
                setLiveFallbackState(null);
                setFallbackToast(null);
              }
              if (activeWorkerNode) {
                void applyRemoteConfigOption(configId, value);
              } else {
                void changeConfigOption(configId, value);
              }
              window.requestAnimationFrame(() =>
                composerInputRef.current?.focus(),
              );
            },
            onSwitchModelWithHandoff:
              !activeWorkerNode &&
              selectedAgentId &&
              conversationStats.messageCount > 0
                ? handleSwitchModelWithHandoff
                : undefined,
            onManageAgents: () => {
              setOpenMenu(null);
              if (onOpenAgents) {
                onOpenAgents();
              } else {
                setShowAgents(true);
              }
            },
            telemetryTooltip: isSimpleMode
              ? (() => {
                  const turns =
                    typeof sessionStats.turns === "number" &&
                    Number.isFinite(sessionStats.turns)
                      ? sessionStats.turns
                      : 0;
                  const steps =
                    typeof sessionStats.steps === "number" &&
                    Number.isFinite(sessionStats.steps)
                      ? sessionStats.steps
                      : 0;
                  const totalTokens =
                    typeof sessionStats.totalTokens === "number" &&
                    Number.isFinite(sessionStats.totalTokens)
                      ? sessionStats.totalTokens
                      : 0;
                  const hasStats =
                    turns > 0 ||
                    steps > 0 ||
                    totalTokens > 0 ||
                    sessionStats.contextSize !== null;
                  if (!hasStats) return null;
                  const derived = computeDerivedStats(sessionStats);
                  const parts: string[] = [];
                  if (turns > 0 || steps > 0) {
                    parts.push(
                      `${t("telemetry.turns", { count: turns })} ${t("telemetry.steps", { count: steps })}`,
                    );
                  }
                  if (totalTokens > 0) {
                    parts.push(
                      t("telemetry.tokensCompact", {
                        tokens: formatCompactTokens(totalTokens),
                      }),
                    );
                  }
                  if (derived.cacheSharePercent !== null) {
                    parts.push(
                      t("telemetry.cacheSharePercent", {
                        pct: derived.cacheSharePercent,
                      }),
                    );
                  }
                  if (derived.contextPercent !== null) {
                    parts.push(
                      t("telemetry.contextPercent", {
                        pct: derived.contextPercent,
                      }),
                    );
                  }
                  return parts.length > 0 ? parts.join(" · ") : null;
                })()
              : undefined,
          }}
          topSlot={
            <>
              {showFullControls &&
                effectiveWorkerNodeId &&
                !isInactiveTile &&
                !isMobileCompactComposer && (
                  <div
                    data-testid="composer-remote-worker-banner"
                    className={cn(
                      "flex items-center justify-between gap-2 px-3 py-1.5 border-b text-[11px] rounded-t-xl",
                      getWorkerKindStyle(activeWorkerNode?.kind).banner,
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => setWorkerPillOpenToken((t) => t + 1)}
                      className="flex items-center gap-1.5 min-w-0 text-left hover:underline cursor-pointer"
                      title="View remote worker details or hand off"
                    >
                      <span
                        className={cn(
                          "h-1.5 w-1.5 rounded-full shrink-0",
                          workerReachability === "online"
                            ? "bg-success"
                            : workerReachability === "offline"
                              ? "bg-danger"
                              : "bg-warning animate-pulse",
                        )}
                      />
                      <Server className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="font-medium truncate">
                        Connected to {activeWorkerNode?.name ?? "Remote worker"}
                      </span>
                      {(session.remote_working_dir || pendingRemoteWorkingDir) && (
                        <span
                          className="font-mono text-[10px] opacity-85 truncate"
                          title={
                            session.remote_working_dir ??
                            pendingRemoteWorkingDir ??
                            undefined
                          }
                        >
                          · {session.remote_working_dir ?? pendingRemoteWorkingDir}
                        </span>
                      )}
                    </button>
                    <span className="text-[10px] opacity-80 shrink-0 hidden sm:inline">
                      {getWorkerKindLabel(activeWorkerNode?.kind)}
                      {(session.remote_sync_mode || pendingRemoteSyncMode) &&
                        ` · ${formatRemoteSyncModeLabel(session.remote_sync_mode ?? pendingRemoteSyncMode)}`}
                    </span>
                  </div>
                )}
              {showFullControls &&
                isMessagesReady &&
                displayMessages.length === 0 &&
                sessionOptimisticMessages.length === 0 &&
                !isInactiveTile &&
                !isMobileCompactComposer &&
                onChangeSessionProject &&
                projects && (
                  <NewChatContextBar
                    projects={projects}
                    selectedProjectId={session.project_id}
                    onSelectProject={handleSelectNewChatProject}
                    onRequestCreateProject={onRequestCreateProject}
                    gitBranches={projectGitBranches}
                    loadingBranches={loadingProjectBranches}
                    useWorktree={pendingWorktree || Boolean(session.worktree_branch)}
                    onSelectBranch={handleSelectNewChatBranch}
                    onSelectWorktree={() => {
                      setBranchSwitchError(null);
                      hasManualWorktreeChoiceRef.current = true;
                      setPendingWorktree(true);
                    }}
                    branchError={branchSwitchError}
                    onClearBranchError={() => setBranchSwitchError(null)}
                    disabled={isLoading || isCreatingWorktree}
                    switchingProject={switchingProject}
                    switchingBranch={switchingBranch}
                    workerNodes={workerNodes}
                    selectedWorkerNodeId={selectedWorkerNodeId}
                    onSelectWorkerNode={(nextNodeId) => {
                      setSelectedWorkerNodeId(nextNodeId);
                      setPendingRemoteWorkingDir(null);
                      setPendingRemoteSyncMode(null);
                      setSelectedRemoteAgentId("");
                      setHasExplicitRemoteAgentChoice(false);
                      setRemoteConfigOptions([]);
                      setRemoteConfigProbeError(null);
                    }}
                    workerLocked={messages.length > 0}
                    projectNodeMappings={projectNodeMappings}
                    remoteWorkingDir={pendingRemoteWorkingDir}
                    remoteSyncMode={pendingRemoteSyncMode}
                    onSelectRemoteExistingPath={(path, saved) => {
                      setPendingRemoteWorkingDir(path);
                      setPendingRemoteSyncMode("existing_path");
                      if (saved) {
                        setProjectNodeMappings((prev) => [
                          saved,
                          ...prev.filter((m) => m.id !== saved.id),
                        ]);
                      }
                    }}
                    onSelectRemoteSyncMode={(mode) => {
                      setPendingRemoteSyncMode(mode);
                      if (mode === "git_bundle") {
                        setPendingRemoteWorkingDir(null);
                      }
                    }}
                    loadingWorker={isLoadingRemoteAgents}
                  />
                )}
              {(browserComments.length > 0 || diffComments.length > 0) && (
                <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5">
                  {browserComments.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          setViewingComments({
                            comments: browserComments,
                            editable: true,
                          })
                        }
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-transparent hover:bg-info/15 text-info/90 hover:text-info text-xs font-medium transition-colors"
                      >
                        <MessageSquare className="h-3 w-3 shrink-0" />
                        <span>
                          {browserComments.length === 1
                            ? "1 Comment"
                            : `${browserComments.length} Comments`}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label="Clear browser comments"
                        onClick={() => setBrowserComments([])}
                        className="p-0.5 rounded text-muted-foreground hover:text-foreground"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </>
                  )}
                  {diffComments.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          setViewingDiffComments({
                            comments: diffComments,
                            editable: true,
                          })
                        }
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-transparent hover:bg-info/15 text-info/90 hover:text-info text-xs font-medium transition-colors"
                      >
                        <FileDiff className="h-3 w-3 shrink-0" />
                        <span>
                          {diffComments.length === 1
                            ? "1 Diff Note"
                            : `${diffComments.length} Diff Notes`}
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label="Clear diff notes"
                        onClick={() => setDiffComments([])}
                        className="p-0.5 rounded text-muted-foreground hover:text-foreground"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </>
                  )}
                </div>
              )}
              {(fallbackToast ||
                effectiveFallbackState ||
                effectiveFallbackSkipped ||
                sessionFallbackDisabled) &&
                !isInactiveTile &&
                !isMobileCompactComposer && (
                  <div className="flex flex-wrap items-center gap-1.5 px-2.5 sm:px-3 pt-2">
                    {fallbackToast && (
                      <div
                        role="status"
                        data-testid="session-fallback-toast"
                        className="flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-0.5 text-[11px] text-warning max-w-full"
                      >
                        <span className="truncate">
                          {t("chat:fallback.switchedToast", {
                            model: fallbackToast.activeModel,
                            reason: formatFallbackReason(fallbackToast.reason),
                          })}
                        </span>
                        <button
                          type="button"
                          onClick={() => setFallbackToast(null)}
                          aria-label={t("actions.close")}
                          className="shrink-0 opacity-70 hover:opacity-100 cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                    {effectiveFallbackState && (
                      <span
                        data-testid="session-fallback-indicator"
                        title={
                          effectiveFallbackState.originalModel
                            ? t("chat:fallback.indicatorTooltipWithOriginal", {
                                original: effectiveFallbackState.originalModel,
                                model: effectiveFallbackState.activeModel,
                                reason: formatFallbackReason(
                                  effectiveFallbackState.reason,
                                ),
                              })
                            : t("chat:fallback.indicatorTooltip", {
                                model: effectiveFallbackState.activeModel,
                                reason: formatFallbackReason(
                                  effectiveFallbackState.reason,
                                ),
                              })
                        }
                        className="inline-flex items-center gap-1 rounded-full border border-warning/35 bg-warning/10 px-2 py-0.5 text-[11px] font-medium text-warning shrink-0 max-w-full"
                      >
                        <span className="truncate">
                          {t("chat:fallback.indicatorChip", {
                            model: effectiveFallbackState.activeModel,
                            reason: formatFallbackReason(
                              effectiveFallbackState.reason,
                            ),
                          })}
                        </span>
                      </span>
                    )}
                    {effectiveFallbackSkipped && (
                      <span
                        role="status"
                        data-testid="session-fallback-skipped"
                        title={
                          effectiveFallbackSkipped.detail
                            ? t(
                                "chat:fallback.skippedTooltipWithDetail",
                                {
                                  reason: formatFallbackSkipReason(
                                    effectiveFallbackSkipped.reason,
                                  ),
                                  detail: effectiveFallbackSkipped.detail,
                                },
                              )
                            : t("chat:fallback.skippedTooltip", {
                                reason: formatFallbackSkipReason(
                                  effectiveFallbackSkipped.reason,
                                ),
                              })
                        }
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0 max-w-full"
                      >
                        <span className="truncate">
                          {effectiveFallbackSkipped.detail
                            ? t("chat:fallback.skippedChipWithDetail", {
                                reason: formatFallbackSkipReason(
                                  effectiveFallbackSkipped.reason,
                                ),
                                detail: effectiveFallbackSkipped.detail,
                              })
                            : t("chat:fallback.skippedChip", {
                                reason: formatFallbackSkipReason(
                                  effectiveFallbackSkipped.reason,
                                ),
                              })}
                        </span>
                      </span>
                    )}
                    {sessionFallbackDisabled &&
                      effectiveFallbackSkipped?.reason !==
                        "session_fallback_disabled" && (
                        <span
                          data-testid="session-fallback-disabled"
                          title={t("chat:fallback.disabledTooltip")}
                          className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground shrink-0 max-w-full"
                        >
                          <span className="truncate">
                            {t("chat:fallback.disabledChip")}
                          </span>
                        </span>
                      )}
                  </div>
                )}
            </>
          }
          activeModifiersSlot={
            hasActiveComposerModifier ? (
              <>
                {isWorkflowActiveChipVisible && selectedWorkflow && (
                  <WorkflowActiveChip
                    workflow={selectedWorkflow}
                    menuOpen={openMenu === "teamwork"}
                    compact={isMobileViewport}
                    disabled={
                      isCaptainDispatchIncompatibleWithTeamwork ||
                      isLaunchingWorkflow
                    }
                    onConfigure={() =>
                      setOpenMenu((prev) =>
                        prev === "teamwork" ? null : "teamwork",
                      )
                    }
                    onClear={() => {
                      setOpenMenu((prev) => (prev === "teamwork" ? null : prev));
                      clearSelectedWorkflow();
                    }}
                  />
                )}
                {isProjectTargetChipVisible && targetedProject && (
                  <CaptainProjectTargetChip
                    project={targetedProject}
                    persistence={captainDispatchTarget.persistence}
                    disabled={isSwitchingContext}
                    onTogglePersistence={() =>
                      handleCaptainDispatchTargetChange({
                        ...captainDispatchTarget,
                        persistence:
                          captainDispatchTarget.persistence === "pinned"
                            ? "once"
                            : "pinned",
                      })
                    }
                    onClear={() => {
                      handleCaptainDispatchTargetChange({
                        ...captainDispatchTarget,
                        projectId: null,
                      });
                    }}
                  />
                )}
                {captainDispatchSummary && (
                  <CaptainDispatchTargetChip
                    summary={captainDispatchSummary.summary}
                    tone={captainDispatchSummary.tone}
                    persistence={captainDispatchTarget.persistence}
                    open={openMenu === "dispatch-target"}
                    disabled={isSwitchingContext}
                    onOpenEdit={() =>
                      setOpenMenu((prev) =>
                        prev === "dispatch-target" ? null : "dispatch-target",
                      )
                    }
                    onReset={() => {
                      handleCaptainDispatchTargetChange(
                        isProjectTargetChipVisible
                          ? createDefaultDispatchTargetDraft({
                              projectId: captainDispatchTarget.projectId,
                              persistence: captainDispatchTarget.persistence,
                            })
                          : createDefaultDispatchTargetDraft(),
                      );
                      setOpenMenu((prev) =>
                        prev === "dispatch-target" ? null : prev,
                      );
                    }}
                  />
                )}
                {isTeamworkActiveChipVisible && (
                  <TeamworkActiveChip
                    config={teamworkConfig}
                    presets={teamPresets}
                    menuOpen={openMenu === "teamwork"}
                    disabled={isCaptainDispatchIncompatibleWithTeamwork}
                    onConfigure={() =>
                      setOpenMenu((prev) =>
                        prev === "teamwork" ? null : "teamwork",
                      )
                    }
                    onDisable={() => {
                      setOpenMenu((prev) =>
                        prev === "teamwork" ? null : prev,
                      );
                      setTeamworkEnabled(false);
                      setTeamPresetModalState(null);
                      if (!isCaptainSession) {
                        setTeamworkCanvasTab("chat");
                      }
                    }}
                  />
                )}
              </>
            ) : undefined
          }
          workflowLaunchSlot={
            isWorkflowActiveChipVisible && selectedWorkflow ? (
              <>
              <WorkflowLaunchBar
                ref={workflowLaunchBarRef}
                workflow={selectedWorkflow}
                values={workflowInputs}
                onChangeValue={handleWorkflowInputChange}
                missingKeys={
                  showWorkflowValidation
                    ? (activeWorkflowValidation?.missingKeys ??
                      workflowMissingKeys)
                    : undefined
                }
                showValidationErrors={showWorkflowValidation}
                presets={teamPresets}
                presetOverrideId={workflowPresetOverrideId}
                onChangePresetOverride={(nextPresetId) => {
                  setWorkflowPresetOverrideId(nextPresetId);
                  setWorkflowPreflight((prev) =>
                    prev === null ? prev : null,
                  );
                }}
                primaryInput={
                  selectedWorkflowPrimaryInput
                    ? {
                        label:
                          formatWorkflowInputLabel(
                            selectedWorkflowPrimaryInput.spec.label?.trim() ||
                              selectedWorkflowPrimaryInput.key.replace(
                                /_/g,
                                " ",
                              ),
                          ) || selectedWorkflowPrimaryInput.key,
                        value: input,
                        placeholder:
                          selectedWorkflowPrimaryInput.spec.placeholder ||
                          t("workflows:composer.primaryPlaceholder", {
                            name: selectedWorkflow.name,
                          }),
                        required: Boolean(
                          selectedWorkflowPrimaryInput.spec.required,
                        ),
                        missing:
                          showWorkflowValidation &&
                          Boolean(activeWorkflowValidation?.missingPrimary),
                        testId: "workflow-primary-input",
                        onChange: handleWorkflowPrimaryInputChange,
                      }
                    : null
                }
                presetUnavailableReasons={workflowPresetUnavailableReasons}
                validationMessage={workflowValidationMessage}
                preflight={
                  workflowPreflight
                    ? {
                        preview: workflowPreflight.preview,
                        confirmedFallback: workflowPreflight.confirmedFallback,
                        onConfirmedFallbackChange: (checked) =>
                          setWorkflowPreflight((prev) =>
                            prev && prev.preview.requiresFallbackConfirmation
                              ? { ...prev, confirmedFallback: checked }
                              : prev,
                          ),
                        onConfirm: () => {
                          void handleWorkflowPreflightConfirm();
                        },
                        onCancel: () => setWorkflowPreflight(null),
                        isLaunching: isLaunchingWorkflow,
                        onOpenAgentSettings: onOpenAgents
                          ? () => {
                              setWorkflowPreflight(null);
                              onOpenAgents();
                            }
                          : undefined,
                        onEditWorkflow: onEditWorkflow
                          ? () => {
                              setWorkflowPreflight(null);
                              void onEditWorkflow(selectedWorkflow);
                            }
                          : undefined,
                      }
                    : null
                }
                isMobile={isMobileViewport}
                disabled={isLaunchingWorkflow || isConnectingAgent}
              />
              {workflowValidationMessage && (
                <div
                  role="alert"
                  data-testid="workflow-composer-validation"
                  className="mx-2.5 sm:mx-3 mt-1.5 mb-1 px-2.5 py-1.5 rounded-lg border border-danger/40 bg-danger/10 text-danger text-[11px] font-medium flex items-center gap-2 min-w-0"
                >
                  <AlertCircle
                    className="h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 break-words">
                    {workflowValidationMessage}
                  </span>
                </div>
              )}
              {workflowPreviewError && (
                <div
                  role="alert"
                  data-testid="workflow-preview-error"
                  className="mx-2.5 sm:mx-3 mt-1.5 mb-1 px-2.5 py-1.5 rounded-lg border border-danger/40 bg-danger/10 text-danger text-[11px] font-medium flex items-center gap-2 min-w-0"
                >
                  <AlertCircle
                    className="h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 break-words">
                    {t("workflows:composer.preflightFailed", {
                      error: workflowPreviewError,
                    })}
                  </span>
                  <button
                    type="button"
                    data-testid="workflow-preview-retry"
                    disabled={isLaunchingWorkflow}
                    onClick={() => {
                      setWorkflowPreviewError(null);
                      void send();
                    }}
                    className="inline-flex items-center gap-1 shrink-0 rounded-md border border-danger/40 bg-background px-2 py-0.5 text-[10.5px] font-semibold text-foreground hover:bg-accent disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <RefreshCw
                      className={cn(
                        "h-3 w-3 shrink-0",
                        isLaunchingWorkflow && "animate-spin",
                      )}
                      aria-hidden="true"
                    />
                    <span>{t("workflows:composer.previewRetry")}</span>
                  </button>
                </div>
              )}
              </>
            ) : undefined
          }
          middleChipsSlot={
            <>
              {isCaptainSession && attachedWorkstreams.length > 0 && (
                <div
                  data-testid="composer-workstream-chips"
                  className="flex flex-wrap gap-1.5 px-3 pt-2.5"
                >
                  {attachedWorkstreams.map((ws) => {
                    const WsIcon = ws.isProjectCaptain ? Compass : GitFork;
                    return (
                      <div
                        key={ws.sessionId}
                        data-testid={`composer-workstream-chip-${ws.sessionId}`}
                        title={t("captain:workstreamRefs.chipTooltip", {
                          title: ws.title,
                        })}
                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-agent/35 bg-agent/12 text-agent text-xs max-w-[260px]"
                      >
                        <WsIcon className="h-3 w-3 shrink-0 opacity-85" />
                        <span className="font-medium truncate">{ws.title}</span>
                        <button
                          type="button"
                          aria-label={t("captain:workstreamRefs.chipRemoveAria", {
                            title: ws.title,
                          })}
                          onClick={() =>
                            setAttachedWorkstreams((prev) =>
                              prev.filter((item) => item.sessionId !== ws.sessionId),
                            )
                          }
                          className="text-agent/70 hover:text-agent shrink-0 cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              {quotedSnippets.length > 0 && (
                <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
                  {quotedSnippets.map((snippet, idx) => (
                    <div
                      key={`${snippet.slice(0, 24)}-${idx}`}
                      title={stripMarkdownToPlainText(snippet) || snippet}
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-primary/25 bg-primary/10 text-primary text-xs max-w-[260px]"
                    >
                      <Quote className="h-3 w-3 shrink-0 opacity-80" />
                      <span className="truncate">
                        {formatQuoteBadgePreview(snippet)}
                      </span>
                      <button
                        type="button"
                        aria-label="Remove quote"
                        onClick={() =>
                          setQuotedSnippets((prev) =>
                            prev.filter((_, i) => i !== idx),
                          )
                        }
                        className="text-primary/70 hover:text-primary shrink-0"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          }
          inputRowRightSlot={(() => {
            const showMobileCollapse =
              isMobileViewport && !isMobileCompactComposer && !isInactiveTile;
            const showInactiveSend = isInactiveTile && hasComposerContent;
            if (!isMobileCompactComposer && !showMobileCollapse && !showInactiveSend) {
              return undefined;
            }
            return (
              <>
                {isMobileCompactComposer &&
                  (isLoading ? (
                    <Button
                      type="submit"
                      size="icon"
                      data-testid="composer-queue-submit-btn"
                      className="h-8 w-8 rounded-full shrink-0"
                      aria-label={
                        hasComposerContent
                          ? t("composer.queueMessage")
                          : t("composer.queueNextMessage")
                      }
                      title={
                        isConnectingAgent
                          ? t("composer.connectingToAgent")
                          : isCaptainReviewingWakeup
                            ? t("composer.queueAfterReview")
                            : hasComposerContent
                              ? t("composer.queueNonInterrupting")
                              : t("composer.queueNextTooltip")
                      }
                      disabled={isConnectingAgent || !hasComposerContent}
                      onClick={(e) => {
                        e.stopPropagation();
                      }}
                    >
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                  ) : isLocalSendInFlight ? (
                    <div
                      role="status"
                      aria-label={t("optimistic.sending")}
                      title={t("optimistic.sending")}
                      data-testid="composer-mobile-sending-indicator"
                      className="h-8 w-8 inline-flex items-center justify-center rounded-full shrink-0 text-muted-foreground"
                    >
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 rounded-full shrink-0 text-muted-foreground hover:text-foreground"
                      aria-label={t("composer.expandComposer")}
                      title={t("composer.expandComposer")}
                      onClick={(e) => {
                        e.stopPropagation();
                        setIsMobileComposerExpanded(true);
                        composerInputRef.current?.focus();
                      }}
                    >
                      <ChevronUp className="h-4 w-4" />
                    </Button>
                  ))}
                {showMobileCollapse && (
                  <button
                    type="button"
                    data-testid="composer-collapse-btn"
                    aria-label={t("composer.collapseComposer")}
                    title={
                      hasComposerDraft
                        ? t("composer.clearDraftToCollapse")
                        : hasActiveComposerModifier
                          ? t("composer.clearModifiersToCollapse")
                          : t("composer.collapseComposer")
                    }
                    disabled={hasComposerDraft || hasActiveComposerModifier}
                    onClick={(e) => {
                      e.stopPropagation();
                      setOpenMenu(null);
                      setIsMobileComposerExpanded(false);
                      composerInputRef.current?.blur();
                    }}
                    className="h-7 w-7 inline-flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent/80 active:bg-accent disabled:opacity-35 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 transition-colors shrink-0"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                  </button>
                )}
                {showInactiveSend && (
                  <Button
                    type="submit"
                    size="icon"
                    className="h-7 w-7 rounded-full shrink-0"
                    aria-label={t("composer.send")}
                    title={
                      isConnectingAgent
                        ? t("composer.connectingToAgent")
                        : t("composer.send")
                    }
                    disabled={isConnectingAgent}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </Button>
                )}
              </>
            );
          })()}
          mcpControlSlot={(() => {
            const validIds = new Set(mcpServers.map((s) => s.id));
            const effectiveMcpIds =
              sessionMcpOverride !== null
                ? sessionMcpOverride.filter((id) => validIds.has(id))
                : projectMcpIds !== null
                  ? projectMcpIds.filter((id) => validIds.has(id))
                  : mcpServers
                      .filter((s) => s.enabled_by_default)
                      .map((s) => s.id);

            const toggleSessionMcp = async (serverId: string) => {
              const next = effectiveMcpIds.includes(serverId)
                ? effectiveMcpIds.filter((id) => id !== serverId)
                : [...effectiveMcpIds, serverId];
              setSessionMcpOverride(next);
              try {
                const updated = await updateSessionMcpServers(
                  session.id,
                  next,
                );
                onSessionUpdated?.(updated);
              } catch (err) {
                setError(String(err));
              }
            };

            const resetSessionMcp = async () => {
              setSessionMcpOverride(null);
              try {
                const updated = await updateSessionMcpServers(
                  session.id,
                  null,
                );
                onSessionUpdated?.(updated);
              } catch (err) {
                setError(String(err));
              }
            };

            const isMcpActive =
              effectiveMcpIds.length > 0 || sessionMcpOverride !== null;

            return (
              <div className="relative">
                <button
                  type="button"
                  aria-label="Session MCP servers"
                  title={`MCP servers (${effectiveMcpIds.length})`}
                  onClick={() =>
                    setOpenMenu((prev) => (prev === "mcp" ? null : "mcp"))
                  }
                  className={cn(
                    "relative h-7 inline-flex items-center justify-center rounded-lg transition-colors shrink-0",
                    isMcpActive
                      ? "w-7 sm:w-auto sm:gap-1 sm:px-2 bg-accent/60 hover:bg-accent text-foreground"
                      : "w-7 hover:bg-accent text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Plug className="h-3.5 w-3.5 shrink-0" />
                  {isMcpActive && (
                    <>
                      <span
                        aria-hidden="true"
                        className="sm:hidden absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-primary ring-[1.5px] ring-card pointer-events-none"
                      />
                      <span className="hidden sm:inline">
                        MCP ({effectiveMcpIds.length})
                      </span>
                      {sessionMcpOverride !== null && (
                        <span className="hidden sm:inline text-[10px] text-primary">
                          •
                        </span>
                      )}
                      <ChevronUp className="hidden sm:inline h-3 w-3 opacity-60" />
                    </>
                  )}
                </button>

                {openMenu === "mcp" && (
                  <div className="absolute bottom-full left-0 mb-1.5 w-64 max-w-[calc(100vw-1.5rem)] rounded-lg border border-border bg-card text-card-foreground shadow-lg p-2 z-50 space-y-1.5">
                    <div className="flex items-center justify-between px-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Chat MCP Servers
                      </span>
                      {sessionMcpOverride !== null && (
                        <button
                          type="button"
                          onClick={resetSessionMcp}
                          className="text-[11px] text-primary hover:underline"
                        >
                          Reset to default
                        </button>
                      )}
                    </div>
                    {mcpServers.length === 0 ? (
                      <p className="px-1 py-1.5 text-[11px] text-muted-foreground">
                        No global MCP servers configured.
                      </p>
                    ) : (
                      <div className="max-h-48 overflow-y-auto space-y-1">
                        {mcpServers.map((srv) => {
                          const checked = effectiveMcpIds.includes(srv.id);
                          return (
                            <label
                              key={srv.id}
                              className="flex items-center justify-between gap-2 px-1.5 py-1 rounded hover:bg-accent cursor-pointer text-xs"
                            >
                              <span className="flex items-center gap-2 min-w-0">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleSessionMcp(srv.id)}
                                />
                                <span className="truncate font-medium">
                                  {srv.name}
                                </span>
                              </span>
                              <span className="text-[10px] text-muted-foreground shrink-0">
                                {srv.transport}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })()}
          teamworkControlSlot={
            <TeamworkComposerControl
              enabled={teamworkEnabled && !isCaptainDispatchIncompatibleWithTeamwork}
              disabled={isCaptainDispatchIncompatibleWithTeamwork}
              workflows={availableWorkflows}
              projects={projects}
              selectedWorkflow={selectedWorkflow}
              isMobile={isMobileViewport}
              onSelectWorkflow={(wf) => {
                if (isCaptainDispatchIncompatibleWithTeamwork) return;
                selectWorkflowForComposer(wf);
              }}
              onClearWorkflow={() => {
                clearSelectedWorkflow();
              }}
              onBrowseWorkflowLibrary={() => {
                setOpenMenu(null);
                const projectId = session.project_id ?? null;
                if (onBrowseWorkflowLibrary) {
                  onBrowseWorkflowLibrary(projectId);
                  return;
                }
                window.dispatchEvent(
                  new CustomEvent("helix:open-workflow-library", {
                    detail: { projectId },
                  }),
                );
                setComposerNotice({
                  message: t("workflows:picker.empty.createHint"),
                });
              }}
              onCreateNewWorkflow={() => {
                setOpenMenu(null);
                const projectId = session.project_id ?? null;
                if (onCreateNewWorkflow) {
                  onCreateNewWorkflow(projectId);
                  return;
                }
                window.dispatchEvent(
                  new CustomEvent("helix:create-workflow", {
                    detail: { projectId },
                  }),
                );
                setComposerNotice({
                  message: t("workflows:picker.empty.createHint"),
                });
              }}
              onToggleEnabled={(next) => {
                if (next && isCaptainDispatchIncompatibleWithTeamwork) {
                  return;
                }
                if (next) {
                  clearSelectedWorkflow();
                }
                setTeamworkEnabled(next);
                if (next && (isCaptainSession || !activeTeamworkRun)) {
                  setTeamworkConfig((prev) => ({
                    ...prev,
                    presetId: null,
                    autoRoles: true,
                  }));
                }
                if (!next) {
                  setTeamPresetModalState(null);
                  if (!isCaptainSession) {
                    setTeamworkCanvasTab("chat");
                  }
                }
              }}
              config={teamworkConfig}
              presets={teamPresets}
              hasExistingRun={!isCaptainSession && Boolean(activeTeamworkRun)}
              menuOpen={openMenu === "teamwork"}
              onMenuOpenChange={(open) =>
                setOpenMenu(open ? "teamwork" : null)
              }
              onSelectAuto={() => {
                clearSelectedWorkflow();
                setTeamworkConfig((prev) => ({
                  ...prev,
                  presetId: null,
                  autoRoles: true,
                }));
              }}
              onSelectPreset={(preset) => {
                clearSelectedWorkflow();
                applyTeamPresetToConfig(preset);
              }}
              onEditPreset={(preset) => {
                openEditTeamPresetModal(preset);
              }}
              onDuplicatePreset={(preset) => {
                setTeamPresetModalState({
                  mode: "create",
                  preset,
                  seedConfig: null,
                  initialExpandedRoleIdx: null,
                });
              }}
              onCreateNewTeam={() => {
                openCreateTeamPresetModal();
              }}
              tooltipText={
                isCaptainSession
                  ? isCaptainDispatchIncompatibleWithTeamwork
                    ? t("captain:dispatchTarget.teamwork.unavailableForCloudAcp")
                    : availableWorkflows.length > 0
                      ? undefined
                      : t("composer.captainTeamworkTooltip")
                  : undefined
              }
            />
          }
          dispatchTargetControlSlot={
            isCaptainSession ? (
              <CaptainDispatchTargetControl
                draft={captainDispatchTarget}
                onDraftChange={handleCaptainDispatchTargetChange}
                onResolvedContextChange={setCaptainDispatchResolvedCtx}
                open={openMenu === "dispatch-target"}
                onOpenChange={(nextOpen) =>
                  setOpenMenu(nextOpen ? "dispatch-target" : null)
                }
                projects={projects ?? []}
                currentProjectId={session.project_id}
                currentProjectName={projectName ?? null}
                isProjectScopedCaptain={isProjectScopedCaptain}
                agents={agentConnections}
                workerNodes={workerNodes}
                teamworkEnabled={teamworkEnabled || Boolean(selectedWorkflow)}
                onManageAgents={() => {
                  setOpenMenu(null);
                  if (onOpenAgents) {
                    onOpenAgents();
                  } else {
                    setShowAgents(true);
                  }
                }}
                disabled={isSwitchingContext}
              />
            ) : undefined
          }
          rightToolbarPrefix={
            !isCaptainSession && teamworkEnabled ? (
              <span
                title="Used when a role is set to Inherit session model"
                className="text-[11px] text-muted-foreground shrink-0 max-sm:hidden"
              >
                Role default:
              </span>
            ) : undefined
          }
          submitSlot={(() => {
            if (
              isWorkflowActiveChipVisible &&
              selectedWorkflow &&
              !isLocalBtwDraft
            ) {
              if (workflowPreflight) {
                // The embedded Binding preflight panel owns the single primary
                // launch action while it is open.
                return <></>;
              }
              const launchAria = t("workflows:composer.launchAria", {
                name: selectedWorkflow.name,
              });
              return (
                <>
                  {isLaunchingWorkflow && (
                    <span
                      data-testid="workflow-launch-status"
                      role="status"
                      className="hidden sm:inline-flex items-center gap-1 text-[10.5px] font-medium text-muted-foreground whitespace-nowrap"
                    >
                      {t("workflows:composer.checkingBindings")}
                    </span>
                  )}
                  <Button
                    type="submit"
                    size="xs"
                    data-testid="composer-workflow-launch-btn"
                    className="h-8 w-8 px-0 sm:w-auto sm:px-3 rounded-full shrink-0 gap-1.5 font-semibold bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm"
                    aria-label={launchAria}
                    title={
                      isConnectingAgent
                        ? t("composer.connectingToAgent")
                        : launchAria
                    }
                    disabled={isConnectingAgent || isLaunchingWorkflow}
                  >
                    {isLaunchingWorkflow ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                    ) : (
                      <ArrowUp className="h-4 w-4 sm:h-3.5 sm:w-3.5 shrink-0 stroke-[2.5]" />
                    )}
                    <span className="hidden sm:inline">
                      {isLaunchingWorkflow
                        ? t("workflows:composer.launchingButton")
                        : t("workflows:composer.launchButton")}
                    </span>
                  </Button>
                </>
              );
            }
            if (isLoading) {
              if (isLocalBtwDraft) {
                return (
                  <Button
                    type="submit"
                    size="xs"
                    className="h-8 px-2.5 rounded-full shrink-0 gap-1"
                    aria-label={t("composer.askSideQuestion")}
                  >
                    <Send className="h-3 w-3 shrink-0" />
                    <span>{t("composer.askBtw")}</span>
                  </Button>
                );
              }
              return (
                <Button
                  type="submit"
                  size={hasComposerContent ? "xs" : "icon"}
                  data-testid="composer-queue-submit-btn"
                  className={cn(
                    "h-8 rounded-full shrink-0",
                    hasComposerContent
                      ? "w-8 px-0 sm:w-auto sm:px-2.5 gap-1"
                      : "w-8",
                  )}
                  aria-label={
                    hasComposerContent
                      ? t("composer.queueMessage")
                      : t("composer.queueNextMessage")
                  }
                  title={
                    isConnectingAgent
                      ? t("composer.connectingToAgent")
                      : isCaptainReviewingWakeup
                        ? t("composer.queueAfterReview")
                        : hasComposerContent
                          ? t("composer.queueNonInterrupting")
                          : t("composer.queueNextTooltip")
                  }
                  disabled={isConnectingAgent || !hasComposerContent}
                >
                  <ArrowUp
                    className={cn(
                      "shrink-0",
                      hasComposerContent
                        ? "h-4 w-4 sm:h-3.5 sm:w-3.5"
                        : "h-4 w-4",
                    )}
                  />
                  {hasComposerContent && (
                    <span className="hidden sm:inline">
                      {t("composer.queue")}
                    </span>
                  )}
                </Button>
              );
            }

            const isSteering = Boolean(
              activeTeamworkRun &&
                (activeTeamworkRun.status === "planning" ||
                  activeTeamworkRun.status === "running" ||
                  activeTeamworkRun.status === "synthesizing"),
            );
            const isLaunchTeam = Boolean(
              !isCaptainSession && teamworkEnabled && !activeTeamworkRun,
            );
            if (isLocalSendInFlight && hasComposerContent) {
              return (
                <Button
                  type="submit"
                  size="xs"
                  data-testid="composer-queue-submit-btn"
                  className="h-8 w-8 px-0 sm:w-auto sm:px-2.5 rounded-full shrink-0 gap-1"
                  aria-label={t("composer.queueMessage")}
                  title={
                    isConnectingAgent
                      ? t("composer.connectingToAgent")
                      : t("composer.queueNonInterrupting")
                  }
                  disabled={isConnectingAgent}
                >
                  <ArrowUp className="h-4 w-4 sm:h-3.5 sm:w-3.5 shrink-0" />
                  <span className="hidden sm:inline">{t("composer.queue")}</span>
                </Button>
              );
            }
            const sendLabel = isLocalSendInFlight
              ? t("optimistic.sending")
              : isSteering
                ? t("composer.steer")
                : isLaunchTeam
                  ? t("composer.launchTeam")
                  : t("composer.send");
            return (
              <Button
                type="submit"
                size="icon"
                className="h-8 w-8 rounded-full shrink-0"
                aria-label={sendLabel}
                title={
                  isConnectingAgent
                    ? t("composer.connectingToAgent")
                    : sendLabel
                }
                disabled={
                  isConnectingAgent ||
                  isLocalSendInFlight ||
                  !hasComposerContent
                }
              >
                {isLocalSendInFlight ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowUp className="h-4 w-4" />
                )}
              </Button>
            );
          })()}
        />
        </>
        )}

        {!isInactiveTile &&
          (isCaptainSession && !isMobileCompactComposer ? (
            <div className="flex items-center justify-between gap-2 mt-1.5 px-1.5">
              <ContextHealthChip
                sessionStats={sessionStats}
                messageCount={conversationStats.messageCount}
                isCaptainSession={isCaptainSession}
              />
              <span
                data-testid="captain-composer-workstream-hint"
                className="text-[11px] text-muted-foreground/75 ml-auto truncate min-w-0"
              >
                {isWorkspaceCaptain
                  ? t("captain:projectTarget.composerHintProjectsAndWorkstreams")
                  : t("captain:workstreamRefs.composerHintWorkstreams")}
              </span>
            </div>
          ) : (
            <ContextHealthChip
              sessionStats={sessionStats}
              messageCount={conversationStats.messageCount}
              isCaptainSession={isCaptainSession}
              className="mt-1.5 ml-1.5"
            />
          ))}

        {!isSimpleMode && !isInactiveTile && !isMobileCompactComposer && (() => {
              const turns =
                typeof sessionStats.turns === "number" &&
                Number.isFinite(sessionStats.turns)
                  ? sessionStats.turns
                  : 0;
              const steps =
                typeof sessionStats.steps === "number" &&
                Number.isFinite(sessionStats.steps)
                  ? sessionStats.steps
                  : 0;
              const totalTokens =
                typeof sessionStats.totalTokens === "number" &&
                Number.isFinite(sessionStats.totalTokens)
                  ? sessionStats.totalTokens
                  : 0;
              const hasDevinInsights =
                typeof devinSessionInfo?.acusConsumed === "number" ||
                Boolean(devinSessionInfo?.sessionSize);
              const hasStats =
                turns > 0 ||
                steps > 0 ||
                totalTokens > 0 ||
                hasDevinInsights;
              if (!hasStats && (isReadOnlyChildSession || !selectedAgentId)) return null;
              const derived = computeDerivedStats(sessionStats);
              const turnsLabel = t("telemetry.turns", { count: turns });
              const stepsLabel = t("telemetry.steps", { count: steps });
              return (
                <div
                  data-testid="session-telemetry-bar"
                  className="w-full flex flex-wrap items-center justify-between sm:justify-start gap-x-2.5 gap-y-0.5 sm:gap-3 px-1.5 pt-1.5 text-[10px] sm:text-[11px] text-muted-foreground empty:hidden"
                >
                  {hasStats && (
                  <div className="relative">
                    <button
                      type="button"
                      aria-label={t("telemetry.sessionStatistics")}
                      onClick={() =>
                        setOpenMenu((prev) =>
                          prev === "stats" ? null : "stats",
                        )
                      }
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 sm:px-2 rounded-full bg-muted/60 hover:bg-accent text-foreground/90 transition-colors"
                    >
                      <Gauge className="h-3 w-3 text-muted-foreground" />
                      <span>
                        {turnsLabel} {stepsLabel}
                        {derived.tps !== null
                          ? ` · ${t("telemetry.tpsCompact", { tps: derived.tps })}`
                          : ""}
                      </span>
                    </button>

                    {openMenu === "stats" && (
                      <div className="absolute bottom-full left-0 mb-2 w-64 sm:w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card text-card-foreground shadow-xl p-3 z-50 space-y-2 text-xs">
                        <div className="flex items-center justify-between pb-1.5 border-b border-border/70">
                          <span className="inline-flex items-center gap-1.5 font-semibold">
                            <Gauge className="h-3.5 w-3.5 text-muted-foreground" />
                            {t("telemetry.sessionStatistics")}
                          </span>
                          <span className="font-semibold">
                            {turnsLabel} {stepsLabel}
                          </span>
                        </div>
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between">
                            <span className="text-muted-foreground">
                              {t("telemetry.llmTime")}
                            </span>
                            <span className="font-mono">
                              {formatStatDuration(sessionStats.llmMs)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between">
                            <span className="text-muted-foreground">
                              {t("telemetry.toolTime")}
                            </span>
                            <span className="font-mono">
                              {formatStatDuration(sessionStats.toolMs)}
                            </span>
                          </div>
                          {derived.avgTtftMs !== null && (
                            <div className="flex items-center justify-between">
                              <span className="text-muted-foreground">
                                {t("telemetry.avgTtft")}
                              </span>
                              <span className="font-mono">
                                {formatStatDuration(derived.avgTtftMs)}
                              </span>
                            </div>
                          )}
                          {derived.tps !== null && (
                            <div className="flex items-center justify-between">
                              <span className="text-muted-foreground">
                                {t("telemetry.tps")}
                              </span>
                              <span className="font-mono">
                                {t("telemetry.tpsCompact", { tps: derived.tps })}
                              </span>
                            </div>
                          )}
                          {sessionStats.totalTokens > 0 && (
                            <div className="flex items-center justify-between">
                              <span className="text-muted-foreground">
                                {t("telemetry.tokensInOut")}
                              </span>
                              <span className="font-mono">
                                {formatCompactTokens(sessionStats.inputTokens)} /{" "}
                                {formatCompactTokens(sessionStats.outputTokens)}
                              </span>
                            </div>
                          )}
                          {derived.cacheSharePercent !== null && (
                            <div className="flex items-center justify-between">
                              <span className="text-muted-foreground">
                                {t("telemetry.cacheShare")}
                              </span>
                              <span className="font-mono">
                                {derived.cacheSharePercent}%
                              </span>
                            </div>
                          )}
                          {hasDevinInsights && (
                            <div className="space-y-1.5 pt-1.5 border-t border-border/60">
                              {devinSessionInfo?.sessionSize && (
                                <div className="flex items-center justify-between">
                                  <span className="text-muted-foreground">
                                    {t("telemetry.devinSessionSize")}
                                  </span>
                                  <span className="font-mono uppercase font-medium">
                                    {devinSessionInfo.sessionSize}
                                  </span>
                                </div>
                              )}
                              {typeof devinSessionInfo?.acusConsumed ===
                                "number" && (
                                <div className="flex items-center justify-between">
                                  <span className="text-muted-foreground">
                                    {t("telemetry.devinAcusConsumed")}
                                  </span>
                                  <span className="font-mono">
                                    {devinSessionInfo.acusConsumed.toFixed(2)}{" "}
                                    ACU
                                  </span>
                                </div>
                              )}
                              {devinSessionInfo?.devinMode && (
                                <div className="flex items-center justify-between">
                                  <span className="text-muted-foreground">
                                    {t("telemetry.devinMode")}
                                  </span>
                                  <span className="font-mono capitalize">
                                    {devinSessionInfo.devinMode}
                                  </span>
                                </div>
                              )}
                              {typeof devinSessionInfo?.numUserMessages ===
                                "number" &&
                                devinSessionInfo.numUserMessages > 0 && (
                                  <div className="flex items-center justify-between">
                                    <span className="text-muted-foreground">
                                      {t("telemetry.devinMessages")}
                                    </span>
                                    <span className="font-mono">
                                      {devinSessionInfo.numUserMessages} /{" "}
                                      {devinSessionInfo.numDevinMessages ?? 0}
                                    </span>
                                  </div>
                                )}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                  )}

                  {sessionStats.totalTokens > 0 && (
                    <span className="inline-flex items-center gap-1 font-mono">
                      <Database className="h-3 w-3 opacity-70" />
                      <span>
                        {teamworkStats && teamworkStats.totalTokens > 0
                          ? t("telemetry.orchestratorAndTeamTokens", {
                              orchestrator: formatCompactTokens(
                                sessionStats.totalTokens,
                              ),
                              team: formatCompactTokens(
                                teamworkStats.totalTokens,
                              ),
                            })
                          : t("telemetry.tokensCompact", {
                              tokens: formatCompactTokens(
                                sessionStats.totalTokens,
                              ),
                            })}
                        {derived.cacheSharePercent !== null && (
                          <span className="hidden sm:inline">
                            {` · ${t("telemetry.cacheSharePercent", { pct: derived.cacheSharePercent })}`}
                          </span>
                        )}
                      </span>
                    </span>
                  )}

                  {hasDevinInsights && (
                    <span
                      className="inline-flex items-center gap-1.5 font-mono"
                      title={t("telemetry.devinInsightsTooltip")}
                    >
                      {devinSessionInfo?.sessionSize && (
                        <span className="px-1.5 py-0.5 rounded bg-muted/60 text-foreground/90 uppercase font-medium">
                          {t("telemetry.devinSizeBadge", {
                            size: devinSessionInfo.sessionSize,
                          })}
                        </span>
                      )}
                      {typeof devinSessionInfo?.acusConsumed === "number" && (
                        <span>
                          {devinSessionInfo.acusConsumed.toFixed(2)} ACU
                        </span>
                      )}
                      {devinSessionInfo?.status && (
                        <span className="hidden sm:inline text-muted-foreground/80">
                          · {devinSessionInfo.status}
                        </span>
                      )}
                    </span>
                  )}

                  {derived.contextPercent !== null && (
                    <span className="inline-flex items-center gap-1 font-mono">
                      <svg
                        viewBox="0 0 16 16"
                        className="h-3 w-3 -rotate-90"
                        aria-hidden="true"
                      >
                        <circle
                          cx="8"
                          cy="8"
                          r="6"
                          fill="none"
                          stroke="currentColor"
                          strokeOpacity="0.2"
                          strokeWidth="2"
                        />
                        <circle
                          cx="8"
                          cy="8"
                          r="6"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeDasharray={2 * Math.PI * 6}
                          strokeDashoffset={
                            2 *
                            Math.PI *
                            6 *
                            (1 - derived.contextPercent / 100)
                          }
                          strokeLinecap="round"
                        />
                      </svg>
                      <span>{derived.contextPercent}%</span>
                    </span>
                  )}

                  <ProviderQuotaBadge
                    agentConnectionId={selectedAgentId}
                    onOpenUsageReport={onOpenUsageReport}
                  />
                </div>
              );
            })()}
        </div>
        </div>
      </div>
        </div>

        {sidePanelPresence.shouldRender && (() => {
          const useOverlaySidePanel =
            isMobileViewport || Boolean(inDrawer) || isNarrowPane;
          const isSidePanelVisuallyOpen =
            showSidePanel && sidePanelPresence.isVisible;
          return (
          <>
            {showSidePanel && !useOverlaySidePanel && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize side panel"
              aria-valuenow={sidePanelWidth}
              aria-valuemin={300}
              aria-valuemax={960}
              onPointerDown={(e) => {
                if (e.pointerType === "mouse" && e.button !== 0) return;
                e.preventDefault();
                sidePanelResizingRef.current = true;
                setIsResizingSidePanel(true);
                const handleEl = e.currentTarget;
                const pointerId = e.pointerId;
                try {
                  handleEl.setPointerCapture?.(pointerId);
                } catch {
                  // Ignore if pointer capture is unavailable (e.g. synthetic events)
                }
                const startX = e.clientX;
                const startWidth = sidePanelWidth;
                let latestWidth = startWidth;
                const onMove = (ev: PointerEvent) => {
                  latestWidth = Math.min(
                    960,
                    Math.max(300, startWidth + (startX - ev.clientX)),
                  );
                  setSidePanelWidth(latestWidth);
                };
                const onEnd = () => {
                  sidePanelResizingRef.current = false;
                  setIsResizingSidePanel(false);
                  try {
                    handleEl.releasePointerCapture?.(pointerId);
                  } catch {
                    // Ignore
                  }
                  localStorage.setItem(
                    "helix_side_panel_width",
                    String(latestWidth),
                  );
                  window.removeEventListener("pointermove", onMove);
                  window.removeEventListener("pointerup", onEnd);
                  window.removeEventListener("pointercancel", onEnd);
                };
                window.addEventListener("pointermove", onMove);
                window.addEventListener("pointerup", onEnd);
                window.addEventListener("pointercancel", onEnd);
              }}
              onMouseDown={(e) => {
                if (sidePanelResizingRef.current || e.button !== 0) return;
                e.preventDefault();
                sidePanelResizingRef.current = true;
                setIsResizingSidePanel(true);
                const startX = e.clientX;
                const startWidth = sidePanelWidth;
                let latestWidth = startWidth;
                const onMove = (ev: MouseEvent) => {
                  latestWidth = Math.min(
                    960,
                    Math.max(300, startWidth + (startX - ev.clientX)),
                  );
                  setSidePanelWidth(latestWidth);
                };
                const onUp = () => {
                  sidePanelResizingRef.current = false;
                  setIsResizingSidePanel(false);
                  localStorage.setItem(
                    "helix_side_panel_width",
                    String(latestWidth),
                  );
                  window.removeEventListener("mousemove", onMove);
                  window.removeEventListener("mouseup", onUp);
                };
                window.addEventListener("mousemove", onMove);
                window.addEventListener("mouseup", onUp);
              }}
              className="relative hidden md:block w-1.5 -ml-0.5 cursor-col-resize touch-none select-none hover:bg-primary/50 active:bg-primary transition-colors shrink-0 z-10 before:content-[''] before:absolute before:inset-y-0 before:-left-2.5 before:-right-2.5"
            />
            )}
            <aside
              aria-label="Side panel"
              aria-hidden={!showSidePanel || undefined}
              data-state={isSidePanelVisuallyOpen ? "open" : "closed"}
              data-mobile-fullscreen={isMobileViewport ? "true" : "false"}
              data-overlay-panel={useOverlaySidePanel ? "true" : "false"}
              style={
                useOverlaySidePanel
                  ? undefined
                  : ({
                      "--side-panel-width": `${sidePanelWidth}px`,
                    } as React.CSSProperties)
              }
              className={cn(
                isMobileViewport
                  ? "fixed inset-0 z-[45] h-dvh w-full pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]"
                  : useOverlaySidePanel
                    ? "absolute inset-0 z-20 h-full w-full max-w-full"
                    : "fixed inset-0 z-[45] h-dvh w-full pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)] md:static md:inset-auto md:z-auto md:h-auto md:p-0 md:max-w-[min(75vw,100%)] md:border-l",
                "border-border bg-background helix-glass-surface text-foreground flex flex-col shrink-0 min-w-0 motion-reduce:transition-none",
                !isResizingSidePanel &&
                  "transition-[width,transform,opacity] duration-[380ms] ease-[cubic-bezier(0.22,1,0.36,1)]",
                isSidePanelVisuallyOpen
                  ? useOverlaySidePanel
                    ? "translate-x-0 opacity-100"
                    : "translate-x-0 opacity-100 md:w-[var(--side-panel-width)]"
                  : useOverlaySidePanel
                    ? "translate-x-full opacity-0 overflow-hidden pointer-events-none"
                    : "translate-x-full md:translate-x-3 opacity-0 md:w-0 md:border-l-0 overflow-hidden pointer-events-none",
              )}
            >
            <div className="flex items-center justify-between gap-2 px-2.5 md:px-3 py-2 border-b border-border text-xs shrink-0">
              <button
                type="button"
                aria-label={t("sidePanel.backToChatAria")}
                onClick={() => setShowSidePanel(false)}
                className={cn(
                  useOverlaySidePanel ? "inline-flex" : "md:hidden inline-flex",
                  "items-center gap-1 h-8 md:h-7 px-2.5 rounded-md bg-muted/60 text-foreground hover:bg-accent transition-colors shrink-0 font-medium cursor-pointer",
                )}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>
                  {useOverlaySidePanel && !isMobileViewport
                    ? t("sidePanel.backToChat")
                    : t("sidePanel.back")}
                </span>
              </button>
              <div className="flex items-center gap-1 overflow-x-auto no-scrollbar whitespace-nowrap min-w-0 flex-1">
                {openSidePanelTabs.map((tabId) => {
                  const meta: Record<
                    SidePanelTabId,
                    { label: string }
                  > = {
                    console: {
                      label: `ACP Console (${consoleEntries.length})`,
                    },
                    log: { label: `ACP Log (${acpLogs.length})` },
                    "captain-log": {
                      label: `Captain Log (${captainInternalMessages.length + captainLiveTraces.length})`,
                    },
                    changes: { label: `Changes (${reviewChanges.length})` },
                    subagents: {
                      label: `Subagents (${subagentRuns.length})`,
                    },
                    browser: { label: "Browser" },
                    files: { label: "Files" },
                    terminal: {
                      label:
                        activeTerminalCount > 0
                          ? `Terminal (${activeTerminalCount})`
                          : "Terminal",
                    },
                    screen: {
                      label: screenStatus?.display
                        ? `Screen (${screenStatus.display})`
                        : "Screen",
                    },
                  };
                  const isSelected = sidePanelTab === tabId;
                  return (
                    <div
                      key={tabId}
                      className={cn(
                        "inline-flex items-center rounded transition-colors shrink-0",
                        isSelected
                          ? "bg-muted text-foreground font-semibold"
                          : "text-muted-foreground hover:text-foreground hover:bg-accent",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => openSidePanelTab(tabId)}
                        className="pl-2.5 pr-1.5 py-2 md:pl-2 md:pr-1 md:py-1 text-left"
                      >
                        {meta[tabId].label}
                      </button>
                      <button
                        type="button"
                        aria-label={`Close ${meta[tabId].label} tab`}
                        onClick={(e) => {
                          e.stopPropagation();
                          closeSidePanelTab(tabId);
                        }}
                        className="pr-2 pl-1 py-2 md:pr-1.5 md:pl-0.5 md:py-1 text-muted-foreground hover:text-foreground"
                      >
                        <X className="h-3.5 w-3.5 md:h-3 md:w-3" />
                      </button>
                    </div>
                  );
                })}
                {openSidePanelTabs.length > 0 && (
                  <button
                    type="button"
                    aria-label="Add side panel tab"
                    title="New Tab"
                    onClick={() => setSidePanelTab("launcher")}
                    className={cn(
                      "h-9 w-9 md:h-7 md:w-7 inline-flex items-center justify-center rounded transition-colors shrink-0",
                      sidePanelTab === "launcher"
                        ? "bg-muted text-foreground"
                        : "text-muted-foreground hover:text-foreground hover:bg-accent",
                    )}
                  >
                    <Plus className="h-4 w-4 md:h-3.5 md:w-3.5" />
                  </button>
                )}
              </div>
              <div className="flex items-center gap-1.5 md:gap-2 shrink-0">
                {(sidePanelTab === "console" || sidePanelTab === "log") && (
                  <button
                    type="button"
                    onClick={() => {
                      const scope = sidePanelTab === "console" ? "console" : "acp";
                      if (scope === "console") {
                        setConsoleEntries([]);
                      } else {
                        setAcpLogs([]);
                      }
                      void Promise.resolve(
                        clearSessionLogs?.(session.id, scope),
                      ).catch(() => {});
                    }}
                    className="h-9 md:h-auto px-2.5 md:px-1.5 py-1.5 md:py-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                  >
                    Clear
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setShowSidePanel(false)}
                  aria-label={t("sidePanel.collapseSidePanel")}
                  title={t("sidePanel.collapseSidePanel")}
                  className="h-9 w-9 md:h-7 md:w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  <PanelRightClose className="h-4 w-4 md:h-3.5 md:w-3.5" />
                </button>
              </div>
            </div>

            <PanelErrorBoundary
              key={sidePanelTab}
              label={`Side panel: ${sidePanelTab}`}
              className="flex-1 flex flex-col min-w-0 min-h-0"
            >
            {sidePanelTab === "launcher" && (
              <div
                className="flex-1 overflow-y-auto p-3 space-y-4 text-xs"
                aria-label="Side panel launcher"
              >
                <div className="space-y-1">
                  {(
                    [
                      {
                        id: "files" as const,
                        label: "Files",
                        icon: FolderOpen,
                      },
                      {
                        id: "changes" as const,
                        label: "Review",
                        icon: FileDiff,
                        count: reviewChanges.length,
                      },
                      {
                        id: "browser" as const,
                        label: "Browser",
                        icon: Globe,
                        activeDot: browserState.isOpen,
                      },
                      {
                        id: "terminal" as const,
                        label: "Terminal",
                        icon: Terminal,
                        count: activeTerminalCount,
                        activeDot: activeTerminalCount > 0,
                      },
                      ...(showScreenPanelOption
                        ? [
                            {
                              id: "screen" as const,
                              label: "Screen",
                              icon: Monitor,
                              activeDot: Boolean(screenStatus?.active),
                            },
                          ]
                        : []),
                      {
                        id: "console" as const,
                        label: "ACP Console",
                        icon: ScrollText,
                        count: consoleEntries.length,
                      },
                      {
                        id: "subagents" as const,
                        label: "Subagents",
                        icon: Users,
                        count: subagentRuns.length,
                      },
                      {
                        id: "log" as const,
                        label: "ACP Log",
                        icon: FileCode2,
                        count: acpLogs.length,
                      },
                      ...(isCaptainSession
                        ? [
                            {
                              id: "captain-log" as const,
                              label: "Captain Internal Log",
                              icon: Compass,
                              count:
                                captainInternalMessages.length +
                                captainLiveTraces.length,
                            },
                          ]
                        : []),
                    ] satisfies Array<{
                      id: SidePanelTabId;
                      label: string;
                      icon: typeof FolderOpen;
                      count?: number;
                      activeDot?: boolean;
                    }>
                  ).map((item) => {
                    const Icon = item.icon;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => openSidePanelTab(item.id)}
                        className="w-full flex items-center justify-between px-2.5 py-2.5 md:py-2 rounded-md text-foreground/80 hover:text-foreground hover:bg-accent transition-colors text-left"
                      >
                        <span className="flex items-center gap-2.5">
                          <Icon className="h-4 w-4 text-muted-foreground" />
                          <span>{item.label}</span>
                        </span>
                        <span className="flex items-center gap-1.5">
                          {item.activeDot && (
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                          )}
                          {typeof item.count === "number" && item.count > 0 && (
                            <span className="text-[11px] font-mono text-muted-foreground">
                              {item.count}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {subagentRuns.length > 0 && (
                  <div className="space-y-1.5 pt-2 border-t border-border/80">
                    <div className="px-2.5 text-[11px] font-medium text-muted-foreground">
                      Subagents {subagentRuns.length}
                    </div>
                    {subagentRuns.slice(0, 5).map((run) => (
                      <button
                        key={run.toolCallId}
                        type="button"
                        onClick={() => {
                          setSelectedSubagentId(run.toolCallId);
                          openSidePanelTab("subagents");
                        }}
                        className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-md text-foreground/80 hover:text-foreground hover:bg-accent transition-colors text-left"
                      >
                        <span className="truncate">{run.role}</span>
                        <span className="text-[10px] text-muted-foreground shrink-0 ml-2">
                          {run.status}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {teamworkArtifacts.length > 0 && (
                  <div className="space-y-1.5 pt-2 border-t border-border/80">
                    <div className="px-2.5 text-[11px] font-medium text-muted-foreground">
                      Deliverables {teamworkArtifacts.length}
                    </div>
                    {teamworkArtifacts.map((art) => (
                      <button
                        key={art.path}
                        type="button"
                        onClick={() => openWorkspaceFile(art.path)}
                        className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-md text-foreground/80 hover:text-foreground hover:bg-accent transition-colors text-left"
                      >
                        <FileText className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                        <span className="truncate font-mono text-[11px]">
                          {art.name}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {sidePanelTab === "captain-log" && isCaptainSession && (
              <div className="flex-1 flex flex-col min-w-0 min-h-0">
                <CaptainInternalLogPanel
                  internalMessages={captainInternalMessages}
                  liveTraces={captainLiveTraces}
                  sessionId={session.id}
                  autoScroll={activeSettings.autoScrollChat}
                  loading={captainInternalLogLoading}
                  loadingMore={captainInternalLogLoadingMore}
                  hasMore={captainInternalLogHasMore}
                  totalPersistedCount={captainInternalLogTotalCount}
                  onRefresh={() => void refreshCaptainInternalLog()}
                  onLoadMore={loadMoreCaptainInternalLog}
                  onLoadFullMessage={loadFullCaptainInternalMessage}
                />
              </div>
            )}

            {(hasOpenedFilesView || sidePanelTab === "files") && (
              <div
                className={
                  sidePanelTab === "files"
                    ? "flex-1 flex flex-col min-w-0 min-h-0 bg-background text-foreground"
                    : "hidden"
                }
              >
                <WorkspaceFilesView
                  sessionId={session.id}
                  workspaceDir={
                    session.remote_working_dir ||
                    pendingRemoteWorkingDir ||
                    session.worktree_path ||
                    projectWorkingDir
                  }
                  remoteWorkerName={
                    effectiveWorkerNodeId
                      ? activeWorkerNode?.name ?? "Remote worker"
                      : null
                  }
                  remoteWorkerKind={
                    effectiveWorkerNodeId ? activeWorkerNode?.kind ?? null : null
                  }
                  isRemoteHermes={activeAgent?.transport === "hermes-gateway"}
                  requestedFile={workspaceFileRequest}
                  isVisible={showSidePanel && sidePanelTab === "files"}
                  modifiedFiles={modifiedFilesByPath}
                  onConsumeRequestedFile={() => setWorkspaceFileRequest(null)}
                  onClose={() => setShowSidePanel(false)}
                  onQuoteSelection={
                    isReadOnlyChildSession
                      ? undefined
                      : ({ text, filePath }) =>
                          handleQuoteSelection(`[${filePath}] ${text}`)
                  }
                />
              </div>
            )}

            {(hasOpenedTerminalPanel || sidePanelTab === "terminal") && (
              <div
                className={
                  sidePanelTab === "terminal"
                    ? "flex-1 flex flex-col min-w-0 min-h-0 bg-background text-foreground"
                    : "hidden"
                }
              >
                <Suspense
                  fallback={
                    <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Loading terminal...</span>
                    </div>
                  }
                >
                  <LazyTerminalPanel
                    sessionId={session.id}
                    workingDir={
                      session.remote_working_dir ||
                      pendingRemoteWorkingDir ||
                      session.worktree_path ||
                      projectWorkingDir ||
                      undefined
                    }
                    remoteWorkerName={
                      effectiveWorkerNodeId
                        ? activeWorkerNode?.name ?? "Remote worker"
                        : null
                    }
                    remoteWorkerKind={
                      effectiveWorkerNodeId
                        ? activeWorkerNode?.kind ?? null
                        : null
                    }
                    isVisible={showSidePanel && sidePanelTab === "terminal"}
                    onActiveCountChange={setActiveTerminalCount}
                  />
                </Suspense>
              </div>
            )}

            {(hasOpenedScreenPanel || sidePanelTab === "screen") && (
              <div
                className={
                  sidePanelTab === "screen"
                    ? "flex-1 flex flex-col min-w-0 min-h-0 bg-background text-foreground"
                    : "hidden"
                }
              >
                <Suspense
                  fallback={
                    <div className="flex-1 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>Loading screen viewer...</span>
                    </div>
                  }
                >
                  <LazyScreenPanel
                    sessionId={session.id}
                    isVisible={showSidePanel && sidePanelTab === "screen"}
                    remoteWorkerName={
                      effectiveWorkerNodeId
                        ? activeWorkerNode?.name ?? "Remote worker"
                        : null
                    }
                    initialStatus={screenStatus}
                    onStatusChange={setScreenStatus}
                  />
                </Suspense>
              </div>
            )}

            {sidePanelTab === "files" ||
            sidePanelTab === "terminal" ||
            sidePanelTab === "screen" ||
            sidePanelTab === "launcher" ||
            (sidePanelTab === "captain-log" && isCaptainSession)
              ? null
              : sidePanelTab === "console" ? (
              <AcpConsolePanel
                entries={consoleEntries}
                sessionId={session.id}
                autoScroll={activeSettings.autoScrollChat}
              />
            ) : sidePanelTab === "changes" ? (
              <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
                <DiffReviewPanel
                  changes={reviewChanges}
                  focusedPath={focusedDiffPath}
                  focusRequestId={focusedDiffRequestId}
                  branch={reviewDiffView?.branch ?? null}
                  baseBranch={reviewDiffView?.baseBranch ?? null}
                  mergeBase={reviewDiffView?.mergeBase ?? null}
                  diffScope={reviewDiffView?.scope}
                  onChangeDiffScope={(nextScope) => {
                    setReviewDiffScope(nextScope);
                    turnScopedChangesRef.current = [];
                    void refreshSessionDiffRef.current(session.id, nextScope, {
                      preserveTurnChanges: false,
                    });
                  }}
                  diffError={reviewDiffError}
                  fileMeta={reviewDiffView?.fileMeta ?? null}
                  worktrees={reviewDiffView?.worktrees ?? []}
                  selectedWorktreeTaskId={selectedReviewWorktreeTaskId}
                  onSelectWorktree={selectReviewWorktree}
                  gitActionsDisabled={
                    selectedReviewWorktreeTaskId !== null ||
                    reviewDiffView?.isGit === false ||
                    (reviewDiffView != null &&
                      reviewDiffView.files.length === 0 &&
                      reviewChanges.length > 0)
                  }
                  remoteWorkerName={
                    effectiveWorkerNodeId
                      ? activeWorkerNode?.name ?? "Remote worker"
                      : null
                  }
                  remoteWorkerKind={
                    effectiveWorkerNodeId ? activeWorkerNode?.kind ?? null : null
                  }
                  remoteWorkingDir={
                    session.remote_working_dir ?? pendingRemoteWorkingDir ?? null
                  }
                  isRefreshing={isRefreshingDiff}
                  onRefresh={async () => {
                    void refreshSessionGitBranch(session.id);
                    turnScopedChangesRef.current = [];
                    await refreshSessionDiff(session.id, undefined, {
                      preserveTurnChanges: false,
                    });
                  }}
                  onLoadLargeFileDiff={
                    typeof getSessionGitFileDiff === "function" ||
                    typeof getSessionWorktreeGitFileDiff === "function"
                      ? async (filePath) => {
                          const worktreeTaskId =
                            selectedReviewWorktreeTaskIdRef.current;
                          const loaded =
                            worktreeTaskId &&
                            typeof getSessionWorktreeGitFileDiff === "function"
                              ? await getSessionWorktreeGitFileDiff(
                                  session.id,
                                  worktreeTaskId,
                                  filePath,
                                  reviewDiffScopeRef.current,
                                  loadHideWhitespace(),
                                )
                              : typeof getSessionGitFileDiff === "function"
                                ? await getSessionGitFileDiff(
                                    session.id,
                                    filePath,
                                    reviewDiffScopeRef.current,
                                    loadHideWhitespace(),
                                  )
                                : null;
                          if (!loaded) return null;
                          setReviewChanges((prev) =>
                            prev.map((item) =>
                              item.path === filePath ? loaded : item,
                            ),
                          );
                          setReviewDiffView((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  files: prev.files.map((item) =>
                                    item.path === filePath ? loaded : item,
                                  ),
                                }
                              : prev,
                          );
                          return loaded;
                        }
                      : undefined
                  }
                  diffComments={isReadOnlyChildSession ? undefined : diffComments}
                  onDiffCommentsChange={
                    isReadOnlyChildSession ? undefined : setDiffComments
                  }
                  enableInlineComments={!isReadOnlyChildSession}
                  onHideWhitespaceChange={() => {
                    turnScopedChangesRef.current = [];
                    void refreshSessionDiffRef.current(session.id, undefined, {
                      preserveTurnChanges: false,
                    });
                  }}
                  onSendDiffComments={
                    isReadOnlyChildSession
                      ? undefined
                      : async (notes) => {
                          if (notes.length === 0) return;
                          const extraText = input.trim();
                          setDiffComments([]);
                          if (extraText) setInput("");
                          await send({
                            text: extraText,
                            attachments: [],
                            quotedSnippets: [],
                            browserComments: [],
                            diffComments: notes,
                          });
                        }
                  }
                  onRevertFile={
                    isReadOnlyChildSession
                      ? undefined
                      : async (filePath) => {
                          await revertDiffFile({
                            sessionId: session.id,
                            projectId: session.project_id,
                            filePath,
                          });
                          turnScopedChangesRef.current = [];
                          await refreshSessionDiffRef.current(
                            session.id,
                            undefined,
                            { preserveTurnChanges: false },
                          );
                        }
                  }
                  onRevertHunk={
                    isReadOnlyChildSession
                      ? undefined
                      : async (filePath, hunkPatch) => {
                          await revertDiffHunk({
                            sessionId: session.id,
                            projectId: session.project_id,
                            filePath,
                            hunkPatch,
                          });
                          turnScopedChangesRef.current = [];
                          await refreshSessionDiffRef.current(
                            session.id,
                            undefined,
                            { preserveTurnChanges: false },
                          );
                        }
                  }
                  onFixFailingChecks={
                    !isReadOnlyChildSession && session.project_id
                      ? () => handleFixFailingChecks()
                      : undefined
                  }
                  onAddressPrReviewComments={
                    !isReadOnlyChildSession && session.project_id
                      ? () => handleAddressPrReviewComments()
                      : undefined
                  }
                  checkpoints={checkpoints}
                  onRequestRestoreCheckpoint={
                    isReadOnlyChildSession
                      ? undefined
                      : (cp) => setRestoringCheckpoint(cp)
                  }
                  onCreateCheckpoint={
                    !isReadOnlyChildSession && session.worktree_path
                      ? handleCreateManualCheckpoint
                      : undefined
                  }
                  onCommit={
                    isReadOnlyChildSession
                      ? undefined
                      : async (msg) => {
                          const sha = await commitSessionChanges(session.id, msg);
                          setReviewDiffScope("auto");
                          await refreshSessionDiffRef.current(session.id, "auto", {
                            preserveTurnChanges: true,
                          });
                          return sha;
                        }
                  }
                  onGenerateCommitMessage={
                    isReadOnlyChildSession
                      ? undefined
                      : async () => {
                          const res = await generateCommitMessage({
                            sessionId: session.id,
                            projectId: session.project_id,
                            changes: reviewChanges,
                          });
                          return res.message;
                        }
                  }
                  onCreatePr={
                    !isReadOnlyChildSession && session.project_id
                      ? async () => {
                          const pid = session.project_id!;
                          const branch = await pushSessionGitBranch(session.id);
                          const binding = await getProjectSourceControl(pid);
                          const baseBranch = binding?.defaultBranch || "main";
                          const pr = await createPullRequest(
                            pid,
                            {
                              title: session.title || branch,
                              body: "",
                              headBranch: branch,
                              baseBranch,
                              isDraft: false,
                            },
                            session.id,
                          );
                          notifySessionSourceControlLinksChanged(session.id);
                          return `Created PR #${pr.number}: ${pr.title}`;
                        }
                      : undefined
                  }
                />
              </div>
            ) : sidePanelTab === "subagents" ? (
              <div className="flex-1 overflow-hidden">
                <SubagentPanel
                  runs={subagentRuns}
                  selectedId={selectedSubagentId}
                  onSelect={(id) => setSelectedSubagentId(id)}
                  sessionId={session.id}
                />
              </div>
            ) : sidePanelTab === "browser" ? (
              <BrowserPanel
                sessionId={session.id}
                state={browserState}
                isVisible={
                  isVisible &&
                  showSidePanel &&
                  sidePanelPresence.isVisible &&
                  sidePanelTab === "browser"
                }
                onStateChange={(next) =>
                  setBrowserState(normalizeBrowserState(next))
                }
                onAttachScreenshot={
                  isReadOnlyChildSession
                    ? undefined
                    : (att) => {
                        setAttachments((prev) => [...prev, att]);
                        composerInputRef.current?.focus();
                      }
                }
                onInspectElement={
                  isReadOnlyChildSession
                    ? undefined
                    : (comment) => {
                        setBrowserComments((prev) => [...prev, comment]);
                        composerInputRef.current?.focus();
                      }
                }
              />
            ) : (
              <AcpLogPanel
                entries={acpLogs}
                sessionId={session.id}
                autoScroll={activeSettings.autoScrollChat}
              />
            )}
            </PanelErrorBoundary>
          </aside>
          </>
          );
        })()}

        {isCaptainSession && !isPlanningDrawer && showCaptainWorkstreams && (
          <CaptainWorkstreamsDrawer
            workstreams={captainWorkstreams}
            loading={captainWorkstreamsLoading}
            onOpenSession={(wsId) => {
              if (isMobileViewport) {
                setShowCaptainWorkstreams(false);
              }
              onOpenSession?.(wsId);
            }}
            onReferenceWorkstream={(ws) => {
              attachWorkstreamRef(ws);
              if (isMobileViewport) {
                setShowCaptainWorkstreams(false);
                setIsMobileComposerExpanded(true);
              }
              focusComposerInput();
            }}
            onCancelWorkstream={(wsId) => void handleCancelCaptainWorkstream(wsId)}
            onDismissWorkstream={(wsId) =>
              void handleDismissCaptainWorkstream(wsId)
            }
            onRestoreWorkstream={(wsId) =>
              void handleRestoreCaptainWorkstream(wsId)
            }
            onMarkWorkstreamMerged={(wsId) =>
              void handleMarkCaptainWorkstreamMerged(wsId)
            }
            onReopenWorkstream={(wsId) =>
              void handleReopenCaptainWorkstream(wsId)
            }
            onClearCompleted={() => void handleClearCompletedCaptainWorkstreams()}
            onForceStartWorkstream={(wsId) =>
              void handleForceStartCaptainWorkstream(wsId)
            }
            onRefresh={() => void refreshCaptainWorkstreams()}
            onClose={() => setShowCaptainWorkstreams(false)}
          />
        )}

        {showTeamworkDrawer && activeTeamworkRun && (
          <>
            <button
              type="button"
              aria-label="Close teamwork board"
              tabIndex={-1}
              onClick={() => setShowTeamworkDrawer(false)}
              className="hidden max-lg:block max-lg:absolute max-lg:inset-0 max-lg:z-10 max-lg:bg-black/50 max-lg:cursor-default"
            />
            <TeamworkDrawer
            initialTab={teamworkDrawerTab}
            onTabChange={setTeamworkDrawerTab}
            hideNoteInput={
              activeTeamworkRun.status === "planning" ||
              activeTeamworkRun.status === "running" ||
              activeTeamworkRun.status === "synthesizing"
            }
            selectedWorkerTaskId={selectedWorkerTaskId}
            onSelectWorkerTaskId={setSelectedWorkerTaskId}
            run={activeTeamworkRun}
            tasks={teamworkTasks}
            notes={teamworkNotes}
            stats={teamworkStats}
            agents={agentConnections}
            workerNodes={workerNodes}
            autoScrollChat={activeSettings.autoScrollChat}
            onClose={() => setShowTeamworkDrawer(false)}
            onApprove={(runId) => {
              void approveTeamworkRun(runId).catch((e) => setError(String(e)));
            }}
            onResume={handleResumeTeamworkRun}
            onCancel={(runId) => {
              void cancelTeamworkRun(runId).catch((e) => setError(String(e)));
            }}
            onUpdateTask={(taskId, patch) => {
              void updateTeamworkTask(taskId, patch).catch((e) =>
                setError(String(e)),
              );
            }}
            onAddTask={(runId, task) => {
              void upsertTeamworkTask(runId, task).catch((e) =>
                setError(String(e)),
              );
            }}
            onDeleteTask={(taskId) => {
              void deleteTeamworkTask(taskId)
                .then(() =>
                  setTeamworkTasks((prev) => prev.filter((t) => t.id !== taskId)),
                )
                .catch((e) => setError(String(e)));
            }}
            onRetryTask={(taskId, role, agentId, configOptions, roleOverrides) => {
              void retryTeamworkTask(
                taskId,
                role,
                agentId,
                configOptions,
                roleOverrides,
              ).catch((e) => setError(String(e)));
            }}
            onSkipTask={(taskId) => {
              void skipTeamworkTask(taskId).catch((e) => setError(String(e)));
            }}
            mergingTaskIds={mergingTaskIds}
            mergeErrorsByTaskId={mergeErrorsByTaskId}
            onMergeWorktree={handleMergeWorktree}
            onSaveAsWorkflow={handleSaveAsWorkflowFromRun}
            onGateResolved={handleWorkflowGateResolved}
            onAddNote={(runId, content) => {
              void addTeamworkNote(runId, "handoff", content).catch((e) =>
                setError(String(e)),
              );
            }}
            onOpenWorkerSession={onOpenSession}
            workspaceDir={projectWorkingDir}
            onOpenWorkspaceFile={openWorkspaceFile}
            onUpdateRunRoles={async (runId, roles) => {
              try {
                const updated = await updateTeamworkRunConfig(runId, { roles });
                if (
                  updated &&
                  updated.id === runId &&
                  updated.session_id === sessionIdRef.current &&
                  activeTeamworkRunIdRef.current === runId
                ) {
                  setActiveTeamworkRun(updated);
                }
              } catch (e) {
                setError(String(e));
              }
            }}
            onSaveRunTeamAsPreset={async (name, roles) => {
              try {
                const saved = await createTeamPreset({
                  name,
                  description: `Saved from teamwork run`,
                  projectId: session.project_id ?? null,
                  roles,
                  maxParallelWorkers: teamworkConfig.maxParallelWorkers,
                  maxRetries: teamworkConfig.maxRetries,
                  autoRunPlan: teamworkConfig.autoRunPlan,
                  autoApproveWorkers: teamworkConfig.autoApproveWorkers,
                  autoMergeWorktrees: teamworkConfig.autoMergeWorktrees !== false,
                  isDefault: false,
                });
                setTeamPresets((prev) => [saved, ...prev]);
              } catch (e) {
                setError(String(e));
              }
            }}
          />
          </>
        )}
      </div>

      {showAgents && (
        <AgentConnectionPanel
          onClose={() => {
            setShowAgents(false);
            loadAgents();
            if (selectedAgentId) {
              setIsConnectingAgent(true);
              connectAcpSession(session.id)
                .then(setConfigOptions)
                .catch((err) => setError(String(err)))
                .finally(() => setIsConnectingAgent(false));
            }
          }}
        />
      )}
      {previewImage && (
        <div
          role="dialog"
          aria-label={previewImage.alt}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
          onClick={() => setPreviewImage(null)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setPreviewImage(null);
          }}
        >
          <button
            type="button"
            aria-label="Close image preview"
            onClick={() => setPreviewImage(null)}
            className="absolute top-4 right-4 p-2 rounded-full bg-black/60 text-foreground hover:bg-black/80"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={previewImage.src}
            alt={previewImage.alt}
            onClick={(e) => e.stopPropagation()}
            className="max-h-[90vh] max-w-[90vw] rounded-lg shadow-2xl object-contain"
          />
        </div>
      )}
      {viewingComments && (
        <div
          role="dialog"
          aria-label="Comments"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
          onClick={() => setViewingComments(null)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setViewingComments(null);
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-border bg-card text-foreground shadow-2xl overflow-hidden"
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-border">
              <h3 className="text-sm font-semibold">Comments</h3>
              <button
                type="button"
                aria-label="Close comments"
                onClick={() => setViewingComments(null)}
                className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4 space-y-3 max-h-[70vh] overflow-y-auto">
              <div className="text-xs font-medium text-muted-foreground">
                Artifact Comments
              </div>
              {viewingComments.comments.map((c) => (
                <div
                  key={c.id}
                  className="rounded-xl border border-border bg-muted/40 p-3 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Globe className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                      <span className="text-xs font-semibold text-foreground/90 truncate">
                        {c.title || c.url || "Browser page"}
                      </span>
                    </div>
                    {viewingComments.editable && (
                      <button
                        type="button"
                        onClick={() => {
                          const next = viewingComments.comments.filter(
                            (item) => item.id !== c.id,
                          );
                          setBrowserComments(next);
                          if (next.length === 0) setViewingComments(null);
                          else
                            setViewingComments({
                              comments: next,
                              editable: true,
                            });
                        }}
                        className="text-[11px] text-muted-foreground hover:text-red-400"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                  <div className="border-l-2 border-border pl-2.5 space-y-1.5">
                    {c.text && (
                      <div className="text-xs text-muted-foreground truncate">
                        {c.text}
                      </div>
                    )}
                    {c.screenshotBase64 && (
                      <div className="rounded-lg border border-border bg-muted/40 p-1.5 inline-block">
                        <img
                          src={`data:image/png;base64,${c.screenshotBase64}`}
                          alt={c.text || c.selector}
                          className="max-h-24 rounded object-contain"
                        />
                      </div>
                    )}
                    <div className="text-[11px] font-mono text-muted-foreground truncate">
                      {c.selector}
                    </div>
                  </div>
                  {c.comment && (
                    <div className="text-sm font-medium text-foreground pt-0.5">
                      {c.comment}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {viewingDiffComments && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Diff Review Notes"
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
          onClick={() => setViewingDiffComments(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-2xl border border-border bg-card text-foreground shadow-2xl overflow-hidden"
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-border">
              <div className="flex items-center gap-2">
                <FileDiff className="h-4 w-4 text-sky-400" />
                <h3 className="text-sm font-semibold">Diff Review Notes</h3>
              </div>
              <button
                type="button"
                aria-label="Close diff review notes"
                onClick={() => setViewingDiffComments(null)}
                className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-accent"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="p-4 space-y-3 max-h-[70vh] overflow-y-auto">
              {viewingDiffComments.comments.map((c) => (
                <div
                  key={c.id}
                  className="rounded-xl border border-border bg-muted/40 p-3 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <FileDiff className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                      <span className="text-xs font-mono font-semibold text-foreground/90 truncate">
                        {c.filePath}:{formatDiffLineRange(c)}
                      </span>
                    </div>
                    {viewingDiffComments.editable && (
                      <button
                        type="button"
                        onClick={() => {
                          const next = viewingDiffComments.comments.filter(
                            (item) => item.id !== c.id,
                          );
                          setDiffComments(next);
                          if (next.length === 0) setViewingDiffComments(null);
                          else
                            setViewingDiffComments({
                              comments: next,
                              editable: true,
                            });
                        }}
                        className="text-[11px] text-muted-foreground hover:text-red-400 shrink-0"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                  {c.codeSnippet && (
                    <pre className="rounded-lg border border-border/70 bg-[hsl(var(--code-bg))] px-2.5 py-1.5 font-mono text-[11px] leading-4 overflow-x-auto text-foreground/85">
                      {c.codeSnippet}
                    </pre>
                  )}
                  {c.comment && (
                    <div className="text-sm font-medium text-foreground pt-0.5 whitespace-pre-wrap break-words">
                      {c.comment}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {showDelegateModal && onDelegateToAgent && (
        <DelegateModal
          agents={agentConnections}
          defaultAgentId={selectedAgentId}
          hasProject={Boolean(session.project_id)}
          onDelegate={onDelegateToAgent}
          onClose={() => setShowDelegateModal(false)}
        />
      )}
      {pendingTeamworkGoal !== null && activeTeamworkRun && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) {
              setInput(pendingTeamworkGoal);
              setPendingTeamworkGoal(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm new teamwork run"
            className="w-full max-w-md rounded-xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-border flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
                <h3 className="text-sm font-semibold truncate">
                  Replace existing team plan?
                </h3>
              </div>
              <button
                type="button"
                aria-label="Close confirm new teamwork run"
                onClick={() => {
                  setInput(pendingTeamworkGoal);
                  setPendingTeamworkGoal(null);
                }}
                className="text-muted-foreground hover:text-foreground p-0.5 rounded"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="p-5 space-y-3 text-xs text-muted-foreground leading-relaxed">
              <p>
                {activeTeamworkRun.status === "planning" ||
                activeTeamworkRun.status === "awaiting_approval" ||
                activeTeamworkRun.status === "running" ||
                activeTeamworkRun.status === "synthesizing" ? (
                  <>
                    This chat currently has an active Teamwork plan (
                    <span className="font-medium text-foreground">
                      {activeTeamworkRun.status.replace("_", " ")}
                    </span>
                    ). Starting a new Teamwork run will cancel and replace the
                    current Team Board.
                  </>
                ) : (
                  <>
                    This chat already has a Teamwork run (
                    <span className="font-medium text-foreground">
                      {activeTeamworkRun.status}
                    </span>
                    ). Starting a new Teamwork run will replace the existing Team
                    Board in this chat.
                  </>
                )}
              </p>
              <div className="rounded-lg border border-border/70 bg-background/60 px-3 py-2 text-[11px] text-foreground line-clamp-3">
                {pendingTeamworkGoal}
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-border bg-card/40 flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setInput(pendingTeamworkGoal);
                  setPendingTeamworkGoal(null);
                }}
              >
                Cancel
              </Button>

              {activeTeamworkRun.status === "awaiting_approval" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    const goal = pendingTeamworkGoal;
                    setPendingTeamworkGoal(null);
                    try {
                      const updated = await refineTeamworkPlan(
                        activeTeamworkRun.id,
                        goal,
                      );
                      if (
                        updated &&
                        updated.session_id === sessionIdRef.current &&
                        activeTeamworkRunIdRef.current === updated.id
                      ) {
                        setActiveTeamworkRun(updated);
                        setTeamPresetModalState(null);
                        setTeamworkDrawerTab("board");
                        setShowTeamworkDrawer(true);
                      }
                    } catch (e) {
                      setError(String(e));
                    }
                  }}
                >
                  Refine Current Plan
                </Button>
              )}

              {(activeTeamworkRun.status === "planning" ||
                activeTeamworkRun.status === "running" ||
                activeTeamworkRun.status === "synthesizing") && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    const goal = pendingTeamworkGoal;
                    setPendingTeamworkGoal(null);
                    try {
                      await addTeamworkNote(
                        activeTeamworkRun.id,
                        "handoff",
                        goal,
                      );
                      setTeamworkDrawerTab("feed");
                      setShowTeamworkDrawer(true);
                    } catch (e) {
                      setError(String(e));
                    }
                  }}
                >
                  Send as Steering Note
                </Button>
              )}

              {(activeTeamworkRun.status === "completed" ||
                activeTeamworkRun.status === "failed" ||
                activeTeamworkRun.status === "cancelled") && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    const goal = pendingTeamworkGoal;
                    setPendingTeamworkGoal(null);
                    setTeamworkEnabled(false);
                    setTeamPresetModalState(null);
                    try {
                      await createMessage(session.id, "user", goal);
                      await loadMessages();
                      if (selectedAgentId) {
                        setIsLoading(true);
                        await sendPrompt(session.id, goal, undefined);
                        await loadMessages();
                      }
                    } catch (e) {
                      setError(String(e));
                    } finally {
                      setIsLoading(false);
                    }
                  }}
                >
                  Send as Normal Chat
                </Button>
              )}

              <Button
                type="button"
                variant={
                  activeTeamworkRun.status === "planning" ||
                  activeTeamworkRun.status === "awaiting_approval" ||
                  activeTeamworkRun.status === "running" ||
                  activeTeamworkRun.status === "synthesizing"
                    ? "destructive"
                    : "default"
                }
                size="sm"
                onClick={async () => {
                  const goal = pendingTeamworkGoal;
                  setPendingTeamworkGoal(null);
                  setTeamworkCanvasTab("chat");
                  clearUserFollowPause();
                  isNearBottomRef.current = true;
                  pendingScrollRestoreRef.current = null;
                  setShowJumpToLatest(false);
                  setHasUnreadBelow(false);
                  pendingForceScrollToBottomRef.current = true;
                  scrollToBottomInstant();
                  try {
                    if (
                      activeTeamworkRun.status === "planning" ||
                      activeTeamworkRun.status === "awaiting_approval" ||
                      activeTeamworkRun.status === "running" ||
                      activeTeamworkRun.status === "synthesizing"
                    ) {
                      await Promise.resolve(
                        cancelTeamworkRun(activeTeamworkRun.id),
                      ).catch(() => {});
                    }
                    setPendingTeamworkGoal(null);
                    setTeamPresetModalState(null);
                    onTeamworkStarted?.();
                    const useAutoRoles =
                      Boolean(teamworkConfig.autoRoles) &&
                      !teamworkConfig.presetId;
                    const inheritedConfigOptions: Record<string, string> = {};
                    for (const opt of configOptions) {
                      if (opt.id && opt.currentValue) {
                        inheritedConfigOptions[opt.id] = opt.currentValue;
                      }
                    }
                    const effectiveTeamworkWorkerNodeId =
                      selectedWorkerNodeId ?? session.worker_node_id ?? null;
                    if (
                      selectedWorkerNodeId &&
                      session.worker_node_id !== selectedWorkerNodeId
                    ) {
                      const boundSession = await handoffSessionWorker({
                        sessionId: session.id,
                        targetWorkerNodeId: selectedWorkerNodeId,
                        remoteWorkingDir: pendingRemoteWorkingDir,
                        remoteSyncMode: pendingRemoteSyncMode,
                        agentConnectionId: selectedRemoteAgentId || null,
                        contextMode: "fresh",
                        saveProjectMapping:
                          pendingRemoteSyncMode === "existing_path",
                      });
                      onSessionUpdated?.(boundSession);
                    }
                    const run = await startTeamworkRun({
                      sessionId: session.id,
                      goalPrompt: goal,
                      presetId: useAutoRoles ? null : teamworkConfig.presetId,
                      roles: useAutoRoles ? undefined : teamworkConfig.roles,
                      maxParallelWorkers: teamworkConfig.maxParallelWorkers,
                      maxRetries: teamworkConfig.maxRetries,
                      autoRunPlan: teamworkConfig.autoRunPlan,
                      autoApproveWorkers: teamworkConfig.autoApproveWorkers,
                      autoMergeWorktrees:
                        teamworkConfig.autoMergeWorktrees !== false,
                      autoRoles: useAutoRoles,
                      inheritedConfigOptions,
                      workerNodeId: effectiveTeamworkWorkerNodeId,
                      remoteWorkingDir:
                        session.remote_working_dir ??
                        pendingRemoteWorkingDir ??
                        null,
                      remoteSyncMode:
                        ((session.remote_sync_mode ??
                          pendingRemoteSyncMode ??
                          null) as import("../types").RemoteSyncMode | null),
                    });
                    if (
                      sessionIdRef.current !== session.id ||
                      run.session_id !== session.id
                    ) {
                      return;
                    }
                    pendingForceScrollToBottomRef.current = true;
                    setActiveTeamworkRun(run);
                    setTeamworkTasks([]);
                    setTeamworkNotes([]);
                    setTeamworkStats(null);
                    setTeamPresetModalState(null);
                    setTeamworkDrawerTab("board");
                    setShowTeamworkDrawer(true);
                    void loadMessages();
                    clearUserFollowPause();
                    isNearBottomRef.current = true;
                    setShowJumpToLatest(false);
                    setHasUnreadBelow(false);
                    scrollToBottomInstant();
                  } catch (e) {
                    setError(String(e));
                  }
                }}
              >
                Start New Run
              </Button>
            </div>
          </div>
        </div>
      )}

      <TeamPresetModal
        open={Boolean(teamPresetModalState)}
        mode={teamPresetModalState?.mode ?? "create"}
        initialPreset={teamPresetModalState?.preset ?? null}
        initialConfig={teamPresetModalState?.seedConfig ?? null}
        initialExpandedRoleIdx={
          teamPresetModalState?.initialExpandedRoleIdx ?? null
        }
        createSubmitLabel={t("teamwork:presetModal.actions.saveAndSelect")}
        agents={agentConnections}
        workerNodes={workerNodes}
        projectId={session.project_id ?? null}
        defaultAgentId={selectedAgentId}
        defaultAgentConfigOptions={configOptions}
        onSave={async (input: TeamPresetInput, existingId?: string | null) => {
          const saved = existingId
            ? await updateTeamPreset(existingId, input)
            : await createTeamPreset(input);
          setTeamPresets((prev) => {
            const idx = prev.findIndex((p) => p.id === saved.id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = saved;
              return next;
            }
            return [saved, ...prev];
          });
          if (!existingId || teamworkConfig.presetId === saved.id) {
            applyTeamPresetToConfig(saved);
          }
          return saved;
        }}
        onDelete={async (id) => {
          await deleteTeamPreset(id);
          setTeamPresets((prev) => prev.filter((p) => p.id !== id));
          if (teamworkConfig.presetId === id) {
            setTeamworkConfig((prev) => ({
              ...prev,
              presetId: null,
              autoRoles: true,
            }));
          }
        }}
        onClose={() => setTeamPresetModalState(null)}
      />

      {contextTransferRequest && (
        <ContextTransferModal
          open={true}
          switchKind={contextTransferRequest.kind}
          fromLabel={contextTransferRequest.fromLabel}
          toLabel={contextTransferRequest.toLabel}
          messageCount={conversationStats.messageCount}
          estimatedTokens={conversationStats.estimatedTokens}
          pendingTurn={pendingTurnPreflight}
          onGenerateSummary={() => generateSessionHandoffSummary(session.id)}
          onConfirm={(opts) =>
            executeContextSwitch(contextTransferRequest, opts)
          }
          onClose={() => setContextTransferRequest(null)}
        />
      )}

      <WorktreeTrustModal
        open={trustModalOpen}
        repoRoot={
          worktreeSetupState.repoRoot ?? worktreeConfig?.repoRoot ?? ""
        }
        yamlSource={worktreeConfig?.yamlSource}
        setupCommands={
          worktreeSetupState.setupCommands ??
          worktreeConfig?.setupCommands ??
          []
        }
        teardownCommands={
          worktreeSetupState.teardownCommands ??
          worktreeConfig?.teardownCommands ??
          []
        }
        hooksHash={
          worktreeSetupState.hooksHash ?? worktreeConfig?.hooksHash
        }
        trustStatus={worktreeConfig?.trustStatus ?? "untrusted"}
        onApprove={handleApproveWorktreeTrust}
        onClose={() => setTrustModalOpen(false)}
      />

      <CheckpointRestoreModal
        checkpoint={isReadOnlyChildSession ? null : restoringCheckpoint}
        onRestored={() => {
          void refreshWorktreeState();
        }}
        onClose={() => setRestoringCheckpoint(null)}
      />
    </div>
  );
}
