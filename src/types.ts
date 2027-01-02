export type PermissionPolicy = "ask" | "allow_all";

export type SecretsAccessMode = "enabled" | "disabled";

export type PermissionScope =
  | "once"
  | "session_tool"
  | "session_all"
  | "project_tool"
  | "project_all"
  | "global_tool";

export interface PermissionRule {
  id: string;
  scope: string;
  project_id: string | null;
  tool_name: string;
  created_at: string;
}

export type ProjectLifecycleStatus = "active" | "paused" | "archived";

export type ProjectHealthState =
  | "needs_you"
  | "busy"
  | "queued_paused"
  | "idle"
  | "paused"
  | "archived";

export interface UpdateProjectMetadataInput {
  lifecycleStatus?: ProjectLifecycleStatus;
  pinned?: boolean;
  groupName?: string | null;
  sortOrder?: number;
  accentColor?: string | null;
}

export interface ProjectActivitySessionRef {
  sessionId: string;
  title: string;
  isTeamwork: boolean;
  hasPendingPermission: boolean;
  parentSessionId?: string | null;
  teamworkRunId?: string | null;
  teamworkRunStatus?: string | null;
  teamworkTaskKey?: string | null;
  teamworkRole?: string | null;
  teamworkTaskStatus?: string | null;
  isQueued?: boolean;
  queueItemId?: string | null;
  queuePosition?: number | null;
  queueReason?: WorkstreamQueueReason | string | null;
  queueReasonDetail?: string | null;
}

export interface ProjectActivityTaskRef {
  taskId: string;
  title: string;
  status: string;
  sessionId: string | null;
  worktreeBranch: string | null;
  prUrl: string | null;
}

export interface ProjectActivityPermissionRef {
  requestId: string;
  sessionId: string;
  projectId: string | null;
  toolName: string;
  eventPayload: PermissionRequestEvent | Record<string, unknown>;
}

export interface ReadyWorkstreamBrief {
  sessionId: string;
  parentSessionId: string;
  title: string;
  worktreeBranch: string | null;
  worktreePath: string | null;
  updatedAt: string;
}

export interface ProjectActivitySummary {
  projectId: string;
  lifecycleStatus: ProjectLifecycleStatus;
  pinned: boolean;
  groupName: string | null;
  sortOrder: number;
  accentColor: string | null;
  runningSessionsCount: number;
  runningTasksCount: number;
  queuedTasksCount: number;
  queuedWorkstreamsCount?: number;
  needsReviewTasksCount: number;
  pendingPermissionsCount: number;
  workflowGatesCount?: number;
  pendingQuestionsCount?: number;
  blockedTeamworkCount?: number;
  actionNotificationsCount?: number;
  needsAttentionCount: number;
  readyWorkstreamsCount?: number;
  readyWorkstreams?: ReadyWorkstreamBrief[];
  lastActivityAt: string;
  autoStart: boolean;
  maxConcurrency: number;
  healthState: ProjectHealthState;
  activeSessions: ProjectActivitySessionRef[];
  runningTasks: ProjectActivityTaskRef[];
  needsReviewTasks: ProjectActivityTaskRef[];
  pendingPermissions: ProjectActivityPermissionRef[];
}

export interface CrossProjectQueuedTask extends QueuedTask {
  projectName: string;
  projectLifecycleStatus: ProjectLifecycleStatus | string;
  projectAccentColor: string | null;
}

export interface GlobalTaskQueueState {
  globalPaused: boolean;
}

export type NotificationUrgency = "info" | "action_needed";

export interface Notification {
  id: string;
  projectId: string | null;
  sessionId: string | null;
  kind: string;
  urgency: NotificationUrgency;
  title: string;
  body: string;
  actionPayloadJson: string | null;
  readAt: string | null;
  dismissedAt: string | null;
  createdAt: string;
}

export interface ListNotificationsFilter {
  unreadOnly?: boolean;
  includeDismissed?: boolean;
  includeSnoozed?: boolean;
  urgency?: NotificationUrgency;
  projectId?: string;
  sessionId?: string;
  limit?: number;
}

export interface CreateNotificationInput {
  projectId?: string | null;
  sessionId?: string | null;
  kind?: string;
  urgency?: NotificationUrgency;
  title: string;
  body?: string;
  actionPayloadJson?: string | null;
}

export type ActionNeededKind =
  | "pending_permission"
  | "workflow_approval_gate"
  | "pending_question"
  | "teamwork_blocked"
  | "task_needs_review"
  | "agent_notification";

export interface WorkflowGateArtifactPreview {
  path: string;
  name: string;
  kind: "markdown" | "text" | "image" | "binary" | "missing" | string;
  sizeBytes?: number | null;
  snippet?: string | null;
  truncated?: boolean;
  exists: boolean;
}

export interface WorkflowGateSummaryPill {
  stepId: string;
  kind: "check" | "review" | "loop" | "agent" | string;
  label: string;
  tone: "passed" | "failed" | "warning" | "info" | string;
  detail?: string | null;
  exitCode?: number | null;
  verdict?: string | null;
  iteration?: number | null;
  maxIterations?: number | null;
}

export interface WorkflowGateActionOption {
  enabled: boolean;
  label: string;
  routeTo?: string | null;
}

export interface WorkflowGateAvailableActions {
  approve: WorkflowGateActionOption;
  requestChanges: WorkflowGateActionOption;
  abort: WorkflowGateActionOption;
}

export interface WorkflowApprovalGateActionPayload {
  runId: string;
  taskId: string;
  taskKey: string;
  sessionId?: string | null;
  workflowId?: string | null;
  workflowSlug?: string | null;
  workflowName?: string | null;
  stageId?: string | null;
  stageName?: string | null;
  title: string;
  prompt: string;
  summary?: string | null;
  previewArtifacts: WorkflowGateArtifactPreview[];
  upstreamOutputs: Record<string, unknown>;
  summaryPills: WorkflowGateSummaryPill[];
  availableActions: WorkflowGateAvailableActions;
  timeoutHours?: number | null;
  createdAt: string;
}

export type WorkflowGateDecision = "approve" | "request_changes" | "abort";

export interface ResolveWorkflowGateInput {
  runId: string;
  taskId: string;
  decision: WorkflowGateDecision | "rework" | "reject" | "cancel" | string;
  note?: string | null;
  routeTo?: string | null;
}

export interface ResolveWorkflowGateResult {
  runId: string;
  taskId: string;
  taskKey: string;
  decision: WorkflowGateDecision | string;
  note?: string | null;
  routedToTaskKey?: string | null;
  resetTaskKeys: string[];
  alreadyResolved: boolean;
  taskStatus: TeamworkTaskStatus | string;
  runStatus: TeamworkRunStatus | string;
  run: TeamworkRun;
  task: TeamworkTask;
}

export interface WorkflowGateAwaitingEvent
  extends WorkflowApprovalGateActionPayload {
  projectId?: string | null;
}

export interface WorkflowGateResolvedEvent {
  runId: string;
  taskId: string;
  taskKey: string;
  decision: WorkflowGateDecision | string;
  note?: string | null;
  routedToTaskKey?: string | null;
  taskStatus: TeamworkTaskStatus | string;
  runStatus: TeamworkRunStatus | string;
  sessionId?: string | null;
  projectId?: string | null;
}

export interface PendingPermissionActionPayload {
  requestId: string;
  sessionId: string;
  parentSessionId?: string | null;
  toolName: string;
  eventPayload?: PermissionRequestEvent | Record<string, unknown> | null;
}

export type PendingQuestionEntry =
  | string
  | {
      question?: string;
      header?: string;
      options?: Array<string | { label?: string; value?: string; description?: string }>;
      multiSelect?: boolean;
    };

export interface PendingQuestionActionPayload {
  sessionId: string;
  messageId: string;
  questions:
    | PendingQuestionEntry[]
    | {
        questions?: PendingQuestionEntry[];
        question?: string;
        header?: string;
        options?: Array<string | { label?: string; value?: string; description?: string }>;
        multiSelect?: boolean;
      };
}

export interface TeamworkBlockedActionPayload {
  runId: string;
  taskId: string | null;
  taskKey?: string | null;
  role?: string | null;
  taskStatus: string;
  runStatus: string;
  sessionId: string;
  workerSessionId?: string | null;
  worktreeMergeError?: string | null;
  resultSummary?: string | null;
  reworkFeedback?: string | null;
  runError?: string | null;
  canRetry: boolean;
  canResume: boolean;
}

export interface TaskNeedsReviewActionPayload {
  taskId: string;
  title: string;
  status: string;
  sessionId?: string | null;
  worktreeBranch?: string | null;
  prUrl?: string | null;
  diffSummaryJson?: string | null;
  summary?: string | null;
}

export interface AgentNotificationActionPayload {
  notificationId: string;
  kind: string;
  urgency: NotificationUrgency;
  title: string;
  body: string;
  actionPayloadJson?: string | null;
  readAt?: string | null;
}

export interface ActionNeededItem {
  id: string;
  kind: ActionNeededKind;
  projectId: string | null;
  projectName: string | null;
  projectAccentColor: string | null;
  sessionId: string | null;
  sessionTitle: string | null;
  originConnectorId?: string | null;
  originPlatform?: string | null;
  title: string;
  subtitle: string | null;
  createdAt: string;
  payload:
    | PendingPermissionActionPayload
    | WorkflowApprovalGateActionPayload
    | PendingQuestionActionPayload
    | TeamworkBlockedActionPayload
    | TaskNeedsReviewActionPayload
    | AgentNotificationActionPayload
    | Record<string, unknown>;
}

export interface SnoozedSessionRef {
  sessionId: string;
  projectId: string | null;
  projectName: string | null;
  title: string;
  snoozedUntil: string;
  originConnectorId?: string | null;
  originPlatform?: string | null;
}

export interface InboxSummary {
  actionNeededCount: number;
  unreadNotificationsCount: number;
  totalBadgeCount: number;
  snoozedSessionsCount: number;
  actionNeeded: ActionNeededItem[];
  snoozedSessions: SnoozedSessionRef[];
  dismissedActionItemIds?: string[];
}

export type PermissionDecision =
  | "allow_once"
  | "allow_session"
  | "allow_session_all"
  | "deny";

export interface AnswerSessionQuestionResult {
  sessionId: string;
  messageId: string;
  answered: boolean;
}

export interface ReplyToNotificationResult {
  notification: Notification;
  sessionId: string;
  messageId: string;
}

export interface InboxUpdatedEvent {
  reason: string;
  projectId: string | null;
  sessionId: string | null;
}

export type SessionWakeReason = "manual" | "timer_due" | "blocking_permission";

