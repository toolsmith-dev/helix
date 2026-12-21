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
  memory_provider?: string | null;
  memory_bank_id?: string | null;
  enabled_mcp_server_ids?: string;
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

export interface Session {
  id: string;
  project_id: string | null;
  title: string;
  agent_connection_id: string | null;
  acp_session_id: string | null;
  worktree_path?: string | null;
  worktree_branch?: string | null;
  parent_session_id?: string | null;
  enabled_mcp_server_ids?: string | null;
  pending_context_mode?: ContextTransferMode | string | null;
  pending_context_payload?: string | null;
  created_at: string;
  updated_at: string;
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

export interface BulkAgentSpec {
  name: string;
  transport: string;
  command: string;
  args: string[];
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
  totalTokens: number;
  llmMs: number;
  toolMs: number;
}

export interface AgentUsageSummary {
  agentName: string;
  modelId?: string | null;
  turns: number;
  steps: number;
  totalTokens: number;
  outputTokens: number;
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
  cacheHitPercent?: number | null;
  daily: DailyUsageBucket[];
  byAgent: AgentUsageSummary[];
  topSessions: SessionUsageSummary[];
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

export type TeamWorkflowMode = "dynamic" | "direct" | "planner_hydrated";

export interface TeamWorkflowPosition {
  x: number;
  y: number;
}

export interface TeamWorkflowNode {
  nodeKey: string;
  role: string;
  title: string;
  instructions?: string;
  acceptanceCriteria?: string;
  useWorktree?: boolean;
  agentConnectionId?: string | null;
  configOptions?: Record<string, string>;
  targetNodeId?: string | null;
  reworkTargetNodeKey?: string | null;
  position?: TeamWorkflowPosition;
}

export interface TeamWorkflowEdge {
  id: string;
  source: string;
  target: string;
}

export interface TeamWorkflowDefinition {
  nodes: TeamWorkflowNode[];
  edges: TeamWorkflowEdge[];
}

export interface TeamRoleConfig {
  role: string;
  label: string;
  agentConnectionId?: string | null;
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
  is_default: boolean;
  workflow_mode?: TeamWorkflowMode | string;
  workflow_json?: string | null;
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
  isDefault?: boolean;
  workflowMode?: TeamWorkflowMode;
  workflow?: TeamWorkflowDefinition | null;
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
    workflowMode?: TeamWorkflowMode;
    workflow?: TeamWorkflowDefinition | null;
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
  workflowMode?: TeamWorkflowMode;
  workflow?: TeamWorkflowDefinition | null;
}

export interface TeamworkRunConfig {
  roles: TeamRoleConfig[];
  maxParallelWorkers: number;
  maxRetries: number;
  autoRunPlan: boolean;
  autoApproveWorkers: boolean;
  workflowMode?: TeamWorkflowMode;
  workflow?: TeamWorkflowDefinition | null;
}

export type TeamworkRunStatus =
  | "planning"
  | "awaiting_approval"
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
  created_at: string;
  updated_at: string;
}

export type TeamworkTaskStatus =
  | "pending"
  | "in_progress"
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
  retry_count: number;
  max_retries: number;
  result_summary?: string | null;
  rework_feedback?: string | null;
  position: number;
  target_node_id?: string | null;
  remote_task_id?: string | null;
  resolved_os?: string | null;
  rework_target_task_key?: string | null;
  created_at: string;
  updated_at: string;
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
  autoRoles?: boolean;
  inheritedConfigOptions?: Record<string, string>;
  workflowMode?: TeamWorkflowMode;
  workflow?: TeamWorkflowDefinition | null;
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
  reworkTargetTaskKey?: string | null;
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
  reworkTargetTaskKey?: string | null;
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
}

export interface ActiveSessionsSummary {
  promptSessionIds: string[];
  teamworkSessionIds: string[];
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

// Source Control (GitHub & Azure DevOps Pull Requests & Issues / Work Items)
export type SourceControlProviderKind = "github" | "azure_devops";

export interface SourceControlConfig {
  id: string;
  provider: SourceControlProviderKind | string;
  host: string;
  authMode: "auto" | "secret" | "env" | "cli" | string;
  tokenRef: string;
  enabled: boolean;
  createdAt: string;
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

export interface WorkerCapabilities {
  environmentId?: string | null;
  os: string;
  arch: string;
  version: string;
  gitAvailable: boolean;
  agents: RemoteAgentSummary[];
}

export interface WorkerNodeProbeResult {
  node: WorkerNode;
  online: boolean;
  capabilities?: WorkerCapabilities | null;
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