export interface SessionSnoozeUpdatedEvent {
  sessionId: string;
  projectId: string | null;
  snoozedUntil: string | null;
  wakeReason: SessionWakeReason | null;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  instructions: string;
  working_dir: string;
  default_agent_connection_id: string | null;
  default_config_options: string;
  permission_policy: PermissionPolicy;
  secrets_access_mode?: SecretsAccessMode | null;
  default_use_worktree?: boolean | null;
  worktreeBaseBranch?: string | null;
  memory_provider?: string | null;
  memory_bank_id?: string | null;
  enabled_mcp_server_ids?: string;
  lifecycle_status?: ProjectLifecycleStatus;
  pinned?: boolean;
  group_name?: string | null;
  sort_order?: number;
  accent_color?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Skill {
  id: string;
  project_id: string;
  name: string;
  content: string;
  created_at: string;
}

export type RemoteSyncMode = "existing_path" | "git_bundle" | "none";

export type SessionKind = "standard" | "captain" | "planning" | "helper";

export type MessageVisibility = "visible" | "internal";

export type CaptainMessageKind =
  | "update"
  | "summary"
  | "alert"
  | "milestone"
  | "question"
  | "fallback"
  | "loop_guard";

export type CaptainTurnKind = "user" | "wakeup" | "nudge";

export type CaptainState =
  | "idle"
  | "thinking"
  | "delegating"
  | "waiting_on_children"
  | "awaiting_user";

export interface CaptainSuggestedAction {
  label: string;
  prompt: string;
}

export interface CaptainMessageMetadata {
  captainMessageKind?: CaptainMessageKind;
  title?: string | null;
  relatedSessionIds?: string[];
  relatedSessionId?: string | null;
  turnKind?: CaptainTurnKind;
  notificationId?: string | null;
  suggestedActions?: CaptainSuggestedAction[];
}

export interface CaptainMessageEvent {
  sessionId: string;
  message: Message;
}

export interface ActedCaptainCardRecord {
  sessionId: string;
  messageId: string;
  actedAt: number;
  selectedLabel?: string | null;
}

export interface CaptainStatusEvent {
  sessionId: string;
  state: CaptainState;
  summary: string;
  activeChildCount: number;
  activeTurnKind: CaptainTurnKind | null;
  consecutiveWakeups: number;
  loopGuardPaused: boolean;
  updatedAt: string;
}

export interface CaptainInternalTraceEvent {
  sessionId: string;
  turnId: string;
  turnKind: CaptainTurnKind;
  traceType: string;
  summary: string;
  payload: unknown;
  timestamp: string;
}

export interface CaptainInternalMessageItem {
  id: string;
  sessionId: string;
  role: string;
  content: string;
  attachments: string;
  visibility: string;
  metadataJson?: string | null;
  createdAt: string;
  summary?: string | null;
  contentTruncated: boolean;
  contentBytes: number;
}

export interface CaptainInternalMessagesPage {
  items: CaptainInternalMessageItem[];
  hasMore: boolean;
  totalCount: number;
  nextBeforeCreatedAt?: string | null;
  nextBeforeId?: string | null;
}

export interface CaptainChildEventPayload {
  captainSessionId: string;
  childSessionId: string;
  childTitle: string;
  projectId?: string | null;
  projectName?: string | null;
  worktreeBranch?: string | null;
  eventKind: string;
  summary?: string | null;
  timestamp: string;
}

export type CaptainWorkstreamState =
  | "running"
  | "needs_you"
  | "ready"
  | "merged"
  | "failed"
  | "idle";

export type CaptainWorkstreamStatus = "ready" | "merged" | "failed";

export type WorkstreamQueueReason =
  | "concurrency_limit"
  | "ram_pressure"
  | "cpu_pressure"
  | "disk_pressure"
  | "resource_pressure";

export type QueuedWorkstreamKind = "session" | "teamwork";

export interface HostResourceSnapshot {
  cpuUsagePercent: number;
  cpuCores: number;
  ramUsedBytes: number;
  ramAvailableBytes: number;
  ramTotalBytes: number;
  ramUsedGb: number;
  ramAvailableGb: number;
  ramTotalGb: number;
  ramUsedPercent: number;
  activeLocalWorkstreams: number;
  queuedLocalWorkstreams: number;
  maxConcurrentLocalWorkstreams: number;
  resourceGuardMaxRamPercent: number;
  resourceGuardMaxCpuPercent: number;
  resourceGuardMinFreeDiskGb?: number;
  ramPressure: boolean;
  cpuPressure: boolean;
  diskPressure?: boolean;
  diskMountLabel?: string | null;
  diskAvailableBytes?: number | null;
  diskTotalBytes?: number | null;
  diskAvailableGb?: number | null;
  diskTotalGb?: number | null;
  sampledAt: string;
}

export interface QueuedWorkstreamSummary {
  id: string;
  sessionId: string;
  title: string;
  projectId?: string | null;
  projectName?: string | null;
  parentSessionId?: string | null;
  kind: QueuedWorkstreamKind;
  status: "queued" | string;
  reason: WorkstreamQueueReason | string;
  reasonDetail: string;
  position: number;
  enqueuedAt: string;
}

export interface QueuedWorkstreamActionResult {
  queueItemId: string;
  sessionId: string;
  action: "force_started" | "cancelled" | string;
  ok: boolean;
}

export interface WorkstreamQueueUpdatedEvent {
  queued: QueuedWorkstreamSummary[];
  snapshot: HostResourceSnapshot;
}

export type CaptainDelegationStatus =
  | "active"
  | "completed"
  | "failed"
  | "superseded";

export interface CaptainWorkstreamSummary {
  sessionId: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  projectAccentColor?: string | null;
  parentSessionId?: string | null;
  agentConnectionId: string | null;
  worktreePath: string | null;
  worktreeBranch: string | null;
  isRunning: boolean;
  hasPendingPermission: boolean;
  hasPendingQuestion: boolean;
  state?: CaptainWorkstreamState;
  workstreamStatus?: string | null;
  completionState?: string | null;
  autoMergeSuppressed?: boolean;
  dismissedAt?: string | null;
  isQueued?: boolean;
  queueItemId?: string | null;
  queuePosition?: number | null;
  queueReason?: WorkstreamQueueReason | string | null;
  queueReasonDetail?: string | null;
  queuedAt?: string | null;
  workerNodeId?: string | null;
  isTeamwork?: boolean;
  isHelper?: boolean;
  lastMessagePreview: string | null;
  teamworkStatus?: string | null;
  teamworkRunId?: string | null;
  teamworkRunStatus?: string | null;
  teamworkCompletedTasks?: number | null;
  teamworkTotalTasks?: number | null;
  teamworkWorkflowSlug?: string | null;
  isProjectCaptain?: boolean;
  nestedActiveWorkstreamCount?: number;
  nestedWorkstreamCount?: number;
  delegationId?: string | null;
  delegationStatus?: CaptainDelegationStatus | string | null;
  prUrl?: string | null;
  prState?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  activeWakeupCount?: number | null;
  nextWakeupAt?: string | null;
  nextWakeupLabel?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CaptainWorkstream = CaptainWorkstreamSummary;

export interface CaptainLiveState {
  sessionId: string;
  state: CaptainState;
  summary: string;
  activeChildCount: number;
  activeTurnKind: CaptainTurnKind | null;
  consecutiveWakeups: number;
  loopGuardPaused: boolean;
  recentTraces: CaptainInternalTraceEvent[];
  updatedAt: string;
}

export interface CaptainMemorySavedEvent {
  sessionId: string;
  memoryId: string;
  content: string;
  scope: MemoryScope;
  source: "mcp" | "auto-flush" | string;
  createdAt: string;
}

export interface CaptainRolloverResult {
  session: Session;
  reparentedWorkstreamIds: string[];
  savedMemories: CaptainMemorySavedEvent[];
}

export type CaptainWakeupStatus = "pending" | "fired" | "cancelled";

export type CaptainWakeupWakeOn =
  | "exit_0"
  | "exit_nonzero"
  | "output_changed"
  | "child_state_changed";

export interface CaptainWakeup {
  id: string;
  sessionId: string;
  dedupeKey?: string | null;
  reason: string;
  fireAt: string;
  intervalSeconds?: number | null;
  maxFires?: number | null;
  fireCount: number;
  status: CaptainWakeupStatus | string;
  createdAt: string;
  updatedAt: string;
  lastFiredAt?: string | null;
  lastCheckedAt?: string | null;
  expiresAt?: string | null;
  checkCommand?: string | null;
  checkCwd?: string | null;
  wakeOn?: CaptainWakeupWakeOn | string | null;
  lastCheckOutputHash?: string | null;
  checkCount?: number;
  maxChecks?: number | null;
  checkTimeoutSeconds?: number | null;
  lastCheckExitCode?: number | null;
  lastCheckStderr?: string | null;
  staleAfterSeconds?: number | null;
  cooldownSeconds?: number | null;
  heartbeatNotifiedAt?: string | null;
}

export interface CaptainWakeupsUpdatedEvent {
  sessionId: string;
  timestamp: string;
}

/** Reason codes why automatic model fallback was skipped; keep in sync with Rust `FallbackSkipReason`. */
export const FALLBACK_SKIP_REASONS = [
  "auto_fallback_disabled",
  "session_fallback_disabled",
  "no_chain_for_agent",
  "trigger_disabled",
  "failure_not_classified",
  "remote_worker_session",
  "handoff_failed",
  "candidates_exhausted",
  "initial_connect_failed",
] as const;

export type FallbackSkipReason = (typeof FALLBACK_SKIP_REASONS)[number];

export function isFallbackSkipReason(value: unknown): value is FallbackSkipReason {
  return (
    typeof value === "string" &&
    (FALLBACK_SKIP_REASONS as readonly string[]).includes(value)
  );
}

export interface Session {
  id: string;
  project_id: string | null;
  title: string;
  agent_connection_id: string | null;
  acp_session_id: string | null;
  session_kind?: SessionKind;
  worktree_path?: string | null;
  worktree_branch?: string | null;
  parent_session_id?: string | null;
  enabled_mcp_server_ids?: string | null;
  pending_context_mode?: ContextTransferMode | string | null;
  pending_context_payload?: string | null;
  worker_node_id?: string | null;
  remote_session_id?: string | null;
  remote_working_dir?: string | null;
  remote_sync_mode?: RemoteSyncMode | string | null;
  remote_agent_connection_id?: string | null;
  snoozed_until?: string | null;
  origin_connector_id?: string | null;
  origin_platform?: string | null;
  originConnectorId?: string | null;
  originPlatform?: string | null;
  workstream_status?: string | null;
  workstream_dismissed_at?: string | null;
  completion_state?: string | null;
  completion_error?: string | null;
  failure_category?: string | null;
  active_turn_started_at?: string | null;
  interrupted_turn_count?: number;
  last_interrupted_at?: string | null;
  resolved_model?: string | null;
  resolved_mode?: string | null;
  resolved_thought_level?: string | null;
  resolved_effort_level?: string | null;
  resolved_context_mode?: string | null;
  active_model?: string | null;
  fallback_used?: boolean;
  fallback_reason?: string | null;
  original_model?: string | null;
  original_agent_connection_id?: string | null;
  fallback_disabled?: boolean;
  fallback_models_override?: string | null;
  fallback_skipped_reason?: string | null;
  fallback_skipped_detail?: string | null;
  created_at: string;
  updated_at: string;
}

export interface InterruptedSessionInfo {
  sessionId: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  parentSessionId: string | null;
  sessionKind: string;
  worktreeBranch: string | null;
  completionError: string | null;
  interruptedTurnCount: number;
  lastInterruptedAt: string | null;
  updatedAt: string;
  crashLoopBlocked: boolean;
}

export interface ResumeInterruptedSessionItem {
  sessionId: string;
  status: string;
  detail: string | null;
}

export interface ResumeInterruptedSessionsResult {
  resumedCount: number;
  queuedCount: number;
  skippedCount: number;
  items: ResumeInterruptedSessionItem[];
}

export interface InterruptedSessionsUpdatedEvent {
  reason: string;
  timestamp: string;
}

export interface CreateSessionWorkerOptions {
  workerNodeId?: string | null;
  remoteWorkingDir?: string | null;
  remoteSyncMode?: RemoteSyncMode | string | null;
  saveProjectMapping?: boolean | null;
}

export interface HandoffSessionWorkerInput {
  sessionId: string;
  targetWorkerNodeId?: string | null;
  remoteWorkingDir?: string | null;
  remoteSyncMode?: RemoteSyncMode | string | null;
  agentConnectionId?: string | null;
  contextMode?: ContextTransferMode | string | null;
  saveProjectMapping?: boolean | null;
}

export type ContextTransferMode = "recent" | "full" | "compacted" | "fresh";

export type ContextTransferDefault = "ask" | ContextTransferMode;

export interface HandoffDividerPayload {
  handoffId: string;
  fromAgentName?: string | null;
  toAgentName?: string | null;
  fromModel?: string | null;
  toModel?: string | null;
  mode: ContextTransferMode;
  messageCount: number;
  estimatedTokens: number;
  summary?: string | null;
}

export type HandoffItem = HandoffDividerPayload;

export interface SwitchSessionContextResult {
  session: Session;
  configOptions: SessionConfigOption[];
  handoffMessage: Message;
  usedNativeCompact: boolean;
  summaryDegraded?: boolean;
  summaryDegradedReason?: string | null;
  pendingRequestDetected?: boolean;
  pendingRequestMessageId?: string | null;
  pendingRequestReplayed?: boolean;
  pendingRequestReplayReason?: string | null;
}

export type McpTransport = "stdio" | "http";

export interface McpServer {
  id: string;
  name: string;
  transport: McpTransport | string;
  config: string;
  enabled_by_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface McpOAuthConfig {
  enabled: boolean;
  clientId?: string;
  clientSecret?: string;
  scopes?: string;
}

export interface McpOAuthStatus {
  mcpServerId: string;
  status: "not_connected" | "connected" | "expired" | string;
  expiresAt?: string | null;
  scope?: string | null;
  hasRefreshToken: boolean;
  updatedAt?: string | null;
}

export interface McpOAuthStartResult {
  flowId: string;
  mcpServerId: string;
  authorizationUrl: string;
  redirectUri: string;
  usesLocalLoopback: boolean;
}

export interface McpOAuthStateEvent {
  flowId: string;
  mcpServerId: string;
  phase:
    | "starting"
    | "waiting"
    | "exchanging"
    | "connected"
    | "failed"
    | "cancelled"
    | "disconnected"
    | string;
  message?: string | null;
  authorizationUrl?: string | null;
  redirectUri?: string | null;
}

export interface LocalOAuthLoopbackResult {
  listenerId: string;
  redirectUri: string;
}

export interface BrowserConfig {
  enabled: boolean;
  headless: boolean;
  executablePath: string;
  allowedDomains: string[];
}

export interface DetectedShell {
  id: string;
  name: string;
  executable: string;
}

export interface TerminalConfig {
  preferredShell: string;
}

export interface PtySessionInfo {
  id: string;
  sessionId?: string | null;
  title: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  running: boolean;
  exitCode?: number | null;
  createdAt: string;
}

export interface PtyScrollback {
  ptyId: string;
  data: string;
  seq: number;
  truncated: boolean;
  running: boolean;
  exitCode?: number | null;
}

export interface PtyOutputEvent {
  ptyId: string;
  sessionId?: string | null;
  data: string;
  seq: number;
}

export interface PtyExitEvent {
  ptyId: string;
  sessionId?: string | null;
  exitCode?: number | null;
  signal?: string | null;
}

export interface ForkSessionResult {
  session: Session;
  copiedMessageCount: number;
  usedNativeFork: boolean;
}

export interface SessionSearchHit {
  sessionId: string;
  sessionTitle: string;
  projectId: string | null;
  projectName: string | null;
  messageId: string | null;
  messageRole: string | null;
  snippet: string;
  matchKind: "message" | "title" | string;
  rank: number;
  createdAt: string;
}

export interface Tag {
  id: string;
  name: string;
  color: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionTagAssignment {
  sessionId: string;
  tagId: string;
}

export interface BrowserElementRef {
  refId: string;
  tag: string;
  role: string;
  text: string;
  selector: string;
}

export interface BrowserActionLog {
  timestamp: string;
  action: string;
  detail: string;
}

export interface BrowserCursor {
  x: number;
  y: number;
  viewportWidth: number;
  viewportHeight: number;
  label: string;
}

export interface BrowserState {
  sessionId?: string | null;
  url: string;
  title: string;
  screenshotBase64: string | null;
  elements: BrowserElementRef[];
  logs: BrowserActionLog[];
  cursor?: BrowserCursor | null;
  isOpen: boolean;
  headless: boolean;
  visible?: boolean;
}

export interface NativeBrowserAgentOpenPayload {
  sessionId?: string;
  url?: string;
  visible?: boolean;
}

export interface PlanEntry {
  content: string;
  status: string;
  priority?: string;
}

export interface Message {
  id: string;
  session_id: string;
  role: string;
  content: string;
  attachments?: string;
  visibility?: MessageVisibility;
  metadata_json?: string | null;
  created_at: string;
}

export type Transport =
  | "stdio"
  | "http"
  | "websocket"
  | "hermes-gateway"
  | "devin-cloud";

export interface AgentConnection {
  id: string;
  name: string;
  transport: Transport;
  config: string;
  is_default: boolean;
  default_config_options: string;
  created_at: string;
  /** Canonical agent product kind (discovery preset id, e.g. `claude-code`, `omp`). */
  agent_kind?: string | null;
}

/** Worker-host agent connection entry returned by `list_worker_agent_connections`. */
export interface WorkerAgentConnection {
  id: string;
  name: string;
  kind: string | null;
  isDefault: boolean;
}

export interface AgentTestResult {
  ok: boolean;
  needsAuth: boolean;
  message: string;
  configOptions: SessionConfigOption[];
}

export interface DetectedAcpAgent {
  presetId: string;
  label: string;
  command: string;
  args: string[];
  source: "binary" | "app_bundle" | "npx" | "npx_companion" | string;
  version?: string | null;
  alreadyConfigured: boolean;
  authHint?: string | null;
}

export interface AgentRuntimePrereqs {
  os: "windows" | "macos" | "linux" | string;
  nodeInstalled: boolean;
  nodePath?: string | null;
  nodeVersion?: string | null;
  npxInstalled: boolean;
  npxPath?: string | null;
  packageManager?: "winget" | "brew" | string | null;
  canAutoInstallNode: boolean;
  installCommand?: string | null;
  osUser?: string | null;
  userProfile?: string | null;
  runningAsSystem?: boolean;
}

export interface InstallNodejsResult {
  ok: boolean;
  message: string;
  installedPath?: string | null;
  needsRestart: boolean;
}

export type AcpProviderUpdateStrategy =
  | "npm_global"
  | "npx_ephemeral"
  | "self_update_cli"
  | "manual_only";

export type AcpProviderUpdateStatus =
  | "up_to_date"
  | "update_available"
  | "unknown"
  | "manual_only"
  | "error";

export type AcpProviderUpdateStage =
  | "starting"
  | "running"
  | "verifying"
  | "completed"
  | "failed";

export interface AcpProviderUpdateCheck {
  presetId: string;
  label: string;
  command: string;
  source: "binary" | "app_bundle" | "npx" | "npx_companion" | string;
  installedVersion?: string | null;
  installedRawVersion?: string | null;
  latestVersion?: string | null;
  status: AcpProviderUpdateStatus;
  updateAvailable: boolean;
  canAutoUpdate: boolean;
  strategy: AcpProviderUpdateStrategy;
  updateCommandPreview?: string | null;
  releaseUrl?: string | null;
  manualInstructions?: string | null;
  error?: string | null;
  checkedAt: string;
}

export interface AcpProviderUpdateResult {
  presetId: string;
  label: string;
  ok: boolean;
  previousVersion?: string | null;
  newVersion?: string | null;
  strategy: AcpProviderUpdateStrategy;
  stdout: string;
  stderr: string;
  error?: string | null;
  finishedAt: string;
}

export interface AcpProviderUpdateProgressEvent {
  presetId: string;
  label: string;
  stage: AcpProviderUpdateStage | string;
  message?: string | null;
  outputLine?: string | null;
  installedVersion?: string | null;
  targetVersion?: string | null;
  error?: string | null;
}

export interface BulkAgentSpec {
  name: string;
  transport: string;
  command: string;
  args: string[];
  /** Canonical agent product kind (discovery preset id) to persist on the connection. */
  presetId?: string | null;
}

export interface AgentAuthMethodInfo {
  id: string;
  name: string;
  description?: string | null;
  kind: "oauth_code" | "oauth_loopback" | "acp_agent" | "terminal" | "credentials" | string;
}

export interface AuthCredentialField {
  key: string;
  label: string;
  placeholder?: string | null;
  secret: boolean;
  required: boolean;
}

export type AgentAuthInteraction =
  | {
      type: "browser_url";
      url: string;
      mode: "auto_callback" | "paste_code" | "paste_callback_url";
      prompt: string;
    }
  | {
      type: "terminal";
      outputChunk: string;
      transcript: string;
      detectedUrls: string[];
    }
  | {
      type: "credentials";
      fields: AuthCredentialField[];
    };

export interface AgentAuthStateEvent {
  flowId: string;
  agentConnectionId: string;
  phase: "idle" | "starting" | "waiting" | "verifying" | "succeeded" | "failed" | "cancelled";
  message?: string | null;
  interaction?: AgentAuthInteraction | null;
}

export interface ConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
  group?: string;
}

export interface SessionConfigOption {
  id: string;
  name: string;
  category?: string;
  type: string;
  currentValue: string;
  options: ConfigOptionChoice[];
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface PermissionRequestEvent {
  requestId: string;
  sessionId: string;
  title: string;
  toolName?: string;
  kind?: string;
  rawInput?: unknown;
  options: PermissionOption[];
  parentSessionId?: string;
  childSessionTitle?: string;
  childWorktreeBranch?: string;
  childProjectName?: string;
  teamworkRunId?: string;
  taskKey?: string;
  workerRole?: string;
}

export interface ToolCallState {
  toolCallId: string;
  title: string;
  name?: string;
  status: string;
  kind?: string;
  command?: string;
  output?: string;
  pruned?: boolean;
}

export interface AcpLogEntry {
  sessionId: string;
  timestamp: string;
  direction: string;
  summary: string;
  raw: string;
}

export interface AcpConsoleEntry {
  sessionId: string;
  timestamp: string;
  source: string;
  title?: string;
  text: string;
}

export interface AvailableCommand {
  name: string;
  description: string;
  inputHint?: string;
}

export interface AcpListedSession {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
}

export interface PromptAttachment {
  id?: string;
  kind: "image" | "file";
  data?: string;
  mimeType: string;
  name?: string;
  size?: number;
  hasThumbnail?: boolean;
}

export interface AttachmentDataResponse {
  id: string;
  dataUrl: string;
  mimeType: string;
  name?: string | null;
  size: number;
  variant: "thumb" | "full" | string;
}

export interface AttachmentStorageStats {
  totalCount: number;
  uniqueBlobCount: number;
  totalBlobBytes: number;
  totalThumbBytes: number;
  rootDir: string;
}

export interface AttachmentCleanupStats {
  removedDbRows: number;
  removedBlobFiles: number;
  removedThumbFiles: number;
  freedBytes: number;
}

export interface FileChangeEntry {
  path: string;
  status: "added" | "modified" | "deleted" | string;
  added: number;
  removed: number;
  diff: string;
  pruned?: boolean;
  diffOmittedReason?: "pruned" | "lockfile" | "truncated" | string;
}

export type SessionGitDiffScope = "auto" | "branch" | "workingTree";

export interface SessionGitFileMeta {
  oldPath?: string | null;
  committed: boolean;
  uncommitted: boolean;
}

export interface SessionGitDiffWorktreeScope {
  taskId: string;
  taskKey: string;
  title: string;
  status: string;
  branch: string;
  workerSessionId?: string | null;
  inProgress: boolean;
  changedFiles: number;
}

export interface SessionGitDiffView {
  scope: "branch" | "workingTree" | string;
  branch: string | null;
  baseBranch: string | null;
  mergeBase: string | null;
  hasWorktree: boolean;
  isGit: boolean;
  fileMeta?: Record<string, SessionGitFileMeta>;
  worktrees?: SessionGitDiffWorktreeScope[];
  files: FileChangeEntry[];
}

export interface SubagentTranscriptEntry {
  stepIndex: number;
  kind: "thought" | "tool" | "output" | "response" | string;
  status: string;
  timestamp: string;
  title: string;
  text: string;
}

export interface SubagentActivitySnapshot {
  conversationId: string;
  status: "running" | "done" | string;
  entries: SubagentTranscriptEntry[];
}

export interface AcpSubagentState {
  sessionId: string;
  parentSessionId?: string;
  title?: string;
  description?: string;
  status: "running" | "completed" | "failed" | "cancelled" | string;
  stopReason?: string;
  error?: string;
  cwd?: string;
  prompt?: string;
  output?: string;
}

export interface SwarmMemberSnapshot {
  name: string;
  role: string;
  conversationId: string;
  status: "running" | "waiting" | "killed" | "stopped" | "completed" | string;
}

export interface MemoryScope {
  scope: "global" | "project" | string;
  projectId?: string | null;
  bankId?: string | null;
  tags?: string[];
  tagsMatch?: string | null;
}

export interface MemoryItem {
  id: string;
  documentId?: string | null;
  scope: string;
  projectId?: string | null;
  content: string;
  tags: string[];
  source: string;
  pinned: boolean;
  score?: number | null;
  createdAt: string;
  updatedAt: string;
}

export type HindsightScoping = "tagged" | "per_project_bank" | "global";

export type HindsightRecallBudget = "low" | "mid" | "high";

export interface HindsightTimeouts {
  requestSecs: number;
  recallSecs: number;
  retainSecs: number;
  reflectSecs: number;
}

export interface MemoryContext {
  provider: "local" | "hindsight" | "none" | string;
  providerName: string;
  enabled: boolean;
  scope: string;
  projectId?: string | null;
  bankId?: string | null;
  tags?: string[];
  tagsMatch?: string | null;
  scoping: HindsightScoping | string;
  retrievalMode: "mcp" | "auto_recall" | "both" | "manual" | string;
  capabilities: MemoryCapabilities;
}

export type AgentMemoryOwner = "auto" | "helix" | "agent" | "off";

export interface AgentMemoryStatus {
  agentId: string;
  agentKind: "omp" | "dsh" | "agy" | "generic" | string;
  configuredOwner: AgentMemoryOwner | string;
  effectiveOwner: "helix" | "agent" | "off" | string;
  nativeMemoryDetected: boolean;
  nativeMemoryReason?: string | null;
  helixMemoryActive: boolean;
}

export interface MemoryCapabilities {
  supportsReflect: boolean;
  supportsGraph: boolean;
  supportsList: boolean;
  supportsForget: boolean;
  supportsClear: boolean;
  supportsPin: boolean;
}

export interface MemoryHealth {
  ok: boolean;
  provider: string;
  message: string;
}

export interface MemoryReflectResult {
  text: string;
  basedOn: string[];
}

export interface HindsightBank {
  bankId: string;
  name?: string | null;
}

export type UsageTimeframe = "24h" | "7d" | "30d" | "all";

export interface DailyUsageBucket {
  date: string;
  turns: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  totalTokens: number;
  cacheHitPercent?: number | null;
  llmMs: number;
  toolMs: number;
}

export interface AgentUsageSummary {
  agentName: string;
  modelId?: string | null;
  turns: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  totalTokens: number;
  cacheHitPercent?: number | null;
  llmMs: number;
  avgTps?: number | null;
}

export interface SessionUsageSummary {
  sessionId: string;
  sessionTitle: string;
  projectName?: string | null;
  turns: number;
  steps: number;
  totalTokens: number;
  llmMs: number;
  toolMs: number;
  lastActiveAt: string;
}

export interface UsageReport {
  timeframe: UsageTimeframe | string;
  totalSessions: number;
  totalTurns: number;
  totalSteps: number;
  totalLlmMs: number;
  totalToolMs: number;
  avgTtftMs?: number | null;
  avgTps?: number | null;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  totalTokens: number;
  // Cache reads as a share of cached reads plus uncached input (0-100).
  cacheHitPercent?: number | null;
  daily: DailyUsageBucket[];
  byAgent: AgentUsageSummary[];
  topSessions: SessionUsageSummary[];
}

export type ProviderQuotaKind = "claude" | "codex" | "gemini" | "antigravity";

export type QuotaStatus =
  | "ok"
  | "warning"
  | "exhausted"
  | "rate_limited"
  | "unavailable"
  | "error";

export interface QuotaWindow {
  id: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: string | null;
  resetInSeconds?: number | null;
  limit?: number | null;
  remaining?: number | null;
  unit?: string | null;
}

export interface ProviderQuotaSnapshot {
  provider: ProviderQuotaKind;
  label: string;
  status: QuotaStatus;
  plan?: string | null;
  accountLabel?: string | null;
  source: string;
  windows: QuotaWindow[];
  primaryUsedPercent?: number | null;
  primaryRemainingPercent?: number | null;
  primaryResetsAt?: string | null;
  fetchedAt: string;
  cached: boolean;
  backoffUntil?: string | null;
  error?: string | null;
}

export interface ProviderQuotaReport {
  providers: ProviderQuotaSnapshot[];
  updatedAt: string;
}

export interface MemoryConfig {
  provider: "local" | "hindsight" | "none" | string;
  retrievalMode: "mcp" | "auto_recall" | "both" | "manual" | string;
  autoRetain: boolean;
  autoRetainEveryNTurns?: number;
  maxRecallItems: number;
  hindsightBaseUrl: string;
  hindsightApiKey: string;
  hindsightDefaultBank: string;
  hindsightScoping?: HindsightScoping | string;
  hindsightRecallBudget?: HindsightRecallBudget | string;
  hindsightRecallMaxTokens?: number;
  hindsightTimeouts?: HindsightTimeouts;
}

export interface EmbeddedServerStatus {
  enabled: boolean;
  running: boolean;
  host: string;
  port: number;
  localUrl: string;
  lanUrl?: string | null;
  error?: string | null;
}

export interface EmbeddedPairingCodeInfo {
  code: string;
  expiresAt: string;
  pairingUrl: string;
  qrSvg?: string | null;
}

export interface TeamRoleConfig {
  role: string;
  label: string;
  agentConnectionId?: string | null;
  agentKind?: string | null;
  agentName?: string | null;
  configOptions: Record<string, string>;
  instructions: string;
  enabled?: boolean;
  targetNodeId?: string | null;
}

export interface TeamPreset {
  id: string;
  name: string;
  description: string;
  project_id?: string | null;
  roles_json: string;
  max_parallel_workers: number;
  max_retries: number;
  auto_run_plan: boolean;
  auto_approve_workers: boolean;
  auto_merge_worktrees?: boolean;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface TeamPresetInput {
  name: string;
  description?: string;
  projectId?: string | null;
  roles: TeamRoleConfig[];
  maxParallelWorkers?: number;
  maxRetries?: number;
  autoRunPlan?: boolean;
  autoApproveWorkers?: boolean;
  autoMergeWorktrees?: boolean;
  isDefault?: boolean;
}

export interface WorkspaceFileContent {
  path: string;
  relativePath: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
  isBinary: boolean;
  language: string;
  imageDataUrl?: string | null;
  mediaKind?: "video" | "audio";
  mimeType?: string;
}

export interface WorkspaceDirectoryEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  isIgnored: boolean;
}

export interface SessionRemoteDirectoryEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

export interface SessionRemoteDirectoryListing {
  path: string;
  parentPath?: string | null;
  defaultPath: string;
  entries: SessionRemoteDirectoryEntry[];
}

export interface WorkspaceFileDownload {
  name: string;
  mimeType: string;
  base64Data: string;
  sizeBytes: number;
}

export interface SavedDownloadResult {
  savedPath: string;
  fileName: string;
  sizeBytes: number;
}

export interface GenerateTeamPresetInput {
  description: string;
  projectId?: string | null;
  agentConnectionId?: string | null;
  currentConfig?: {
    roles: TeamRoleConfig[];
    maxParallelWorkers: number;
    maxRetries: number;
    autoRunPlan: boolean;
    autoApproveWorkers: boolean;
    autoMergeWorktrees?: boolean;
  } | null;
  currentPresetName?: string | null;
}

export interface GeneratedTeamPreset {
  name: string;
  description: string;
  roles: TeamRoleConfig[];
  maxParallelWorkers: number;
  maxRetries: number;
  autoRunPlan: boolean;
  autoApproveWorkers: boolean;
  autoMergeWorktrees?: boolean;
}

export interface TeamworkRunConfig {
  roles: TeamRoleConfig[];
  maxParallelWorkers: number;
  maxRetries: number;
  autoRunPlan: boolean;
  autoApproveWorkers: boolean;
  autoMergeWorktrees?: boolean;
  bindingPolicy?: WorkflowBindingPolicy | null;
  bindingReport?: WorkflowBindingReportEntry[];
  bindingWarnings?: WorkflowBindingWarning[];
}

export type TeamworkRunStatus =
  | "planning"
  | "awaiting_approval"
  | "awaiting_gate"
  | "running"
  | "synthesizing"
  | "completed"
  | "paused"
  | "failed"
  | "cancelled";

export interface TeamworkRun {
  id: string;
  session_id: string;
  preset_id?: string | null;
  goal_prompt: string;
  status: TeamworkRunStatus | string;
  config_json: string;
  error?: string | null;
  worker_node_id?: string | null;
  remote_run_id?: string | null;
  remote_session_id?: string | null;
  integration_worktree_path?: string | null;
  integration_branch?: string | null;
  workflow_id?: string | null;
  workflow_slug?: string | null;
  workflow_version?: number | null;
  workflow_inputs_json?: string | null;
  execution_mode?:
    | "auto_dag"
    | "guided_workflow"
    | "strict_workflow"
    | "local"
    | "remote_native"
    | "remote_fallback"
    | string
    | null;
  started_at?: string | null;
  completed_at?: string | null;
  created_at: string;
  updated_at: string;
}

export type TeamworkTaskStatus =
  | "pending"
  | "in_progress"
  | "awaiting_gate"
  | "rework"
  | "needs_rework"
  | "completed"
  | "failed"
  | "blocked"
  | "skipped";

export interface TeamworkTask {
  id: string;
  run_id: string;
  task_key: string;
  title: string;
  description: string;
  acceptance_criteria: string;
  assigned_role: string;
  agent_connection_id?: string | null;
  config_options_json?: string;
  depends_on_json: string;
  status: TeamworkTaskStatus | string;
  use_worktree: boolean;
  worker_session_id?: string | null;
  worktree_branch?: string | null;
  worktree_merged: boolean;
  worktree_merge_error?: string | null;
  retry_count: number;
  max_retries: number;
  result_summary?: string | null;
  rework_feedback?: string | null;
  position: number;
  target_node_id?: string | null;
  remote_task_id?: string | null;
  resolved_os?: string | null;
  node_kind?: WorkflowStepKind | string;
  node_config_json?: string | null;
  outputs_json?: string | null;
  output_schema_json?: string | null;
  loop_group_id?: string | null;
  loop_iteration?: number;
  loop_max_iterations?: number | null;
  gate_payload_json?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  created_at: string;
  updated_at: string;
  /** Backend-interpolated display text for workflow tasks; absent when raw has no template or resolution failed. */
  resolved_title?: string | null;
  resolved_description?: string | null;
  resolved_acceptance_criteria?: string | null;
}

export interface TeamworkNote {
  id: string;
  run_id: string;
  task_id?: string | null;
  author_role: string;
  author_label: string;
  kind: "handoff" | "finding" | "rework_request" | "question" | "status" | string;
  content: string;
  created_at: string;
}

export interface TeamworkTaskStats {
  taskId: string;
  turns: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  totalTokens: number;
  llmMs: number;
  toolMs: number;
}

export interface TeamworkRunStats {
  runId: string;
  totalTurns: number;
  totalSteps: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  totalTokens: number;
  totalLlmMs: number;
  totalToolMs: number;
  plannerTokens: number;
  byTask: Record<string, TeamworkTaskStats>;
}

export interface TeamworkArtifactFile {
  name: string;
  path: string;
  sizeBytes: number;
}

export interface TeamworkRunSnapshot {
  run: TeamworkRun;
  tasks: TeamworkTask[];
  notes: TeamworkNote[];
  stats?: TeamworkRunStats;
  artifacts?: TeamworkArtifactFile[];
}

export interface StartTeamworkRunInput {
  sessionId: string;
  goalPrompt: string;
  presetId?: string | null;
  roles?: TeamRoleConfig[];
  maxParallelWorkers?: number;
  maxRetries?: number;
  autoRunPlan?: boolean;
  autoApproveWorkers?: boolean;
  autoMergeWorktrees?: boolean;
  autoRoles?: boolean;
  inheritedConfigOptions?: Record<string, string>;
  workerNodeId?: string | null;
  remoteWorkingDir?: string | null;
  remoteSyncMode?: RemoteSyncMode | string | null;
}

export interface UpsertTeamworkTaskInput {
  taskKey: string;
  title: string;
  description?: string;
  acceptanceCriteria?: string;
  assignedRole: string;
  agentConnectionId?: string | null;
  dependsOn?: string[];
  useWorktree?: boolean;
  targetNodeId?: string | null;
}

export interface LoopRoleOverridePatch {
  agentConnectionId?: string | null;
  model?: string | null;
  configOptions?: Record<string, string> | null;
  targetNodeId?: string | null;
}

export interface UpdateTeamworkRoleOverrides {
  evaluator?: LoopRoleOverridePatch | null;
  optimizer?: LoopRoleOverridePatch | null;
}

export interface UpdateTeamworkTaskPatch {
  title?: string;
  description?: string;
  acceptanceCriteria?: string;
  assignedRole?: string;
  agentConnectionId?: string | null;
  configOptions?: Record<string, string>;
  dependsOn?: string[];
  useWorktree?: boolean;
  targetNodeId?: string | null;
  roleOverrides?: UpdateTeamworkRoleOverrides | null;
}

export interface SecretMetadata {
  id: string;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
}

export interface SecretSummary {
  id: string;
  name: string;
  description: string;
  used_by: string[];
  created_at: string;
  updated_at: string;
}

export interface SecretStoreInfo {
  backend: string;
}

export interface SecretsAccessConfig {
  enabled: boolean;
}

export interface CompactionItem {
  compactionId: string;
  status: "in_progress" | "completed" | "failed" | "cancelled" | string;
  summary?: string | null;
  error?: string | null;
  beforeTokens?: number | null;
  afterTokens?: number | null;
}

export interface SessionLiveState {
  sessionId: string;
  isRunning: boolean;
  startedAtMs: number;
  streamingText: string;
  streamingThought: string;
  toolCalls: ToolCallState[];
  plan: PlanEntry[];
  subagents: AcpSubagentState[];
  compactions?: CompactionItem[];
  pendingPermissions?: PermissionRequestEvent[];
  consoleEntries?: AcpConsoleEntry[];
  acpLogs?: AcpLogEntry[];
  completionState?: string | null;
  completionError?: string | null;
  failureCategory?: string | null;
}

export interface ActiveSessionsSummary {
  promptSessionIds: string[];
  teamworkSessionIds: string[];
  taskSessionIds?: string[];
  pendingPermissionSessionIds?: string[];
}

export interface AppControlConfig {
  enabled: boolean;
  workspaceActionsEnabled?: boolean;
}

export type AppControlErrorCode =
  | "APP_CONTROL_DISABLED"
  | "WORKSPACE_ACTIONS_DISABLED"
  | "SELF_TARGET_FORBIDDEN"
  | "PERMISSION_DENIED"
  | "UNKNOWN_TOOL"
  | "INVALID_PARAMS"
  | "NO_FRONTEND_CONNECTED"
  | "FRONTEND_TIMEOUT"
  | "NOT_FOUND"
  | "ACTION_FAILED"
  | "INTERNAL_ERROR";

export type AppControlChangeScope =
  | "projects"
  | "sessions"
  | "themes"
  | "settings"
  | "macros"
  | "mcp_servers"
  | "agents";

export interface AppControlChangedEvent {
  scope: AppControlChangeScope | string;
}

export interface AppControlRequestEvent {
  requestId: string;
  sessionId: string | null;
  action: string;
  params: Record<string, unknown>;
}

export interface FilesystemEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface FilesystemRoot {
  name: string;
  path: string;
}

export interface FilesystemListResponse {
  currentPath: string;
  parentPath: string | null;
  roots: FilesystemRoot[];
  entries: FilesystemEntry[];
}

// Source Control (GitHub, GitLab & Azure DevOps Pull/Merge Requests & Issues / Work Items)
export type SourceControlProviderKind = "github" | "gitlab" | "azure_devops";

export interface SourceControlConfig {
  id: string;
  provider: SourceControlProviderKind | string;
  host: string;
  authMode: "auto" | "secret" | "env" | "cli" | "github_app" | string;
  tokenRef: string;
  appId?: string | null;
  installationId?: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RateLimitBudgetSnapshot {
  provider: SourceControlProviderKind | string;
  host: string;
  resource: string;
  limit?: number | null;
  remaining?: number | null;
  resetAt?: string | null;
  isRateLimited: boolean;
  retryAfterSecs?: number | null;
  updatedAt: string;
}

export interface ProjectSourceControl {
  projectId: string;
  provider: SourceControlProviderKind | string;
  host: string;
  repoPath: string;
  issueScope: string;
  defaultBranch: string;
  autoDetected: boolean;
  enabled: boolean;
  updatedAt: string;
}

export interface DetectedRepository {
  provider: SourceControlProviderKind;
  host: string;
  repoPath: string;
  issueScope: string;
  remoteUrl: string;
  defaultBranch?: string | null;
}

export interface ProjectGitBranches {
  currentBranch?: string | null;
  defaultBranch?: string | null;
  branches: string[];
}

export interface AuthProbeResult {
  ok: boolean;
  provider: SourceControlProviderKind;
  host: string;
  account?: string | null;
  source?: string | null;
  detail: string;
}

export interface SessionSourceControlLink {
  id: string;
  sessionId: string;
  linkType: "pull_request" | "issue" | string;
  provider: SourceControlProviderKind | string;
  host: string;
  scope: string;
  itemKey: string;
  title: string;
  url: string;
  state: string;
  linkSource: string;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestCapabilities {
  create: boolean;
  comment: boolean;
  review: boolean;
  merge: boolean;
  diff: boolean;
  checks: boolean;
  draft: boolean;
  resolveThreads?: boolean;
}

export interface PullRequestActor {
  login: string;
  displayName?: string | null;
  avatarUrl?: string | null;
}

export interface PullRequestLabel {
  name: string;
  color?: string | null;
}

export interface PullRequestSummary {
  provider: SourceControlProviderKind;
  number: number;
  title: string;
  url: string;
  state: "open" | "merged" | "closed" | string;
  isDraft: boolean;
  headBranch: string;
  baseBranch: string;
  author?: PullRequestActor | null;
  labels: PullRequestLabel[];
  checksState?: "passing" | "failing" | "pending" | "none" | string | null;
  reviewDecision?: "approved" | "changes_requested" | "pending" | string | null;
  requestedReviewers?: PullRequestActor[];
  isAuthoredByViewer?: boolean | null;
  isReviewRequested?: boolean | null;
  commentCount?: number | null;
  changedFiles?: number | null;
  additions?: number | null;
  deletions?: number | null;
  mergeable?: boolean | null;
  mergeStateStatus?:
    | "clean"
    | "dirty"
    | "blocked"
    | "behind"
    | "unstable"
    | "draft"
    | "unknown"
    | string
    | null;
  unresolvedThreadCount?: number | null;
  checksPassingCount?: number | null;
  checksFailingCount?: number | null;
  checksPendingCount?: number | null;
  linkedSessionCount?: number | null;
  headRepoFullName?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestReviewer {
  actor: PullRequestActor;
  status: "approved" | "changes_requested" | "commented" | "pending" | string;
}

export interface PullRequestCheck {
  name: string;
  status: "passing" | "failing" | "pending" | "neutral" | string;
  detail?: string | null;
  url?: string | null;
}

export interface PullRequestComment {
  id: string;
  threadId?: string | null;
  threadNodeId?: string | null;
  author?: PullRequestActor | null;
  body: string;
  filePath?: string | null;
  line?: number | null;
  isResolved?: boolean | null;
  isOutdated?: boolean | null;
  kind?:
    | "comment"
    | "review_comment"
    | "review_approved"
    | "review_changes_requested"
    | "review_commented"
    | string
    | null;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestDetail {
  summary: PullRequestSummary;
  body: string;
  mergeable?: boolean | null;
  mergeStateStatus?:
    | "clean"
    | "dirty"
    | "blocked"
    | "behind"
    | "unstable"
    | "draft"
    | "unknown"
    | string
    | null;
  unresolvedThreadCount?: number | null;
  headSha?: string | null;
  reviewers: PullRequestReviewer[];
  checks: PullRequestCheck[];
  comments: PullRequestComment[];
  capabilities: PullRequestCapabilities;
}

export interface PullRequestCheckFailureDetail {
  name: string;
  status: string;
  conclusion?: string | null;
  summary?: string | null;
  logExcerpt?: string | null;
  url?: string | null;
}

export interface PullRequestCheckFeedback {
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headBranch: string;
  headSha?: string | null;
  totalChecks: number;
  failingCount: number;
  failingChecks: PullRequestCheckFailureDetail[];
}

export interface PullRequestReviewThreadReply {
  id: string;
  author?: PullRequestActor | null;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface PullRequestReviewThread {
  threadId: string;
  threadNodeId?: string | null;
  filePath?: string | null;
  line?: number | null;
  author?: PullRequestActor | null;
  body: string;
  isResolved: boolean;
  isOutdated: boolean;
  createdAt: string;
  updatedAt: string;
  replies: PullRequestReviewThreadReply[];
}

export interface PullRequestReviewThreadsResponse {
  prNumber: number;
  prTitle: string;
  prUrl: string;
  headBranch: string;
  unresolvedCount: number;
  threads: PullRequestReviewThread[];
}

export interface RevertDiffResult {
  path: string;
  reverted: boolean;
  action: "restored_from_head" | "deleted_untracked" | "reverted_hunk" | string;
}

export interface PullRequestListFilter {
  state?: "open" | "merged" | "closed" | "all";
  involvement?: "all" | "authored" | "review_requested";
  search?: string;
  headBranch?: string;
  limit?: number;
  page?: number;
  cursor?: string | null;
}

export interface PullRequestPage {
  items: PullRequestSummary[];
  hasMore: boolean;
  nextCursor?: string | null;
  totalCount?: number | null;
  capabilities: PullRequestCapabilities;
}

export interface CrossProjectPullRequestFilter {
  state?: "open" | "merged" | "closed" | "all";
  involvement?: "all" | "authored" | "review_requested";
  search?: string;
  provider?: SourceControlProviderKind | "all";
  projectIds?: string[];
  limitPerProject?: number;
}

export interface CrossProjectPullRequestItem {
  projectId: string;
  projectName: string;
  repoPath: string;
  host: string;
  pr: PullRequestSummary;
  linkedSessionCount?: number;
}

export interface CrossProjectLinkedProject {
  projectId: string;
  projectName: string;
  provider: SourceControlProviderKind | string;
  host: string;
  repoPath: string;
  defaultBranch: string;
  prCount: number;
  hasMore: boolean;
  nextCursor?: string | null;
  totalCount?: number | null;
}

export interface CrossProjectUnlinkedProject {
  projectId: string;
  projectName: string;
  workingDir: string;
}

export interface CrossProjectPullRequestError {
  projectId: string;
  projectName: string;
  provider: SourceControlProviderKind | string;
  repoPath: string;
  message: string;
}

export interface CrossProjectPullRequestPage {
  items: CrossProjectPullRequestItem[];
  errors: CrossProjectPullRequestError[];
  configuredProjectCount: number;
  linkedProjects?: CrossProjectLinkedProject[];
  unlinkedProjects?: CrossProjectUnlinkedProject[];
}

export interface CreatePullRequestInput {
  title: string;
  body: string;
  headBranch: string;
  baseBranch: string;
  isDraft?: boolean;
}

export type PrFilterQueue =
  | "all"
  | "needs_action"
  | "to_review"
  | "my_prs"
  | "ready_to_merge"
  | "merged";

export type PrFilterStateValue = "open" | "merged" | "closed" | "all";
export type PrFilterProviderValue = "all" | SourceControlProviderKind;
export type PrFilterCiValue = "all" | "failing" | "pending" | "passing";
export type PrFilterReviewValue =
  | "all"
  | "approved"
  | "changes_requested"
  | "pending";
export type PrFilterSortMode =
  | "triage"
  | "updated"
  | "newest"
  | "oldest"
  | "smallest_diff"
  | "most_discussed";
export type PrFilterGroupMode =
  | "triage"
  | "flat"
  | "project"
  | "author"
  | "provider";
export type PrFilterDensity = "comfortable" | "compact";

export interface PrFilterState {
  queue: PrFilterQueue;
  stateFilter: PrFilterStateValue;
  projectFilter: string;
  providerFilter: PrFilterProviderValue;
  ciFilter: PrFilterCiValue;
  reviewFilter: PrFilterReviewValue;
  authorFilter: string;
  labelFilter: string;
  search: string;
  sortMode: PrFilterSortMode;
  groupMode: PrFilterGroupMode;
  density: PrFilterDensity;
}

export interface PrFilterPreset {
  id: string;
  name: string;
  filters: PrFilterState;
  createdAt: string;
  updatedAt: string;
}

export interface PrViewState {
  scopeKey: string;
  filters: PrFilterState;
  activePresetId: string | null;
  updatedAt: string;
}

export interface IssueCapabilities {
  create: boolean;
  comment: boolean;
  setState: boolean;
  labels: boolean;
  workItemTypes: boolean;
  linkedPullRequests: boolean;
}

export interface IssueStateOption {
  name: string;
  category: "open" | "in_progress" | "closed" | string;
}

export interface IssueLinkedPullRequest {
  number: number;
  title?: string | null;
  url: string;
  state?: string | null;
}

export interface IssueSummary {
  provider: SourceControlProviderKind;
  key: string;
  displayKey: string;
  title: string;
  url: string;
  state: string;
  stateCategory: "open" | "in_progress" | "closed" | string;
  workItemType?: string | null;
  author?: PullRequestActor | null;
  assignees: PullRequestActor[];
  labels: PullRequestLabel[];
  commentCount: number;
  createdAt: string;
  updatedAt: string;
  isAssignedToViewer?: boolean | null;
  isAuthoredByViewer?: boolean | null;
  linkedSessionCount?: number | null;
}

export interface IssueComment {
  id: string;
  author?: PullRequestActor | null;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export interface IssueDetail {
  summary: IssueSummary;
  body: string;
  states: IssueStateOption[];
  comments: IssueComment[];
  linkedPullRequests: IssueLinkedPullRequest[];
  capabilities: IssueCapabilities;
}

export interface IssueListFilter {
  state?: "open" | "closed" | "all";
  involvement?: "all" | "assigned" | "authored";
  search?: string;
  labels?: string[];
  limit?: number;
  page?: number;
}

export interface IssuePage {
  items: IssueSummary[];
  hasMore: boolean;
  capabilities: IssueCapabilities;
}

export interface CrossProjectIssueFilter {
  state?: "open" | "closed" | "all";
  involvement?: "all" | "assigned" | "authored";
  search?: string;
  labels?: string[];
  provider?: SourceControlProviderKind | "all";
  projectIds?: string[];
  limitPerProject?: number;
  page?: number;
}

export interface CrossProjectIssueItem {
  projectId: string;
  projectName: string;
  repoPath: string;
  issueScope: string;
  host: string;
  issue: IssueSummary;
  linkedSessionCount: number;
}

export interface CrossProjectIssueError {
  projectId: string;
  projectName: string;
  provider: SourceControlProviderKind | string;
  issueScope: string;
  message: string;
}

export interface CrossProjectLinkedIssueProject {
  projectId: string;
  projectName: string;
  provider: SourceControlProviderKind | string;
  host: string;
  repoPath: string;
  issueScope: string;
  issueCount: number;
  hasMore: boolean;
  capabilities: IssueCapabilities | null;
}

export interface CrossProjectIssuePage {
  items: CrossProjectIssueItem[];
  errors: CrossProjectIssueError[];
  configuredProjectCount: number;
  page: number;
  hasMore: boolean;
  linkedProjects: CrossProjectLinkedIssueProject[];
  unlinkedProjects: CrossProjectUnlinkedProject[];
}

export type IssueFilterQueue =
  | "all_open"
  | "assigned_to_me"
  | "unassigned"
  | "in_progress"
  | "closed"
  | "all";

export type IssueFilterStateValue = "open" | "in_progress" | "closed" | "all";
export type IssueFilterProviderValue = "all" | SourceControlProviderKind;
export type IssueFilterSortMode =
  | "triage"
  | "updated"
  | "newest"
  | "oldest"
  | "most_discussed";
export type IssueFilterGroupMode =
  | "triage"
  | "flat"
  | "project"
  | "state"
  | "assignee"
  | "provider"
  | "type";
export type IssueFilterDensity = "comfortable" | "compact";

export interface IssueFilterState {
  queue: IssueFilterQueue;
  stateFilter: IssueFilterStateValue;
  projectFilter: string;
  providerFilter: IssueFilterProviderValue;
  assigneeFilter: string;
  authorFilter: string;
  labelFilter: string;
  typeFilter: string;
  search: string;
  sortMode: IssueFilterSortMode;
  groupMode: IssueFilterGroupMode;
  density: IssueFilterDensity;
}

export interface IssueFilterPreset {
  id: string;
  name: string;
  filters: IssueFilterState;
  createdAt: string;
  updatedAt: string;
}

export interface IssueViewState {
  scopeKey: string;
  filters: IssueFilterState;
  activePresetId: string | null;
  updatedAt: string;
}

export interface CreateIssueInput {
  title: string;
  body: string;
  labels?: string[];
  workItemType?: string;
}

export interface ChatMacro {
  id: string;
  trigger: string;
  description: string;
  template: string;
  created_at: string;
  updated_at: string;
}

export interface VoiceModelStatus {
  modelId: string;
  modelName: string;
  installed: boolean;
  loaded: boolean;
  downloading: boolean;
  downloadedBytes: number;
  totalBytes: number;
  sizeOnDiskBytes: number;
  modelDir: string;
  currentFile?: string | null;
  error?: string | null;
}

export interface VoiceDownloadProgressEvent {
  modelId: string;
  status: "downloading" | "ready" | "cancelled" | "error" | string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  currentFile?: string | null;
  error?: string | null;
}

export interface VoiceTranscriptionResult {
  text: string;
  durationMs: number;
}

export interface VoiceStreamStartResult {
  streamId: string;
}

export interface VoiceTranscriptPartialEvent {
  sessionId: string;
  streamId: string;
  revision: number;
  committed: string;
  tentative: string;
}

export interface ProjectDevinConfig {
  projectId: string;
  orgId: string;
  repos: string[];
  playbookId: string;
  playbookTitle: string;
  snapshotId: string;
  snapshotName: string;
  maxAcuLimit?: number | null;
  tags: string[];
  updatedAt: string;
}

export interface DevinPullRequest {
  prUrl: string;
  prState?: string | null;
}

export interface DevinSessionInfo {
  sessionId: string;
  orgId?: string | null;
  status: string;
  statusDetail?: string | null;
  title?: string | null;
  url?: string | null;
  acusConsumed?: number | null;
  sessionSize?: string | null;
  numUserMessages?: number | null;
  numDevinMessages?: number | null;
  devinMode?: string | null;
  pullRequests: DevinPullRequest[];
  tags: string[];
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface DevinRepository {
  id?: string | null;
  fullName: string;
  url?: string | null;
  defaultBranch?: string | null;
}

export interface DevinPlaybook {
  playbookId: string;
  title: string;
  body?: string | null;
}

export interface DevinBlueprint {
  id: string;
  name: string;
  description?: string | null;
  status?: string | null;
}

export interface DevinOrgResources {
  repositories: DevinRepository[];
  playbooks: DevinPlaybook[];
  blueprints: DevinBlueprint[];
}

export type SkillScope = "project" | "global";

export type SkillSource =
  | "agents"
  | "agents_config"
  | "claude"
  | "codex"
  | "gemini"
  | "opencode"
  | "goose";

export interface SkillResources {
  scripts: string[];
  references: string[];
  assets: string[];
}

export interface AgentSkill {
  skillKey: string;
  name: string;
  description: string;
  scope: SkillScope;
  source: SkillSource;
  isWritable: boolean;
  enabled: boolean;
  shadowedBy?: string | null;
  filePath: string;
  baseDir: string;
  license?: string | null;
  compatibility?: string | null;
  allowedTools?: string | null;
  paths: string[];
  metadata: Record<string, string>;
  disableModelInvocation: boolean;
  resources: SkillResources;
  warnings: string[];
  body?: string | null;
}

export interface SaveAgentSkillInput {
  scope: SkillScope;
  projectId?: string | null;
  name: string;
  description: string;
  body: string;
  license?: string | null;
  compatibility?: string | null;
  allowedTools?: string | null;
  paths?: string[];
  metadata?: Record<string, string>;
  disableModelInvocation?: boolean;
  originalName?: string | null;
}

export interface GenerateCustomThemeInput {
  prompt: string;
  mode?: "create" | "refine";
  basePresetId?: string | null;
  preferredPolarity?: "dark" | "light" | null;
  agentConnectionId?: string | null;
  currentName?: string | null;
  currentTokens?: Record<string, string> | null;
  currentGlass?: import("./themes").ThemeGlassSettings | null;
}

export interface GeneratedCustomTheme {
  name: string;
  polarity: "dark" | "light";
  tokens: Record<string, string>;
  glass?: import("./themes").ThemeGlassSettings | null;
  warnings: string[];
  agentId?: string | null;
}

// On-Disk History Importers (Claude Code, Codex, Gemini CLI)
export type ImportSource = "claude_code" | "codex" | "gemini_cli";

export interface DiscoveredExternalSession {
  id: string;
  source: ImportSource;
  sourceSessionId: string;
  sourcePath: string;
  title: string;
  projectPath?: string | null;
  messageCount: number;
  startedAt?: string | null;
  updatedAt?: string | null;
  previewSnippet: string;
}

export interface ExternalSessionMessage {
  role: "user" | "assistant" | string;
  content: string;
  timestamp?: string | null;
}

export interface ExternalSessionPreview {
  session: DiscoveredExternalSession;
  messages: ExternalSessionMessage[];
}

export interface ImportExternalSessionItem {
  source: ImportSource;
  sourcePath: string;
  titleOverride?: string | null;
}

export interface ImportedSessionSummary {
  sessionId: string;
  title: string;
  source: ImportSource;
  sourcePath: string;
  projectId?: string | null;
  messageCount: number;
}

export interface ImportExternalSessionsResult {
  imported: ImportedSessionSummary[];
  skipped: number;
  errors: string[];
}

// AI Commit Message & PR Title/Description Generation
export interface GenerateCommitMessageInput {
  sessionId?: string | null;
  projectId?: string | null;
  changes?: FileChangeEntry[] | null;
  agentConnectionId?: string | null;
}

export interface GeneratedCommitMessage {
  message: string;
  agentId?: string | null;
}

export interface GeneratePrDraftInput {
  projectId: string;
  headBranch: string;
  baseBranch: string;
  agentConnectionId?: string | null;
}

export interface GeneratedPrDraft {
  title: string;
  body: string;
  agentId?: string | null;
}

export type WorkerNodeKind = "remote_helix" | "container_profile" | "ssh_remote";
export type WorkerSyncStrategy = "git_remote" | "git_bundle" | "none";
export type ContainerRuntimeKind = "docker" | "podman";

export interface ContainerProfileConfig {
  runtime: ContainerRuntimeKind;
  image: string;
  env?: Record<string, string>;
  volumes?: string[];
  network?: string | null;
  port?: number;
  extraArgs?: string[];
  workingDir?: string | null;
}

export interface SshWorkerConfig {
  destination: string;
  port?: number | null;
  identityFile?: string | null;
  remoteBinary?: string | null;
  remotePort?: number;
  remoteDbPath?: string | null;
  workingDir?: string | null;
  sshOptions?: string[];
  autoStartServer?: boolean;
}

export type WorkerPermissionMode = "allow_all" | "ask" | "read_only" | "deny_all";

export interface WorkerNode {
  id: string;
  name: string;
  kind: WorkerNodeKind | string;
  url: string;
  hasToken: boolean;
  environmentId?: string | null;
  maxPermissionMode?: WorkerPermissionMode | string;
  os?: string | null;
  arch?: string | null;
  version?: string | null;
  labels: string[];
  defaultAgentConnectionId?: string | null;
  configJson: string;
  enabled: boolean;
  propagateSkills?: boolean;
  lastSeenAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertWorkerNodeInput {
  name: string;
  kind?: WorkerNodeKind | string;
  url?: string;
  authToken?: string | null;
  deviceId?: string | null;
  pairingCode?: string | null;
  environmentId?: string | null;
  maxPermissionMode?: WorkerPermissionMode | string | null;
  labels?: string[];
  defaultAgentConnectionId?: string | null;
  configJson?: string;
  enabled?: boolean;
  propagateSkills?: boolean;
}

export interface ProjectNodeMapping {
  id: string;
  projectId: string;
  nodeId: string;
  remoteWorkingDir: string;
  syncStrategy: WorkerSyncStrategy | string;
  remoteAgentConnectionId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertProjectNodeMappingInput {
  projectId: string;
  nodeId: string;
  remoteWorkingDir: string;
  syncStrategy?: WorkerSyncStrategy | string;
  remoteAgentConnectionId?: string | null;
}

export interface RemoteAgentSummary {
  id: string;
  name: string;
  transport: string;
  isDefault: boolean;
}

export interface RemoteWorkerTelemetry {
  cpuUsagePercent: number;
  cpuCores: number;
  ramUsedBytes: number;
  ramAvailableBytes?: number;
  ramTotalBytes: number;
  ramUsedGb: number;
  ramTotalGb: number;
  ramUsedPercent: number;
  diskFreeGb?: number | null;
  diskTotalGb?: number | null;
  diskMount?: string | null;
  diskAvailableBytes?: number | null;
  diskTotalBytes?: number | null;
  activeSessions: number;
  activeWorkstreams: number;
  queuedWorkstreams: number;
  collectedAt: string;
}

export interface WorkerNodeTelemetryStatus {
  nodeId: string;
  online: boolean;
  telemetry?: RemoteWorkerTelemetry | null;
  activeWorkstreams: number;
  queuedWorkstreams: number;
  error?: string | null;
}

export interface WorkerCapabilities {
  environmentId?: string | null;
  os: string;
  arch: string;
  version: string;
  gitAvailable: boolean;
  agents: RemoteAgentSummary[];
  telemetry?: RemoteWorkerTelemetry | null;
}

export interface WorkerNodeProbeResult {
  node: WorkerNode;
  online: boolean;
  capabilities?: WorkerCapabilities | null;
  telemetry?: RemoteWorkerTelemetry | null;
  error?: string | null;
}

export type FleetUpdateTargetScope = "all" | "server_only" | "providers_only";

export type FleetNodeStage =
  | "queued"
  | "connecting"
  | "checking"
  | "updating_server"
  | "restarting"
  | "verifying_server"
  | "updating_providers"
  | "completed"
  | "up_to_date"
  | "skipped"
  | "failed";

export interface FleetUpdateRequest {
  nodeIds?: string[] | null;
  scope?: FleetUpdateTargetScope;
  presetIds?: string[] | null;
  maxConcurrency?: number | null;
}

export interface WorkerServerUpdateSummary {
  currentVersion?: string | null;
  latestVersion?: string | null;
  updateAvailable: boolean;
  selfUpdateSupported: boolean;
  error?: string | null;
}

export interface FleetNodeUpdateStatus {
  nodeId: string;
  nodeName: string;
  kind: WorkerNodeKind | string;
  online: boolean;
  eligible: boolean;
  skipReason?: string | null;
  serverUpdate?: WorkerServerUpdateSummary | null;
  providers: AcpProviderUpdateCheck[];
  error?: string | null;
  checkedAt: string;
}

export interface FleetNodeUpdateOutcome {
  nodeId: string;
  nodeName: string;
  stage: FleetNodeStage;
  ok: boolean;
  serverUpdated: boolean;
  previousServerVersion?: string | null;
  newServerVersion?: string | null;
  providerResults: AcpProviderUpdateResult[];
  skipReason?: string | null;
  error?: string | null;
  startedAt: string;
  finishedAt: string;
}

export interface FleetUpdateRunResult {
  runId: string;
  scope: FleetUpdateTargetScope;
  nodes: FleetNodeUpdateOutcome[];
  totalNodes: number;
  succeededNodes: number;
  upToDateNodes: number;
  skippedNodes: number;
  failedNodes: number;
  startedAt: string;
  finishedAt: string;
}

export interface FleetUpdateProgressEvent {
  runId: string;
  nodeId: string;
  nodeName: string;
  stage: FleetNodeStage | string;
  percent?: number | null;
  message?: string | null;
  currentProvider?: string | null;
  error?: string | null;
}

export interface DelegateRemoteTaskInput {
  parentSessionId: string;
  targetNodeId: string;
  prompt: string;
  title?: string | null;
  agentConnectionId?: string | null;
  useWorktree?: boolean;
  keepAlive?: boolean;
  autoApprove?: boolean;
  configOptions?: Record<string, string>;
  detach?: boolean;
  propagateSkills?: boolean | null;
}

export interface UiPreferencesSnapshot {
  settings: import("./settings").AppSettings;
  hasSavedSettings: boolean;
  appearance: import("./themes").AppearanceSettings;
  hasSavedAppearance: boolean;
  customThemes: import("./themes").CustomTheme[];
  hasSavedCustomThemes: boolean;
  pinnedSessionIds: string[];
  hasSavedPinnedSessions: boolean;
}

export type UiPreferencesUpdateKind =
  | "settings"
  | "appearance"
  | "custom_themes"
  | "pinned_sessions";

export interface UiPreferencesUpdatedEvent {
  kind: UiPreferencesUpdateKind | string;
  settings?: import("./settings").AppSettings;
  appearance?: import("./themes").AppearanceSettings;
  customThemes?: import("./themes").CustomTheme[];
  pinnedSessionIds?: string[];
  updatedAt: string;
}

export interface WorkerSettingsSyncOptions {
  includeUiSettings?: boolean;
  includeAppearance?: boolean;
  includeCustomThemes?: boolean;
  includeFeatureFlags?: boolean;
  includeDefaultAgentPreferences?: boolean;
}

export interface WorkerSyncedFeatureFlags {
  agentSkillsCatalogInjectionEnabled?: boolean | null;
}

export interface WorkerDefaultAgentPreferences {
  defaultAgentName?: string | null;
  defaultAgentTransport?: string | null;
  defaultConfigOptions: Record<string, string>;
}

export interface WorkerSettingsSyncPayload {
  schemaVersion: number;
  uiSettings?: import("./settings").AppSettings | null;
  uiAppearance?: import("./themes").AppearanceSettings | null;
  customThemes?: import("./themes").CustomTheme[] | null;
  featureFlags?: WorkerSyncedFeatureFlags | null;
  defaultAgentPreferences?: WorkerDefaultAgentPreferences | null;
  exportedAt: string;
}

export interface WorkerSettingsSyncResult {
  ok: boolean;
  nodeId?: string | null;
  nodeName?: string | null;
  appliedDomains: string[];
  warnings: string[];
  syncedAt: string;
}

export interface DelegateRemoteTaskResult {
  sessionId: string;
  remoteTaskId: string;
  nodeId: string;
  nodeName: string;
  nodeKind: WorkerNodeKind | string;
  status: string;
  error?: string | null;
  keepAlive: boolean;
  remoteSessionId?: string | null;
  remoteWorkingDir?: string | null;
  output: string;
}

export interface RemoteDelegationSnapshot {
  remoteTaskId: string;
  parentSessionId: string;
  sessionId: string;
  nodeId: string;
  nodeName: string;
  nodeKind: WorkerNodeKind | string;
  title: string;
  status: string;
  error?: string | null;
  keepAlive: boolean;
  remoteSessionId?: string | null;
  remoteWorkingDir?: string | null;
  output: string;
  startedAt: string;
  updatedAt: string;
}

export interface MessageCategoryStat {
  rowCount: number;
  totalBytes: number;
  prunedCount: number;
}

export interface StorageBreakdown {
  tool: MessageCategoryStat;
  changes: MessageCategoryStat;
  chat: MessageCategoryStat;
  inlineAttachments: number;
  inlineAttachmentRows: number;
  other: MessageCategoryStat;
}

export interface StorageStats {
  dbPath: string;
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  totalDbBytes: number;
  pageSize: number;
  pageCount: number;
  freelistCount: number;
  freelistReclaimableBytes: number;
  totalSessions: number;
  totalMessages: number;
  breakdown: StorageBreakdown;
  attachments: AttachmentStorageStats;
  totalBytes: number;
}

export type StorageCleanupOperation =
  | "prune_tool_payloads"
  | "prune_diff_payloads"
  | "clean_attachments"
  | "delete_old_sessions"
  | "compact_database";

export interface StorageCleanupRequest {
  operation: StorageCleanupOperation;
  olderThanDays?: number;
  sessionId?: string;
  projectId?: string;
}

export interface StorageCleanupPreview {
  operation: StorageCleanupOperation;
  affectedSessions: number;
  affectedMessages: number;
  affectedAttachmentRows: number;
  affectedAttachmentFiles: number;
  skippedActiveSessions: number;
  estimatedReclaimableBytes: number;
}

export interface StorageCleanupResult {
  operation: StorageCleanupOperation;
  affectedSessions: number;
  affectedMessages: number;
  affectedAttachmentRows: number;
  affectedAttachmentFiles: number;
  skippedActiveSessions: number;
  reclaimedBytes: number;
  compacted: boolean;
  dbBytesBefore: number;
  dbBytesAfter: number;
}

export interface AutoRetentionConfig {
  enabled: boolean;
  retentionDays: number;
  lastRunAt?: string | null;
}

// Scheduled & Webhook / Event-Driven Automations
export type AutomationExecutionMode = "prompt" | "teamwork" | "enqueue_task";
export type AutomationTriggerType =
  | "schedule"
  | "webhook"
  | "source_control_event";
export type AutomationRunTrigger =
  | "schedule"
  | "manual"
  | "webhook"
  | "source_control_event";
export type AutomationRunStatus = "running" | "completed" | "failed" | "cancelled";
export type WebhookProvider = "generic" | "github" | "gitlab" | "azure_devops";
export type WebhookFieldRuleOperator =
  | "equals"
  | "not_equals"
  | "contains"
  | "starts_with"
  | "exists"
  | "in";
export type WebhookDeliveryStatus =
  | "accepted"
  | "filtered"
  | "duplicate"
  | "skipped_disabled"
  | "skipped_project_paused"
  | "rejected_signature"
  | "rejected_rate_limited"
  | "rejected_payload"
  | "failed";

export interface WebhookFieldRule {
  path: string;
  operator: WebhookFieldRuleOperator | string;
  value?: string | null;
}

export interface WebhookEventFilter {
  eventTypes?: string[];
  actions?: string[];
  branches?: string[];
  labels?: string[];
  rules?: WebhookFieldRule[];
}

export interface Automation {
  id: string;
  name: string;
  description: string;
  projectId?: string | null;
  workingDir?: string | null;
  executionMode: AutomationExecutionMode | string;
  agentConnectionId?: string | null;
  configOptionsJson: string;
  teamPresetId?: string | null;
  promptTemplate: string;
  cronExpression: string;
  timezone: string;
  enabled: boolean;
  targetNodeId?: string | null;
  useWorktree: boolean;
  permissionPolicy: string;
  notifyOnCompletion: boolean;
  notifyOnFailure: boolean;
  triggerType?: AutomationTriggerType | string;
  webhookTriggerId?: string | null;
  webhookProvider?: WebhookProvider | string;
  hasWebhookSecret?: boolean;
  webhookSecretPreview?: string | null;
  eventFilterJson?: string;
  rateLimitPerMinute?: number;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  lastStatus?: AutomationRunStatus | string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationRun {
  id: string;
  automationId: string;
  trigger: AutomationRunTrigger | string;
  status: AutomationRunStatus | string;
  sessionId?: string | null;
  teamworkRunId?: string | null;
  remoteTaskId?: string | null;
  queuedTaskId?: string | null;
  webhookDeliveryId?: string | null;
  resolvedPrompt: string;
  outputSummary?: string | null;
  error?: string | null;
  startedAt: string;
  finishedAt?: string | null;
  createdAt: string;
}

export interface CronPreviewResult {
  valid: boolean;
  description: string;
  nextRuns: string[];
  error?: string | null;
}

export interface CreateAutomationInput {
  name: string;
  description?: string;
  projectId?: string | null;
  workingDir?: string | null;
  executionMode?: AutomationExecutionMode;
  agentConnectionId?: string | null;
  configOptionsJson?: string;
  teamPresetId?: string | null;
  promptTemplate: string;
  cronExpression?: string;
  timezone?: string;
  enabled?: boolean;
  targetNodeId?: string | null;
  useWorktree?: boolean;
  permissionPolicy?: string;
  notifyOnCompletion?: boolean;
  notifyOnFailure?: boolean;
  triggerType?: AutomationTriggerType;
  webhookProvider?: WebhookProvider;
  webhookSecret?: string | null;
  eventFilterJson?: string;
  rateLimitPerMinute?: number;
}

export interface UpdateAutomationInput {
  name?: string;
  description?: string;
  projectId?: string | null;
  workingDir?: string | null;
  executionMode?: AutomationExecutionMode;
  agentConnectionId?: string | null;
  configOptionsJson?: string;
  teamPresetId?: string | null;
  promptTemplate?: string;
  cronExpression?: string;
  timezone?: string;
  enabled?: boolean;
  targetNodeId?: string | null;
  useWorktree?: boolean;
  permissionPolicy?: string;
  notifyOnCompletion?: boolean;
  notifyOnFailure?: boolean;
  triggerType?: AutomationTriggerType;
  webhookProvider?: WebhookProvider;
  webhookSecret?: string | null;
  eventFilterJson?: string;
  rateLimitPerMinute?: number;
}

export interface WebhookDelivery {
  id: string;
  automationId: string;
  triggerId: string;
  deliveryId?: string | null;
  eventType?: string | null;
  provider: WebhookProvider | string;
  status: WebhookDeliveryStatus | string;
  httpStatus: number;
  reason?: string | null;
  requestHeadersJson: string;
  payloadPreview: string;
  resolvedPrompt?: string | null;
  automationRunId?: string | null;
  sessionId?: string | null;
  queuedTaskId?: string | null;
  teamworkRunId?: string | null;
  receivedAt: string;
  processedAt?: string | null;
}

export interface RotateWebhookSecretResult {
  automation: Automation;
  secret: string;
}

export interface TestWebhookInput {
  automationId?: string | null;
  provider?: WebhookProvider | string | null;
  eventType?: string | null;
  headers?: Record<string, string>;
  payloadJson: string;
  eventFilterJson?: string | null;
  promptTemplate?: string | null;
  automationName?: string | null;
  projectId?: string | null;
  timezone?: string | null;
}

export interface TestWebhookResult {
  validPayload: boolean;
  detectedEventType: string;
  matchedFilter: boolean;
  filterReason?: string | null;
  projectLifecycleStatus?: string | null;
  wouldSkipPausedProject: boolean;
  renderedPrompt: string;
  extractedVariables: Record<string, string>;
  missingVariables: string[];
  error?: string | null;
}

// Project-Level Unattended Task Queue
export type QueuedTaskStatus =
  | "queued"
  | "running"
  | "needs_review"
  | "done"
  | "failed"
  | "cancelled";

export interface ProjectTaskQueueConfig {
  projectId: string;
  maxConcurrency: number;
  autoStart: boolean;
  defaultAgentConnectionId?: string | null;
  defaultTeamPresetId?: string | null;
  defaultTargetNodeId?: string | null;
  defaultUseWorktree: boolean;
  updatedAt: string;
}

export interface UpdateProjectTaskQueueConfigInput {
  maxConcurrency?: number;
  autoStart?: boolean;
  defaultAgentConnectionId?: string | null;
  defaultTeamPresetId?: string | null;
  defaultTargetNodeId?: string | null;
  defaultUseWorktree?: boolean;
}

export interface QueuedTask {
  id: string;
  projectId: string;
  title: string;
  description: string;
  prompt: string;
  status: QueuedTaskStatus | string;
  priority: number;
  position: number;
  executionMode: AutomationExecutionMode | string;
  agentConnectionId?: string | null;
  configOptionsJson: string;
  teamPresetId?: string | null;
  targetNodeId?: string | null;
  useWorktree: boolean;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  worktreeBaseCommit?: string | null;
  sessionId?: string | null;
  teamworkRunId?: string | null;
  remoteTaskId?: string | null;
  sourceProvider?: string | null;
  sourceIssueKey?: string | null;
  sourceIssueUrl?: string | null;
  sourceIssueTitle?: string | null;
  originConnectorId?: string | null;
  originPlatform?: string | null;
  claimedBy?: string | null;
  claimedAt?: string | null;
  attemptCount: number;
  maxRetries: number;
  resultSummary?: string | null;
  error?: string | null;
  diffSummaryJson?: string | null;
  prUrl?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateQueuedTaskInput {
  projectId: string;
  title: string;
  description?: string;
  prompt: string;
  priority?: number;
  executionMode?: AutomationExecutionMode;
  agentConnectionId?: string | null;
  configOptionsJson?: string;
  teamPresetId?: string | null;
  targetNodeId?: string | null;
  useWorktree?: boolean;
  maxRetries?: number;
  sourceProvider?: string | null;
  sourceIssueKey?: string | null;
  sourceIssueUrl?: string | null;
  sourceIssueTitle?: string | null;
  originConnectorId?: string | null;
  originPlatform?: string | null;
}

export interface UpdateQueuedTaskInput {
  title?: string;
  description?: string;
  prompt?: string;
  priority?: number;
  executionMode?: AutomationExecutionMode;
  agentConnectionId?: string | null;
  configOptionsJson?: string;
  teamPresetId?: string | null;
  targetNodeId?: string | null;
  useWorktree?: boolean;
  maxRetries?: number;
}

export interface CreateQueuedTaskFromIssueInput {
  projectId: string;
  issueKey: string;
  executionMode?: AutomationExecutionMode;
  agentConnectionId?: string | null;
  teamPresetId?: string | null;
  targetNodeId?: string | null;
  useWorktree?: boolean;
  priority?: number;
  extraInstructions?: string | null;
}

export interface TaskDiffSummary {
  filesChanged: number;
  insertions: number;
  deletions: number;
  branch?: string | null;
  worktreePath?: string | null;
}

export interface TaskDiffFile {
  path: string;
  status: string;
  insertions: number;
  deletions: number;
  patch: string;
}

export interface TaskDiffDetail {
  taskId: string;
  branch?: string | null;
  worktreePath?: string | null;
  summary: TaskDiffSummary;
  files: TaskDiffFile[];
}

// ── Worktree Config, Hooks & Checkpoints (Issue #23) ──

export type WorktreeTrustStatus =
  | "not_applicable"
  | "trusted"
  | "untrusted"
  | "changed";

export interface WorktreeBlockedPath {
  path: string;
  reason: string;
}

export interface WorktreeRepoTrustRecord {
  repoRoot: string;
  trusted: boolean;
  configHash: string;
  approvedAt: string | null;
  updatedAt: string;
}

export interface WorktreeConfigStatus {
  repoRoot: string;
  worktreePath: string | null;
  hasWorktreeinclude: boolean;
  yamlSource: string | null;
  includePatterns: string[];
  setupCommands: string[];
  teardownCommands: string[];
  hooksHash: string;
  trustStatus: WorktreeTrustStatus | string;
  trusted: boolean;
}

export interface WorktreeHookLogLine {
  phase: string;
  commandIndex: number;
  command: string;
  stream: string;
  line: string;
  timestamp: string;
}

export interface WorktreeHookEvent {
  sessionId: string;
  repoRoot: string;
  worktreePath: string;
  phase: "include" | "setup" | "teardown" | string;
  status:
    | "running"
    | "output"
    | "completed"
    | "failed"
    | "awaiting_trust"
    | string;
  commandIndex?: number;
  command?: string;
  stream?: string;
  line?: string;
  exitCode?: number;
  copiedFiles?: string[];
  blockedPaths?: WorktreeBlockedPath[];
  hooksHash?: string;
  setupCommands?: string[];
  teardownCommands?: string[];
  timestamp: string;
}

export interface WorktreeHookRunResult {
  phase: string;
  status: "completed" | "failed" | "awaiting_trust" | "skipped" | string;
  exitCode: number | null;
  logs: WorktreeHookLogLine[];
  error: string | null;
}

export interface WorktreeCheckpoint {
  id: string;
  sessionId: string;
  turnId: string;
  messageId: string | null;
  worktreePath: string;
  repoRoot: string;
  gitRef: string;
  commitSha: string;
  headSha: string;
  treeSha: string;
  promptPreview: string;
  changedFilesCount: number;
  createdAt: string;
}

export interface CheckpointAffectedFile {
  path: string;
  action: "revert" | "delete" | "restore" | string;
  statusCode: string;
  insertions: number;
  deletions: number;
}

export interface CheckpointRestorePreview {
  checkpoint: WorktreeCheckpoint;
  affectedFiles: CheckpointAffectedFile[];
  headWillReset: boolean;
  currentHeadSha: string;
  targetHeadSha: string;
}

export interface CheckpointRestoreResult {
  checkpoint: WorktreeCheckpoint;
  restoredFilesCount: number;
  headReset: boolean;
}

// ── Messaging Connectors Framework & Telegram Bot (Issue #40) ──

export type ConnectorPlatform = "telegram" | string;

export type ConnectorPermissionPolicy =
  | "interactive"
  | "safe"
  | "allow-all"
  | "deny-all";

export type ConnectorMode = "captain" | "direct" | "task_queue";

export type ConnectorRuntimeState =
  | "stopped"
  | "starting"
  | "connected"
  | "reconnecting"
  | "error";

export interface MessagingConnectorRecord {
  id: string;
  platform: ConnectorPlatform;
  name: string;
  enabled: boolean;
  tokenSecretId: string | null;
  defaultProjectId: string | null;
  defaultAgentConnectionId: string | null;
  permissionPolicy: ConnectorPermissionPolicy | string;
  forwardAllNotifications: boolean;
  mirrorDesktopUpdates: boolean;
  configJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateMessagingConnectorInput {
  platform: ConnectorPlatform;
  name: string;
  enabled?: boolean;
  tokenSecretId?: string | null;
  defaultProjectId?: string | null;
  defaultAgentConnectionId?: string | null;
  permissionPolicy?: ConnectorPermissionPolicy | string;
  forwardAllNotifications?: boolean;
  mirrorDesktopUpdates?: boolean;
  configJson?: string;
}

export interface UpdateMessagingConnectorInput {
  name?: string;
  enabled?: boolean;
  tokenSecretId?: string | null;
  defaultProjectId?: string | null;
  defaultAgentConnectionId?: string | null;
  permissionPolicy?: ConnectorPermissionPolicy | string;
  forwardAllNotifications?: boolean;
  mirrorDesktopUpdates?: boolean;
  configJson?: string;
}

export interface ConnectorAllowedSender {
  id: string;
  connectorId: string;
  platformUserId: string;
  platformUsername: string | null;
  displayName: string | null;
  role: "user" | "admin" | string;
  pairedAt: string;
  lastSeenAt: string | null;
}

export interface AddConnectorAllowedSenderInput {
  platformUserId: string;
  platformUsername?: string | null;
  displayName?: string | null;
  role?: "user" | "admin" | string;
}

export interface ConnectorPairingCode {
  id: string;
  connectorId: string;
  code: string;
  expiresAt: string;
  consumedAt: string | null;
  consumedByPlatformUserId: string | null;
  createdAt: string;
}

export interface ConnectorEvent {
  id: string;
  connectorId: string;
  eventType: string;
  level: "info" | "warn" | "error" | string;
  summary: string;
  payloadJson: string;
  createdAt: string;
}

export interface ConnectorStatus {
  connectorId: string;
  platform: ConnectorPlatform;
  name: string;
  enabled: boolean;
  state: ConnectorRuntimeState;
  botUsername: string | null;
  lastError: string | null;
  connectedAt: string | null;
  updatedAt: string;
}

export interface ConnectorTestResult {
  ok: boolean;
  platform: ConnectorPlatform;
  botId: string | null;
  botUsername: string | null;
  displayName: string | null;
  message: string;
}

export interface WorktreeStorageItem {
  projectId: string;
  projectName: string;
  path: string;
  branch: string;
  sizeBytes: number;
  isDirty: boolean;
  isMerged: boolean;
  hasUnpushedCommits: boolean;
  sessionId?: string;
  sessionTitle?: string;
  canClean: boolean;
}

export interface ProjectWorktreeStorageSummary {
  projectId: string;
  projectName: string;
  workingDir: string;
  sizeBytes: number;
  worktreeCount: number;
  cleanableCount: number;
  cleanableSizeBytes: number;
}

export interface WorktreeStorageSummary {
  totalSizeBytes: number;
  worktreeCount: number;
  cleanableCount: number;
  cleanableSizeBytes: number;
  hostFreeDiskBytes: number;
  lowDiskSpaceWarningGb: number;
  lowDiskWarning: boolean;
  projects: ProjectWorktreeStorageSummary[];
  worktrees: WorktreeStorageItem[];
}

export interface WorktreeCleanupReport {
  removedCount: number;
  reclaimedBytes: number;
  skippedDirtyCount: number;
  errors: string[];
}

export interface ScreenStatus {
  /** True when the session's target host (local Linux or remote Linux worker) supports helix-space. */
  available: boolean;
  /** True when a virtual display is currently running for this session. */
  active: boolean;
  /** X11 display identifier when active, e.g. ":11". */
  display?: string | null;
  /** Virtual display resolution, e.g. "1440x900". */
  resolution?: string | null;
  /** Backend name reported by helix-space, e.g. "xvnc" or "xvfb". */
  backend?: string | null;
  /** Relative WebSocket proxy path on helix-server, e.g. "/api/sessions/<id>/screen/ws". */
  wsPath?: string | null;
  /** True if this screen is hosted on a remote worker node rather than the local host. */
  remote?: boolean;
  /** Optional worker node display name when remote === true. */
  workerName?: string | null;
  /** Informative hint when available === false (e.g., non-Linux host or helix-space not installed). */
  reason?: string | null;
}

export interface ScreenWsConnectionInfo {
  /** Full ws:// or wss:// URL (with short-lived ticket query param when authenticated) ready for RFB/noVNC. */
  wsUrl: string;
  /** Optional negotiated subprotocols, e.g. ["binary"]. */
  protocols?: string[];
  /** Current status snapshot. */
  status: ScreenStatus;
}

// Helix Workflows (Phase 1 MVP — #366)
export type WorkflowMode = "strict" | "guided";
export type WorkflowSourceKind = "repo" | "workspace" | "builtin";
export type WorkflowTargetScope = "repo" | "workspace";
export type WorkflowFormat = "yaml" | "markdown";
export type WorkflowInputType =
  | "string"
  | "text"
  | "boolean"
  | "number"
  | "enum";
export type WorkflowOutputType =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "url"
  | "file_path"
  | "string_array"
  | "file_path_array"
  | "json";
export type WorkflowStepKind = "agent" | "check" | "human_gate" | "loop";
export type CheckExpectation = "exit_0" | "exit_nonzero" | "output_matches";
export type LoopExhaustedPolicy = "human_gate" | "fail";
export type WorkflowDiagnosticSeverity = "error" | "warning";
export type WorkflowBindingPolicy = "strict" | "fallback";

export interface WorkflowRoleBinding {
  agentConnectionId?: string | null;
  agentKind?: string | null;
  agentName?: string | null;
  model?: string | null;
  configOptions?: Record<string, string>;
}

export interface WorkflowTeamDefaults {
  preset?: string | null;
  maxParallelWorkers?: number | null;
  autoMergeWorktrees?: boolean | null;
  autoApproveWorkers?: boolean | null;
  maxRetries?: number | null;
  defaultAgentConnectionId?: string | null;
  defaultAgentKind?: string | null;
  defaultAgentName?: string | null;
  defaultModel?: string | null;
  defaultConfigOptions?: Record<string, string> | null;
}

export interface WorkflowInputSpec {
  type: WorkflowInputType;
  label?: string | null;
  placeholder?: string | null;
  description?: string | null;
  default?: unknown;
  required?: boolean;
  primary?: boolean;
  values?: string[];
}

export interface WorkflowOutputField {
  type: WorkflowOutputType;
  required?: boolean;
  values?: string[];
  description?: string | null;
}

export interface WorkflowTrigger {
  type: string;
  label?: string | null;
  cron?: string | null;
  inputsMap?: Record<string, string>;
}

export interface WorkflowWebhookTriggerConfig {
  enabled?: boolean;
  authMode?: WorkflowWebhookAuthMode | string | null;
  requireTimestamp?: boolean | null;
  replayWindowSeconds?: number | null;
  inputMapping?: Record<string, string>;
  filterRules?: WebhookEventFilter | null;
}

export interface WorkflowTriggersConfig {
  webhook?: WorkflowWebhookTriggerConfig | null;
  items?: WorkflowTrigger[];
}

export interface CheckOnFail {
  routeTo?: string | null;
  maxIterations?: number | null;
  action?: string | null;
}

export interface HumanGateAction {
  label?: string | null;
  next?: string | null;
  routeTo?: string | null;
}

export interface HumanGateActions {
  approve?: HumanGateAction | null;
  rework?: HumanGateAction | null;
  reject?: HumanGateAction | null;
}

export interface LoopAgentSpec {
  kind?: WorkflowStepKind;
  title?: string | null;
  role?: string | null;
  skills?: string[];
  useWorktree?: boolean | null;
  agentConnectionId?: string | null;
  agentKind?: string | null;
  agentName?: string | null;
  model?: string | null;
  targetNodeId?: string | null;
  targetNodeName?: string | null;
  configOptions?: Record<string, string>;
  prompt: string;
  outputs?: Record<string, WorkflowOutputField>;
}

export interface LoopCheckSpec {
  kind?: WorkflowStepKind;
  title?: string | null;
  command: string;
  expect?: CheckExpectation | null;
  pattern?: string | null;
  timeoutSeconds?: number | null;
  targetNodeId?: string | null;
  targetNodeName?: string | null;
}

export interface WorkflowStep {
  id: string;
  kind: WorkflowStepKind;
  title: string;
  when?: string | null;
  dependsOn?: string[];
  role?: string | null;
  skills?: string[];
  useWorktree?: boolean | null;
  agentConnectionId?: string | null;
  agentKind?: string | null;
  agentName?: string | null;
  model?: string | null;
  targetNodeId?: string | null;
  targetNodeName?: string | null;
  configOptions?: Record<string, string>;
  prompt?: string | null;
  acceptanceCriteria?: string | null;
  outputs?: Record<string, WorkflowOutputField>;
  command?: string | null;
  expect?: CheckExpectation | null;
  pattern?: string | null;
  timeoutSeconds?: number | null;
  onFail?: CheckOnFail | null;
  previewArtifacts?: string[];
  actions?: HumanGateActions | null;
  timeoutHours?: number | null;
  maxIterations?: number | null;
  passWhen?: string | null;
  onExhausted?: LoopExhaustedPolicy | null;
  evaluator?: LoopAgentSpec | null;
  optimizer?: LoopAgentSpec | null;
  postFixCheck?: LoopCheckSpec | null;
}

export interface WorkflowStage {
  id: string;
  name: string;
  description?: string | null;
  steps: WorkflowStep[];
}

export interface WorkflowDefinition {
  apiVersion: string;
  id: string;
  name: string;
  description: string;
  version: number;
  category: string;
  mode: WorkflowMode;
  /** Unresolved binding policy; defaults to `strict` when omitted. */
  bindingPolicy?: WorkflowBindingPolicy | null;
  team?: WorkflowTeamDefaults | null;
  roles?: Record<string, WorkflowRoleBinding>;
  inputs?: Record<string, WorkflowInputSpec>;
  triggers?: WorkflowTrigger[] | WorkflowTriggersConfig;
  stages: WorkflowStage[];
}

export interface WorkflowCounts {
  stageCount: number;
  stepCount: number;
  agentCount: number;
  checkCount: number;
  gateCount: number;
  loopCount: number;
}

export interface WorkflowStagePreview {
  id: string;
  name: string;
  stepCount: number;
  stepKinds: WorkflowStepKind[];
}

export interface WorkflowValidationDiagnostic {
  path: string;
  line?: number | null;
  severity: WorkflowDiagnosticSeverity;
  code: string;
  message: string;
}

export interface WorkflowValidationResult {
  valid: boolean;
  diagnostics: WorkflowValidationDiagnostic[];
  definition?: WorkflowDefinition | null;
}

/** Structured binding failure detail returned by preview/launch responses. */
export interface WorkflowLaunchErrorDetail {
  code: string;
  path?: string | null;
  actor?: string | null;
  message: string;
  details?: unknown;
}

export interface WorkflowBindingWarning {
  code: string;
  layer: string;
  reference: string;
  reason: string;
}

export interface WorkflowAgentBindingReport {
  refKind: string;
  ref: string;
  resolvedId?: string | null;
  resolvedName?: string | null;
  resolvedKind?: string | null;
  source: string;
  pinned: boolean;
  status: string;
}

export interface WorkflowModelBindingReport {
  ref?: string | null;
  resolvedValue?: string | null;
  displayName?: string | null;
  source?: string | null;
  status: string;
}

export interface WorkflowBindingReportEntry {
  actor: string;
  role?: string | null;
  agent: WorkflowAgentBindingReport;
  model: WorkflowModelBindingReport;
  warnings?: WorkflowBindingWarning[];
}

/** Dry-run launch preview returned by `preview_workflow_run`. */
export interface WorkflowBindingPreview {
  policy: WorkflowBindingPolicy;
  bindingReport?: WorkflowBindingReportEntry[];
  bindingWarnings?: WorkflowBindingWarning[];
  errors?: WorkflowLaunchErrorDetail[];
  requiresFallbackConfirmation: boolean;
}

export interface WorkflowSummary {
  workflowId: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  version: number;
  mode: WorkflowMode;
  bindingPolicy?: WorkflowBindingPolicy | null;
  sourceKind: WorkflowSourceKind;
  format: WorkflowFormat;
  isReadOnly: boolean;
  projectId?: string | null;
  filePath?: string | null;
  relativePath?: string | null;
  shadowedBy?: string | null;
  hasUncommittedChanges: boolean;
  stageCount: number;
  stepCount: number;
  agentCount: number;
  checkCount: number;
  gateCount: number;
  loopCount: number;
  valid: boolean;
  diagnostics?: WorkflowValidationDiagnostic[];
  inputs?: Record<string, WorkflowInputSpec>;
  team?: WorkflowTeamDefaults | null;
  stages?: WorkflowStagePreview[];
  updatedAt?: string | null;
}

export interface WorkflowRecord {
  summary: WorkflowSummary;
  rawContent: string;
  definition?: WorkflowDefinition | null;
}

export interface SaveWorkflowInput {
  targetScope: WorkflowTargetScope;
  projectId?: string | null;
  slug?: string | null;
  workflowId?: string | null;
  format?: WorkflowFormat | null;
  rawContent: string;
}

export interface ForkWorkflowInput {
  sourceWorkflowId: string;
  targetScope: WorkflowTargetScope;
  slug?: string | null;
  projectId?: string | null;
}

export interface WorkflowAiConversationTurn {
  role: "user" | "assistant";
  content: string;
}

export interface WorkflowAiAttachment {
  name: string;
  mimeType?: string | null;
  path?: string | null;
  text?: string | null;
}

export interface GenerateWorkflowWithAiInput {
  projectId?: string | null;
  prompt: string;
  currentYaml?: string | null;
  format?: WorkflowFormat | null;
  agentConnectionId?: string | null;
  configOptions?: Record<string, string> | null;
  /** Client-generated id echoed on `workflow-ai-progress` events. */
  requestId?: string | null;
  /** Prior chat turns for follow-up refinement requests. */
  history?: WorkflowAiConversationTurn[] | null;
  /** When true, the model may ask one round of clarifying questions before drafting. */
  clarifyFirst?: boolean | null;
  /** Optional inline attachments (text files, or metadata-only references for binaries/images). */
  attachments?: WorkflowAiAttachment[] | null;
}

export interface WorkflowAiQuestionOption {
  label: string;
  description?: string | null;
}

export interface WorkflowAiQuestion {
  header?: string | null;
  question: string;
  options: WorkflowAiQuestionOption[];
  multiSelect?: boolean | null;
}

export type WorkflowAiOutcome =
  | "generated"
  | "invalid"
  | "unsupported"
  | "needsInput";

export interface GeneratedWorkflowResult {
  rawContent: string;
  format: WorkflowFormat;
  definition?: WorkflowDefinition | null;
  diagnostics: WorkflowValidationDiagnostic[];
  valid: boolean;
  summary: string;
  repairAttempts: number;
  stackSignals: string[];
  outcome: WorkflowAiOutcome;
  /** Friendly assistant explanation for unsupported or invalid outcomes. */
  assistantMessage?: string | null;
  /** Concrete alternative workflow requests for unsupported outcomes. */
  suggestions: string[];
  /** Clarifying questions for `needsInput` outcomes. */
  questions?: WorkflowAiQuestion[] | null;
}

export interface WorkflowAiProgressEvent {
  requestId?: string | null;
  phase: "generating" | "repairing";
  attempt: number;
  maxRepairAttempts: number;
}

/** Shared launch contract for Wave 2 (#367 runtime compiler and #370 composer UX). */
export interface StartWorkflowRunInput {
  sessionId: string;
  workflowId: string;
  inputs: Record<string, unknown>;
  projectId?: string | null;
  workingDir?: string | null;
  presetId?: string | null;
  workerNodeId?: string | null;
  goalOverride?: string | null;
  agentConnectionId?: string | null;
  configOptions?: Record<string, string> | null;
  /** Per-launch interactive override; headless triggers never set this. */
  bindingPolicyOverride?: WorkflowBindingPolicy | null;
}

export type StartWorkflowRunResponse = TeamworkRun;

// Helix Workflow Webhooks (Phase 2 — #384)
export type WorkflowWebhookAuthMode = "hmac_sha256" | "bearer" | "either";

export type WorkflowWebhookDeliveryStatus =
  | "processing"
  | "accepted"
  | "duplicate"
  | "filtered"
  | "rejected_auth"
  | "rejected_replay"
  | "rejected_payload"
  | "rejected_inputs"
  | "rejected_bindings"
  | "failed";

export type WorkflowWebhookSignatureStatus =
  | "valid_hmac"
  | "valid_bearer"
  | "invalid"
  | "missing"
  | "expired_timestamp"
  | "replayed";

export type WorkflowOutboundEventType =
  | "*"
  | "workflow.run.started"
  | "workflow.gate.awaiting"
  | "workflow.gate.resolved"
  | "workflow.run.completed"
  | "workflow.run.failed";

export type WorkflowOutboundDeliveryStatus = "pending" | "delivered" | "failed";

export interface WorkflowWebhookEndpoint {
  id: string;
  projectId: string | null;
  workflowId: string;
  workflowSlug: string;
  enabled: boolean;
  authMode: WorkflowWebhookAuthMode | string;
  secretRef: string | null;
  replayWindowSeconds: number;
  inputMappingJson: string;
  filterRulesJson: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkflowWebhookEndpointInput {
  projectId?: string | null;
  workflowId: string;
  workflowSlug?: string | null;
  enabled?: boolean | null;
  authMode?: WorkflowWebhookAuthMode | null;
  secretRef?: string | null;
  customSecret?: string | null;
  replayWindowSeconds?: number | null;
  inputMapping?: Record<string, string> | null;
  inputMappingJson?: string | null;
  filterRules?: WebhookEventFilter | null;
  filterRulesJson?: string | null;
}

export interface CreateWorkflowWebhookEndpointResult {
  endpoint: WorkflowWebhookEndpoint;
  signingSecret?: string | null;
}

export interface UpdateWorkflowWebhookEndpointInput {
  enabled?: boolean | null;
  authMode?: WorkflowWebhookAuthMode | null;
  secretRef?: string | null;
  replayWindowSeconds?: number | null;
  inputMapping?: Record<string, string> | null;
  inputMappingJson?: string | null;
  filterRules?: WebhookEventFilter | null;
  filterRulesJson?: string | null;
}

export interface RotateWorkflowWebhookSecretResult {
  endpoint: WorkflowWebhookEndpoint;
  signingSecret: string;
}

export interface WorkflowWebhookDelivery {
  id: string;
  endpointId: string;
  workflowSlug: string;
  deliveryId: string | null;
  status: WorkflowWebhookDeliveryStatus | string;
  signatureStatus: WorkflowWebhookSignatureStatus | string;
  requestHeadersJson: string;
  payloadJson: string;
  mappedInputsJson: string | null;
  runId: string | null;
  sessionId: string | null;
  errorMessage: string | null;
  replayedFromId: string | null;
  createdAt: string;
}

export interface InboundWorkflowWebhookOutcome {
  httpStatus: number;
  status: WorkflowWebhookDeliveryStatus | "not_found" | string;
  signatureStatus: WorkflowWebhookSignatureStatus | string;
  deliveryRecordId?: string | null;
  endpointId?: string | null;
  workflowId?: string | null;
  workflowSlug: string;
  deliveryId?: string | null;
  runId?: string | null;
  sessionId?: string | null;
  mappedInputs?: Record<string, unknown> | null;
  replayedFromId?: string | null;
  error?: string | null;
  duplicate: boolean;
}

export interface WorkflowOutboundWebhook {
  id: string;
  projectId: string | null;
  name: string;
  url: string;
  secretRef: string | null;
  eventsJson: string;
  enabled: boolean;
  maxRetries: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkflowOutboundWebhookInput {
  projectId?: string | null;
  name: string;
  url: string;
  secretRef?: string | null;
  customSecret?: string | null;
  events?: WorkflowOutboundEventType[];
  enabled?: boolean | null;
  maxRetries?: number | null;
}

export interface CreateWorkflowOutboundWebhookResult {
  webhook: WorkflowOutboundWebhook;
  signingSecret?: string | null;
}

export interface UpdateWorkflowOutboundWebhookInput {
  name?: string | null;
  url?: string | null;
  secretRef?: string | null;
  events?: WorkflowOutboundEventType[] | null;
  enabled?: boolean | null;
  maxRetries?: number | null;
}

export interface RotateWorkflowOutboundSecretResult {
  webhook: WorkflowOutboundWebhook;
  signingSecret: string;
}

export interface WorkflowOutboundDelivery {
  id: string;
  webhookId: string;
  eventType: Exclude<WorkflowOutboundEventType, "*"> | string;
  runId: string;
  taskId: string | null;
  payloadJson: string;
  status: WorkflowOutboundDeliveryStatus | string;
  attemptCount: number;
  lastHttpStatus: number | null;
  lastError: string | null;
  createdAt: string;
  completedAt: string | null;
}
