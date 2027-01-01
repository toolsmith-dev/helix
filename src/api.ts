import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { CaptainDispatchTargetOverride } from "./utils/captainDispatchTarget";
import {
  backendInvoke as invoke,
  backendListen,
  buildScreenWsUrl,
  getActiveRemoteBackend,
  getDeviceId,
  isLocalBackend,
  isTauriEnv,
  validateServerUrl,
} from "./backend";
import type {
  AcpListedSession,
  AcpProviderUpdateCheck,
  AcpProviderUpdateResult,
  ActedCaptainCardRecord,
  ActionNeededItem,
  ActiveSessionsSummary,
  AgentAuthMethodInfo,
  AgentAuthStateEvent,
  AgentConnection,
  AgentMemoryStatus,
  AgentRuntimePrereqs,
  AgentSkill,
  AgentTestResult,
  AnswerSessionQuestionResult,
  AppControlConfig,
  AuthProbeResult,
  AutoRetentionConfig,
  Automation,
  AutomationRun,
  AvailableCommand,
  BrowserConfig,
  BrowserState,
  BulkAgentSpec,
  CaptainInternalMessageItem,
  CaptainInternalMessagesPage,
  CaptainLiveState,
  CaptainRolloverResult,
  CaptainWakeup,
  CaptainWakeupWakeOn,
  CaptainWorkstream,
  CaptainWorkstreamState,
  CaptainWorkstreamStatus,
  CaptainWorkstreamSummary,
  ChatMacro,
  ContextTransferMode,
  CreateAutomationInput,
  CreateIssueInput,
  CreateNotificationInput,
  CreatePullRequestInput,
  CreateQueuedTaskFromIssueInput,
  CreateQueuedTaskInput,
  CreateSessionWorkerOptions,
  CronPreviewResult,
  CrossProjectIssueFilter,
  CrossProjectIssuePage,
  CrossProjectPullRequestFilter,
  CrossProjectPullRequestPage,
  CrossProjectQueuedTask,
  DetectedAcpAgent,
  DetectedRepository,
  DetectedShell,
  DevinOrgResources,
  DevinSessionInfo,
  EmbeddedPairingCodeInfo,
  EmbeddedServerStatus,
  FileChangeEntry,
  SessionGitDiffScope,
  SessionGitDiffView,
  FleetNodeUpdateStatus,
  FleetUpdateRequest,
  FleetUpdateRunResult,
  DiscoveredExternalSession,
  ExternalSessionPreview,
  FilesystemEntry,
  FilesystemListResponse,
  GenerateCommitMessageInput,
  GenerateCustomThemeInput,
  GeneratedCommitMessage,
  GeneratedCustomTheme,
  GeneratePrDraftInput,
  GeneratedPrDraft,
  GenerateTeamPresetInput,
  GeneratedTeamPreset,
  GlobalTaskQueueState,
  HandoffSessionWorkerInput,
  InterruptedSessionInfo,
  InterruptedSessionsUpdatedEvent,
  ResumeInterruptedSessionItem,
  ResumeInterruptedSessionsResult,
  HindsightBank,
  HostResourceSnapshot,
  ImportExternalSessionItem,
  ImportExternalSessionsResult,
  ImportSource,
  InboxSummary,
  InboxUpdatedEvent,
  InstallNodejsResult,
  IssueComment,
  IssueDetail,
  IssueFilterPreset,
  IssueFilterState,
  IssueListFilter,
  IssuePage,
  IssueSummary,
  IssueViewState,
  ListNotificationsFilter,
  LocalOAuthLoopbackResult,
  McpOAuthStartResult,
  McpOAuthStatus,
  McpServer,
  MemoryConfig,
  MemoryContext,
  MemoryHealth,
  MemoryItem,
  MemoryReflectResult,
  MemoryScope,
  Message,
  Notification,
  PermissionDecision,
  PermissionPolicy,
  ForkSessionResult,
  PtyScrollback,
  PtySessionInfo,
  ScreenStatus,
  ScreenWsConnectionInfo,
  SessionSearchHit,
  SessionTagAssignment,
  Tag,
  PermissionRule,
  PermissionScope,
  PrFilterPreset,
  PrFilterState,
  PrViewState,
  Project,
  ProjectActivitySummary,
  ReadyWorkstreamBrief,
  ProjectDevinConfig,
  ProjectGitBranches,
  ProjectLifecycleStatus,
  ProjectNodeMapping,
  ProjectSourceControl,
  ProjectTaskQueueConfig,
  QueuedTask,
  QueuedWorkstreamActionResult,
  QueuedWorkstreamSummary,
  WorkstreamQueueUpdatedEvent,
  WorktreeCleanupReport,
  WorktreeStorageSummary,
  TaskDiffDetail,
  TestWebhookInput,
  TestWebhookResult,
  UpdateAutomationInput,
  UpdateProjectMetadataInput,
  UpdateProjectTaskQueueConfigInput,
  UpdateQueuedTaskInput,
  WebhookDelivery,
  AttachmentCleanupStats,
  AttachmentDataResponse,
  AttachmentStorageStats,
  PromptAttachment,
  ProviderQuotaReport,
  ProviderQuotaSnapshot,
  PullRequestCheckFeedback,
  PullRequestComment,
  PullRequestDetail,
  PullRequestListFilter,
  PullRequestPage,
  PullRequestReviewThreadsResponse,
  PullRequestSummary,
  RateLimitBudgetSnapshot,
  ReplyToNotificationResult,
  RevertDiffResult,
  RotateWebhookSecretResult,
  SaveAgentSkillInput,
  SecretMetadata,
  SecretStoreInfo,
  SecretSummary,
  SecretsAccessConfig,
  SecretsAccessMode,
  Session,
  SessionConfigOption,
  SessionKind,
  SessionLiveState,
  SessionSnoozeUpdatedEvent,
  SessionSourceControlLink,
  Skill,
  SkillScope,
  SourceControlConfig,
  SshWorkerConfig,
  StartTeamworkRunInput,
  StartWorkflowRunInput,
  StartWorkflowRunResponse,
  ResolveWorkflowGateInput,
  ResolveWorkflowGateResult,
  WorkflowGateAwaitingEvent,
  WorkflowGateResolvedEvent,
  WorkflowBindingPreview,
  WorkerAgentConnection,
  SaveWorkflowInput,
  ForkWorkflowInput,
  GenerateWorkflowWithAiInput,
  GeneratedWorkflowResult,
  WorkflowAiProgressEvent,
  WorkflowFormat,
  WorkflowRecord,
  WorkflowSummary,
  WorkflowTargetScope,
  WorkflowValidationResult,
  CreateWorkflowWebhookEndpointInput,
  CreateWorkflowWebhookEndpointResult,
  UpdateWorkflowWebhookEndpointInput,
  WorkflowWebhookEndpoint,
  RotateWorkflowWebhookSecretResult,
  WorkflowWebhookDelivery,
  InboundWorkflowWebhookOutcome,
  CreateWorkflowOutboundWebhookInput,
  CreateWorkflowOutboundWebhookResult,
  UpdateWorkflowOutboundWebhookInput,
  WorkflowOutboundWebhook,
  RotateWorkflowOutboundSecretResult,
  WorkflowOutboundDelivery,
  StorageCleanupPreview,
  StorageCleanupRequest,
  StorageCleanupResult,
  StorageStats,
  SubagentActivitySnapshot,
  SwarmMemberSnapshot,
  SwitchSessionContextResult,
  TeamPreset,
  TeamPresetInput,
  TeamRoleConfig,
  TeamworkNote,
  TeamworkRun,
  TeamworkRunSnapshot,
  TeamworkTask,
  TerminalConfig,
  UpsertProjectNodeMappingInput,
  UpsertWorkerNodeInput,
  UiPreferencesSnapshot,
  WorkerCapabilities,
  WorkerNode,
  WorkerNodeProbeResult,
  WorkerNodeTelemetryStatus,
  WorkerSettingsSyncOptions,
  WorkerSettingsSyncPayload,
  WorkerSettingsSyncResult,
  DelegateRemoteTaskInput,
  DelegateRemoteTaskResult,
  RemoteDelegationSnapshot,
  Transport,
  UpdateTeamworkRoleOverrides,
  UpdateTeamworkTaskPatch,
  UpsertTeamworkTaskInput,
  UsageReport,
  UsageTimeframe,
  VoiceModelStatus,
  VoiceStreamStartResult,
  VoiceTranscriptPartialEvent,
  VoiceTranscriptionResult,
  WorkspaceFileContent,
  WorktreeCheckpoint,
  WorktreeConfigStatus,
  WorktreeHookRunResult,
  WorktreeRepoTrustRecord,
  CheckpointRestorePreview,
  CheckpointRestoreResult,
  AddConnectorAllowedSenderInput,
  ConnectorAllowedSender,
  ConnectorEvent,
  ConnectorPairingCode,
  ConnectorStatus,
  ConnectorTestResult,
  CreateMessagingConnectorInput,
  MessagingConnectorRecord,
  UpdateMessagingConnectorInput,
} from "./types";
import type { SessionStats } from "./utils/sessionStats";
import type {
  PendingMessageInput,
  PendingQueueState,
} from "./utils/pendingMessages";
import type { AppearanceSettings, CustomTheme } from "./themes";
import { sanitizeCustomThemes } from "./themes";
import type { AppSettings, FallbackTarget } from "./settings";

// Projects
export const createProject = (
  name: string,
  description: string,
  instructions: string,
  workingDir = "",
  defaultAgentConnectionId: string | null = null,
  defaultConfigOptions = "{}",
  permissionPolicy: PermissionPolicy = "ask",
  worktreeBaseBranch?: string | null,
): Promise<Project> =>
  invoke("create_project", {
    name,
    description,
    instructions,
    workingDir,
    defaultAgentConnectionId,
    defaultConfigOptions,
    permissionPolicy,
    ...(worktreeBaseBranch !== undefined ? { worktreeBaseBranch } : {}),
  });

export const listProjects = (): Promise<Project[]> => invoke("list_projects");

export const getProject = (id: string): Promise<Project> =>
  invoke("get_project", { id });

export const updateProject = (
  id: string,
  name: string,
  description: string,
  instructions: string,
  workingDir: string,
  defaultAgentConnectionId: string | null = null,
  defaultConfigOptions?: string,
  permissionPolicy?: PermissionPolicy,
  metadata?: UpdateProjectMetadataInput,
  worktreeBaseBranch?: string | null,
): Promise<Project> =>
  invoke("update_project", {
    id,
    name,
    description,
    instructions,
    workingDir,
    defaultAgentConnectionId,
    defaultConfigOptions: defaultConfigOptions ?? null,
    permissionPolicy: permissionPolicy ?? null,
    ...(metadata?.lifecycleStatus !== undefined
      ? { lifecycleStatus: metadata.lifecycleStatus }
      : {}),
    ...(metadata?.pinned !== undefined ? { pinned: metadata.pinned } : {}),
    ...(metadata?.groupName !== undefined
      ? { groupName: metadata.groupName }
      : {}),
    ...(metadata?.sortOrder !== undefined
      ? { sortOrder: metadata.sortOrder }
      : {}),
    ...(metadata?.accentColor !== undefined
      ? { accentColor: metadata.accentColor }
      : {}),
    ...(worktreeBaseBranch !== undefined ? { worktreeBaseBranch } : {}),
  });

export const updateProjectMetadata = (
  id: string,
  input: UpdateProjectMetadataInput,
): Promise<Project> => invoke("update_project_metadata", { id, input });

export const setProjectLifecycleStatus = (
  id: string,
  lifecycleStatus: ProjectLifecycleStatus,
): Promise<Project> =>
  invoke("set_project_lifecycle_status", { id, lifecycleStatus });

export const setProjectPinned = (
  id: string,
  pinned: boolean,
): Promise<Project> => invoke("set_project_pinned", { id, pinned });

export const setProjectGroup = (
  id: string,
  groupName?: string | null,
): Promise<Project> =>
  invoke("set_project_group", { id, groupName: groupName ?? null });

export const reorderProjects = (projectIds: string[]): Promise<Project[]> =>
  invoke("reorder_projects", { projectIds });

export const deleteProject = (id: string): Promise<void> =>
  invoke("delete_project", { id });

// Skills
export const createSkill = (
  projectId: string,
  name: string,
  content: string,
): Promise<Skill> =>
  invoke("create_skill", { projectId, name, content });

export const listSkillsForProject = (projectId: string): Promise<Skill[]> =>
  invoke("list_skills_for_project", { projectId });

export const updateSkill = (
  id: string,
  name: string,
  content: string,
): Promise<Skill> => invoke("update_skill", { id, name, content });

export const deleteSkill = (id: string): Promise<void> =>
  invoke("delete_skill", { id });

// Agent Skills (agentskills.io SKILL.md)
export const listAgentSkills = (
  projectId?: string | null,
): Promise<AgentSkill[]> =>
  invoke("list_agent_skills", { projectId: projectId ?? null });

export const getAgentSkill = (
  skillKey: string,
  projectId?: string | null,
): Promise<AgentSkill> =>
  invoke("get_agent_skill", { skillKey, projectId: projectId ?? null });

export const saveAgentSkill = (
  input: SaveAgentSkillInput,
): Promise<AgentSkill> => invoke("save_agent_skill", { input });

export const deleteAgentSkill = (
  scope: SkillScope,
  name: string,
  projectId?: string | null,
): Promise<void> =>
  invoke("delete_agent_skill", {
    scope,
    name,
    projectId: projectId ?? null,
  });

export const setAgentSkillEnabled = (
  skillKey: string,
  enabled: boolean,
  projectId?: string | null,
): Promise<void> =>
  invoke("set_agent_skill_enabled", {
    skillKey,
    enabled,
    projectId: projectId ?? null,
  });

export const getAgentSkillsCatalogInjectionEnabled = (): Promise<boolean> =>
  invoke("get_agent_skills_catalog_injection_enabled");

export const setAgentSkillsCatalogInjectionEnabled = (
  enabled: boolean,
): Promise<void> =>
  invoke("set_agent_skills_catalog_injection_enabled", { enabled });

// Sessions
export const createSession = (
  projectId: string | null,
  title: string,
  agentConnectionId?: string,
  workerOptions?: CreateSessionWorkerOptions,
  sessionKind?: SessionKind,
  parentSessionId?: string | null,
): Promise<Session> =>
  invoke("create_session", {
    projectId,
    title,
    agentConnectionId: agentConnectionId ?? null,
    ...(workerOptions?.workerNodeId !== undefined
      ? { workerNodeId: workerOptions.workerNodeId }
      : {}),
    ...(workerOptions?.remoteWorkingDir !== undefined
      ? { remoteWorkingDir: workerOptions.remoteWorkingDir }
      : {}),
    ...(workerOptions?.remoteSyncMode !== undefined
      ? { remoteSyncMode: workerOptions.remoteSyncMode }
      : {}),
    ...(workerOptions?.saveProjectMapping !== undefined
      ? { saveProjectMapping: workerOptions.saveProjectMapping }
      : {}),
    ...(sessionKind !== undefined ? { sessionKind } : {}),
    ...(parentSessionId !== undefined ? { parentSessionId } : {}),
  });

export const handoffSessionWorker = (
  input: HandoffSessionWorkerInput,
): Promise<Session> => invoke("handoff_session_worker", { input });

export const getSessionGitDiff = (
  sessionId: string,
): Promise<FileChangeEntry[]> => invoke("get_session_git_diff", { sessionId });

export const getSessionGitDiffView = (
  sessionId: string,
  scope?: SessionGitDiffScope,
  ignoreWhitespace?: boolean,
): Promise<SessionGitDiffView> =>
  invoke("get_session_git_diff_view", {
    sessionId,
    ...(scope ? { scope } : {}),
    ...(ignoreWhitespace !== undefined ? { ignoreWhitespace } : {}),
  });

export const getSessionGitFileDiff = (
  sessionId: string,
  filePath: string,
  scope?: SessionGitDiffScope,
  ignoreWhitespace?: boolean,
): Promise<FileChangeEntry | null> =>
  invoke("get_session_git_file_diff", {
    sessionId,
    filePath,
    ...(scope ? { scope } : {}),
    ...(ignoreWhitespace !== undefined ? { ignoreWhitespace } : {}),
  });

export const getSessionWorktreeGitDiffView = (
  sessionId: string,
  taskId: string,
  scope?: SessionGitDiffScope,
  ignoreWhitespace?: boolean,
): Promise<SessionGitDiffView> =>
  invoke("get_session_worktree_git_diff_view", {
    sessionId,
    taskId,
    ...(scope ? { scope } : {}),
    ...(ignoreWhitespace !== undefined ? { ignoreWhitespace } : {}),
  });

export const getSessionWorktreeGitFileDiff = (
  sessionId: string,
  taskId: string,
  filePath: string,
  scope?: SessionGitDiffScope,
  ignoreWhitespace?: boolean,
): Promise<FileChangeEntry | null> =>
  invoke("get_session_worktree_git_file_diff", {
    sessionId,
    taskId,
    filePath,
    ...(scope ? { scope } : {}),
    ...(ignoreWhitespace !== undefined ? { ignoreWhitespace } : {}),
  });

export const listSessionsForProject = (projectId: string): Promise<Session[]> =>
  invoke("list_sessions_for_project", { projectId });

export const listStandaloneSessions = (): Promise<Session[]> =>
  invoke("list_standalone_sessions");

export const getSession = (id: string): Promise<Session> =>
  invoke("get_session", { id });

export const updateSessionTitle = (
  id: string,
  title: string,
): Promise<Session> => invoke("update_session_title", { id, title });

export const updateSessionAgent = (
  id: string,
  agentConnectionId: string | null,
): Promise<Session> =>
  invoke("update_session_agent", {
    id,
    agentConnectionId,
  });

export const updateSessionProject = (
  id: string,
  projectId: string | null,
  applyProjectDefaultAgent = true,
): Promise<Session> =>
  invoke("update_session_project", {
    id,
    projectId,
    applyProjectDefaultAgent,
  });

export const deleteSession = (id: string): Promise<void> =>
  invoke("delete_session", { id });

// Messages
export const createMessage = (
  sessionId: string,
  role: string,
  content: string,
  attachments?: PromptAttachment[],
): Promise<Message> =>
  invoke(
    "create_message",
    attachments && attachments.length > 0
      ? { sessionId, role, content, attachments }
      : { sessionId, role, content },
  );

export const listMessagesForSession = (
  sessionId: string,
  includeInternal?: boolean,
): Promise<Message[]> =>
  invoke(
    "list_messages_for_session",
    includeInternal !== undefined
      ? { sessionId, includeInternal }
      : { sessionId },
  );

export const listCaptainInternalMessages = (
  sessionId: string,
  opts?: {
    limit?: number;
    beforeCreatedAt?: string | null;
    beforeId?: string | null;
    maxContentBytes?: number;
  },
): Promise<CaptainInternalMessagesPage> =>
  invoke("list_captain_internal_messages", {
    sessionId,
    ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts?.beforeCreatedAt !== undefined && opts.beforeCreatedAt !== null
      ? { beforeCreatedAt: opts.beforeCreatedAt }
      : {}),
    ...(opts?.beforeId !== undefined && opts.beforeId !== null
      ? { beforeId: opts.beforeId }
      : {}),
    ...(opts?.maxContentBytes !== undefined
      ? { maxContentBytes: opts.maxContentBytes }
      : {}),
  });

export const getCaptainInternalMessage = (
  sessionId: string,
  messageId: string,
): Promise<Message | null> =>
  invoke("get_captain_internal_message", { sessionId, messageId });

// Captain Mode
export type {
  CaptainInternalMessageItem,
  CaptainInternalMessagesPage,
  CaptainWorkstream,
  CaptainWorkstreamState,
  CaptainWorkstreamStatus,
  CaptainWorkstreamSummary,
  ProjectActivitySummary,
  ReadyWorkstreamBrief,
};

export const getCaptainLiveState = (
  sessionId: string,
): Promise<CaptainLiveState> =>
  invoke("get_captain_live_state", { sessionId });

export const resumeCaptainMonitoring = (
  sessionId: string,
): Promise<CaptainLiveState> =>
  invoke("resume_captain_monitoring", { sessionId });

export const listCaptainWorkstreams = (
  sessionId: string,
): Promise<CaptainWorkstreamSummary[]> =>
  invoke("list_captain_workstreams", { sessionId });

export const listCaptainPlans = (sessionId: string): Promise<Session[]> =>
  invoke("list_captain_plans", { sessionId });

export const listAllWorkstreams = (opts?: {
  projectId?: string | null;
  includeDismissed?: boolean;
}): Promise<CaptainWorkstreamSummary[]> =>
  invoke("list_all_workstreams", {
    projectId: opts?.projectId ?? null,
    includeDismissed: opts?.includeDismissed ?? true,
  });

export const dismissCaptainWorkstream = (
  sessionId: string,
): Promise<Session> =>
  invoke("dismiss_captain_workstream", { sessionId });

export const restoreCaptainWorkstream = (
  sessionId: string,
): Promise<Session> =>
  invoke("restore_captain_workstream", { sessionId });

export const clearCompletedCaptainWorkstreams = (
  sessionId: string,
): Promise<string[]> =>
  invoke("clear_completed_captain_workstreams", { sessionId });

export type { CaptainWakeup, CaptainWakeupWakeOn };

export const listCaptainWakeups = (
  sessionId: string,
): Promise<CaptainWakeup[]> =>
  invoke("list_captain_wakeups", { sessionId });

export const cancelCaptainWakeup = (
  sessionId: string,
  wakeupId: string,
): Promise<CaptainWakeup | null> =>
  invoke("cancel_captain_wakeup", { sessionId, wakeupId });

export const setCaptainWorkstreamStatus = (
  sessionId: string,
  status: CaptainWorkstreamStatus | null,
): Promise<Session> =>
  invoke("set_captain_workstream_status", { sessionId, status });

export const rolloverCaptainSession = (
  fromSessionId: string,
  newTitle: string,
): Promise<CaptainRolloverResult> =>
  invoke("rollover_captain_session", { fromSessionId, newTitle });

// Host Resource Telemetry & Local Workstream Queue
export const getHostResourceSnapshot = (): Promise<HostResourceSnapshot> =>
  invoke("get_host_resource_snapshot");

export const listQueuedWorkstreams = (): Promise<QueuedWorkstreamSummary[]> =>
  invoke("list_queued_workstreams");

export const forceStartQueuedWorkstream = (
  sessionId: string,
): Promise<QueuedWorkstreamActionResult> =>
  invoke("force_start_queued_workstream", { sessionId });

export const cancelQueuedWorkstream = (
  sessionId: string,
): Promise<QueuedWorkstreamActionResult> =>
  invoke("cancel_queued_workstream", { sessionId });

export type {
  InterruptedSessionInfo,
  InterruptedSessionsUpdatedEvent,
  ResumeInterruptedSessionItem,
  ResumeInterruptedSessionsResult,
};

export const listInterruptedSessions = (): Promise<InterruptedSessionInfo[]> =>
  invoke("list_interrupted_sessions");

export const resumeInterruptedSessions = (
  sessionIds?: string[],
): Promise<ResumeInterruptedSessionsResult> =>
  invoke(
    "resume_interrupted_sessions",
    sessionIds !== undefined ? { sessionIds } : { all: true },
  );

export const dismissInterruptedSessions = (
  sessionIds?: string[],
): Promise<number> =>
  invoke(
    "dismiss_interrupted_sessions",
    sessionIds !== undefined ? { sessionIds } : { all: true },
  );

export const onInterruptedSessionsUpdated = (
  cb: (event: InterruptedSessionsUpdatedEvent) => void,
): Promise<() => void> =>
  backendListen<InterruptedSessionsUpdatedEvent>(
    "interrupted-sessions-updated",
    (event) => cb(event.payload),
  );

export const onWorkstreamQueueUpdated = (
  cb: (event: WorkstreamQueueUpdatedEvent) => void,
): Promise<() => void> =>
  backendListen<WorkstreamQueueUpdatedEvent>(
    "workstream-queue-updated",
    (event) => cb(event.payload),
  );

// Attachments (content-addressed disk store + generated thumbnails)
export const uploadAttachmentFile = async (
  file: File,
  sessionId?: string,
): Promise<PromptAttachment> => {
  const isImg = file.type.startsWith("image/");
  const kind: "image" | "file" = isImg ? "image" : "file";
  const name = file.name || (isImg ? "pasted-image.png" : "attachment");
  const mimeType = file.type || "application/octet-stream";

  const remote = getActiveRemoteBackend();
  if (remote) {
    const validation = validateServerUrl(remote.url);
    if (!validation.ok) {
      throw new Error(
        `Invalid server URL: ${validation.error} Open Backends & Paired Devices to fix or remove it.`,
      );
    }
    const baseUrl = validation.normalizedUrl;
    const form = new FormData();
    form.append("file", file, name);
    form.append("kind", kind);
    form.append("name", name);
    form.append("mimeType", mimeType);
    if (sessionId) {
      form.append("sessionId", sessionId);
    }
    const resp = await fetch(`${baseUrl}/api/attachments`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${remote.token}`,
        "X-Helix-Device-Id": getDeviceId(),
      },
      body: form,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      throw new Error(errText || `Attachment upload failed (${resp.status})`);
    }
    return (await resp.json()) as PromptAttachment;
  }

  if (isLocalBackend() && typeof file.arrayBuffer === "function") {
    const buf = await file.arrayBuffer();
    return invoke<PromptAttachment>("upload_attachment_bytes", {
      sessionId: sessionId ?? null,
      bytes: Array.from(new Uint8Array(buf)),
      mimeType,
      name,
      kind,
    });
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
  const idx = dataUrl.indexOf(",");
  const b64 = idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
  return invoke<PromptAttachment>("upload_attachment", {
    sessionId: sessionId ?? null,
    data: b64,
    mimeType,
    name,
    kind,
  });
};

export const getAttachmentRemoteUrl = (
  attachmentId: string,
  variant: "thumb" | "full" = "thumb",
): string | null => {
  const remote = getActiveRemoteBackend();
  if (!remote) return null;
  const validation = validateServerUrl(remote.url);
  if (!validation.ok) return null;
  const baseUrl = validation.normalizedUrl;
  const params = new URLSearchParams({
    variant,
    token: remote.token,
    device_id: getDeviceId(),
  });
  return `${baseUrl}/api/attachments/${encodeURIComponent(attachmentId)}?${params.toString()}`;
};

export const fetchRemoteAttachmentBlob = async (
  attachmentId: string,
  variant: "thumb" | "full" = "full",
): Promise<Blob | null> => {
  const remote = getActiveRemoteBackend();
  if (!remote) return null;
  const validation = validateServerUrl(remote.url);
  if (!validation.ok) {
    throw new Error(
      `Invalid server URL: ${validation.error} Open Backends & Paired Devices to fix or remove it.`,
    );
  }
  const baseUrl = validation.normalizedUrl;
  const params = new URLSearchParams({ variant });
  const resp = await fetch(
    `${baseUrl}/api/attachments/${encodeURIComponent(attachmentId)}?${params.toString()}`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${remote.token}`,
        "X-Helix-Device-Id": getDeviceId(),
      },
    },
  );
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(errText || `Attachment download failed (${resp.status})`);
  }
  return resp.blob();
};

export const getAttachmentData = (
  attachmentId: string,
  variant: "thumb" | "full" = "full",
): Promise<AttachmentDataResponse> =>
  invoke("get_attachment_data", { attachmentId, variant });

export const getAttachmentStorageStats = (): Promise<AttachmentStorageStats> =>
  invoke("get_attachment_storage_stats");

export const cleanupAttachments = (
  maxAgeDays?: number,
): Promise<AttachmentCleanupStats> =>
  invoke("cleanup_attachments", { maxAgeDays: maxAgeDays ?? null });

export const connectAcpSession = (
  sessionId: string,
): Promise<SessionConfigOption[]> =>
  invoke("connect_acp_session", { sessionId });

export const probeAgentConfigOptions = (
  agentConnectionId: string,
  workingDir?: string,
): Promise<SessionConfigOption[]> =>
  invoke("probe_agent_config_options", {
    agentConnectionId,
    workingDir: workingDir ?? null,
  });

export const checkAgentSupportsMcpHttp = (
  agentConnectionId: string,
  workingDir?: string | null,
): Promise<boolean> =>
  invoke("check_agent_supports_mcp_http", {
    agentConnectionId,
    workingDir: workingDir ?? null,
  });

export const setSessionConfigOption = (
  sessionId: string,
  configId: string,
  value: string,
): Promise<SessionConfigOption[]> =>
  invoke("set_session_config_option", { sessionId, configId, value });

export const updateSessionFallbackConfig = (params: {
  sessionId: string;
  fallbackDisabled: boolean;
  /** Canonical fallback targets and/or legacy model-id strings (normalized backend-side). */
  fallbackModelsOverride?: Array<FallbackTarget | string> | null;
}): Promise<Session> =>
  invoke("update_session_fallback_config", {
    sessionId: params.sessionId,
    fallbackDisabled: params.fallbackDisabled,
    fallbackModelsOverride: params.fallbackModelsOverride ?? null,
  });

export const generateSessionHandoffSummary = (
  sessionId: string,
): Promise<string> =>
  invoke("generate_session_handoff_summary", { sessionId });

export const switchSessionContext = (params: {
  sessionId: string;
  targetAgentConnectionId?: string | null;
  targetModelConfigId?: string | null;
  targetModelValue?: string | null;
  mode: ContextTransferMode;
  summaryOverride?: string | null;
  replayPendingRequest?: boolean | null;
}): Promise<SwitchSessionContextResult> =>
  invoke("switch_session_context", {
    sessionId: params.sessionId,
    targetAgentConnectionId: params.targetAgentConnectionId ?? null,
    targetModelConfigId: params.targetModelConfigId ?? null,
    targetModelValue: params.targetModelValue ?? null,
    mode: params.mode,
    summaryOverride: params.summaryOverride ?? null,
    replayPendingRequest: params.replayPendingRequest ?? null,
  });

export const respondPermission = (
  requestId: string,
  optionId: string | null,
  scope?: PermissionScope,
): Promise<void> =>
  invoke("respond_permission", {
    requestId,
    optionId,
    scope: scope ?? null,
  });

export const listPermissionRules = (
  projectId?: string,
): Promise<PermissionRule[]> =>
  invoke("list_permission_rules", { projectId: projectId ?? null });

export const deletePermissionRule = (id: string): Promise<void> =>
  invoke("delete_permission_rule", { id });

export const openFileLink = (path: string): Promise<void> =>
  invoke("open_file_link", { path });

export interface PromptExecutionPreference {
  requestTeamwork: boolean;
  teamPresetId?: string | null;
  teamPresetName?: string | null;
  delegationPreference?: "auto" | "standard" | "teamwork" | null;
  dispatchTargetOverride?: CaptainDispatchTargetOverride | null;
}

export const sendPrompt = (
  sessionId: string,
  content: string,
  attachments?: PromptAttachment[],
  executionPreference?: PromptExecutionPreference,
): Promise<void> => {
  const payload: Record<string, unknown> = { sessionId, content };
  if (attachments && attachments.length > 0) {
    payload.attachments = attachments;
  }
  if (
    executionPreference?.requestTeamwork ||
    (executionPreference?.delegationPreference &&
      executionPreference.delegationPreference !== "auto") ||
    Boolean(executionPreference?.dispatchTargetOverride)
  ) {
    payload.executionPreference = executionPreference;
  }
  return invoke("send_prompt", payload);
};

export const cancelPrompt = (sessionId: string): Promise<void> =>
  invoke("cancel_prompt", { sessionId });

export const getSessionLiveState = (
  sessionId: string,
): Promise<SessionLiveState | null> =>
  invoke("get_session_live_state", { sessionId });

export const clearSessionLogs = (
  sessionId: string,
  scope?: "console" | "acp" | "all",
): Promise<void> =>
  invoke("clear_session_logs", { sessionId, scope: scope ?? null });

export const getPendingMessages = (
  sessionId: string,
): Promise<PendingQueueState> =>
  invoke("get_pending_messages", { sessionId });

export const enqueuePendingMessage = (
  sessionId: string,
  input: PendingMessageInput,
): Promise<PendingQueueState> =>
  invoke("enqueue_pending_message", { sessionId, input });

export const removePendingMessage = (
  sessionId: string,
  messageId: string,
): Promise<PendingQueueState> =>
  invoke("remove_pending_message", { sessionId, messageId });

export const sendPendingMessageNow = (
  sessionId: string,
  messageId: string,
): Promise<PendingQueueState> =>
  invoke("send_pending_message_now", { sessionId, messageId });

export const setPendingQueuePaused = (
  sessionId: string,
  paused: boolean,
): Promise<PendingQueueState> =>
  invoke("set_pending_queue_paused", { sessionId, paused });

export const listActiveSessions = (): Promise<ActiveSessionsSummary> =>
  invoke("list_active_sessions");

export const listSessionWorkspaceFiles = (
  sessionId: string,
  query?: string,
): Promise<string[]> =>
  invoke("list_session_workspace_files", {
    sessionId,
    query: query ?? null,
  });

export const listProjectWorkspaceFiles = (
  projectId: string,
  query?: string,
): Promise<string[]> =>
  invoke("list_project_workspace_files", {
    projectId,
    query: query ?? null,
  });

export const listSessionWorkspaceDirectory = (
  sessionId: string,
  path?: string | null,
): Promise<import("./types").WorkspaceDirectoryEntry[]> =>
  invoke("list_session_workspace_directory", {
    sessionId,
    path: path ?? null,
  });

export const listSessionRemoteDirectory = (
  sessionId: string,
  path?: string,
): Promise<import("./types").SessionRemoteDirectoryListing> =>
  invoke("list_session_remote_directory", {
    sessionId,
    path: path ?? null,
  });

export const readSessionWorkspaceFile = (
  sessionId: string,
  path: string,
): Promise<WorkspaceFileContent> =>
  invoke("read_session_workspace_file", {
    sessionId,
    path,
  });

export const revealSessionWorkspaceFile = (
  sessionId: string,
  path: string,
): Promise<void> =>
  invoke("reveal_session_workspace_file", {
    sessionId,
    path,
  });

export const readSessionWorkspaceFileForDownload = (
  sessionId: string,
  path: string,
): Promise<import("./types").WorkspaceFileDownload> =>
  invoke("read_session_workspace_file_for_download", {
    sessionId,
    path,
  });

export const openFileInDefaultApp = (path: string): Promise<void> =>
  invoke("open_file_in_default_app", { path });

export const downloadSessionWorkspaceFile = (
  sessionId: string,
  path: string,
): Promise<import("./types").SavedDownloadResult> =>
  invoke("download_session_workspace_file", {
    sessionId,
    path,
  });

export const deleteMessage = (id: string): Promise<void> =>
  invoke("delete_message", { id });
export const createAgentConnection = (
  name: string,
  transport: Transport,
  config: string,
  defaultConfigOptions?: string,
  agentKind?: string | null,
): Promise<AgentConnection> => {
  const args: Record<string, unknown> = { name, transport, config };
  if (defaultConfigOptions !== undefined) {
    args.defaultConfigOptions = defaultConfigOptions;
  }
  if (agentKind !== undefined) {
    args.agentKind = agentKind;
  }
  return invoke("create_agent_connection", args);
};

export const listAgentConnections = (): Promise<AgentConnection[]> =>
  invoke("list_agent_connections");

export const getAgentConnection = (id: string): Promise<AgentConnection> =>
  invoke("get_agent_connection", { id });

export const updateAgentConnection = (
  id: string,
  name: string,
  transport: Transport,
  config: string,
  defaultConfigOptions?: string,
  agentKind?: string | null,
): Promise<AgentConnection> => {
  const args: Record<string, unknown> = { id, name, transport, config };
  if (defaultConfigOptions !== undefined) {
    args.defaultConfigOptions = defaultConfigOptions;
  }
  if (agentKind !== undefined) {
    args.agentKind = agentKind;
  }
  return invoke("update_agent_connection", args);
};

export const deleteAgentConnection = (id: string): Promise<void> =>
  invoke("delete_agent_connection", { id });

export const setDefaultAgentConnection = (
  id: string,
): Promise<AgentConnection> => invoke("set_default_agent_connection", { id });

export const detectAgentExecutable = (
  presetId: string,
): Promise<string | null> =>
  invoke("detect_agent_executable", { presetId });

export const detectInstalledAgents = (): Promise<DetectedAcpAgent[]> =>
  invoke("detect_installed_agents");

export const checkAgentRuntimePrereqs = (): Promise<AgentRuntimePrereqs> =>
  invoke("check_agent_runtime_prereqs");

export const installNodejsRuntime = (): Promise<InstallNodejsResult> =>
  invoke("install_nodejs_runtime");

export const checkAcpProviderUpdates = (
  presetIds?: string[] | null,
): Promise<AcpProviderUpdateCheck[]> =>
  invoke("check_acp_provider_updates", { presetIds: presetIds ?? null });

export const updateAcpProvider = (
  presetId: string,
): Promise<AcpProviderUpdateResult> =>
  invoke("update_acp_provider", { presetId });

export const updateAllAcpProviders = (
  presetIds?: string[] | null,
): Promise<AcpProviderUpdateResult[]> =>
  invoke("update_all_acp_providers", { presetIds: presetIds ?? null });

export const bulkCreateAgentConnections = (
  agents: BulkAgentSpec[],
): Promise<AgentConnection[]> =>
  invoke("bulk_create_agent_connections", { agents });

export const listAgentAuthMethods = (
  agentConnectionId: string,
): Promise<AgentAuthMethodInfo[]> =>
  invoke("list_agent_auth_methods", { agentConnectionId });

export const startAgentAuth = (
  agentConnectionId: string,
  methodId: string,
  clientMode: "local" | "remote",
): Promise<AgentAuthStateEvent> =>
  invoke("start_agent_auth", { agentConnectionId, methodId, clientMode });

export type AuthSubmitPayload =
  | { type: "code"; code: string }
  | { type: "callback_url"; url: string }
  | { type: "terminal_input"; data: string }
  | { type: "terminal_resize"; cols: number; rows: number }
  | { type: "credentials"; values: Record<string, string> };

export const submitAgentAuthResponse = (
  flowId: string,
  payload: AuthSubmitPayload,
): Promise<void> => invoke("submit_agent_auth_response", { flowId, payload });

export const cancelAgentAuth = (flowId: string): Promise<void> =>
  invoke("cancel_agent_auth", { flowId });

export const testAgentConnection = (
  agentConnectionId: string,
): Promise<AgentTestResult> =>
  invoke("test_agent_connection", { agentConnectionId });

export const checkSessionAgentAuth = (sessionId: string): Promise<boolean> =>
  invoke("check_session_agent_auth", { sessionId });

export const sessionSupportsImages = (sessionId: string): Promise<boolean> =>
  invoke("session_supports_images", { sessionId });

export const listSessionAvailableCommands = (
  sessionId: string,
): Promise<AvailableCommand[]> =>
  invoke("list_session_available_commands", { sessionId });

export const listAgentAcpSessions = (
  sessionId: string,
): Promise<AcpListedSession[]> =>
  invoke("list_agent_acp_sessions", { sessionId });

export const importAcpSession = (params: {
  projectId?: string | null;
  agentConnectionId: string;
  acpSessionId: string;
  title?: string | null;
  cwd?: string | null;
}): Promise<Session> =>
  invoke("import_acp_session", {
    projectId: params.projectId ?? null,
    agentConnectionId: params.agentConnectionId,
    acpSessionId: params.acpSessionId,
    title: params.title ?? null,
    cwd: params.cwd ?? null,
  });

export const readSubagentActivity = (
  conversationId: string,
  sessionId?: string,
): Promise<SubagentActivitySnapshot> =>
  invoke("read_subagent_activity", {
    conversationId,
    ...(sessionId ? { sessionId } : {}),
  });

export const readSwarmMembers = (
  rootSessionId: string,
): Promise<SwarmMemberSnapshot[]> =>
  invoke("read_swarm_members", { rootSessionId });

export const createSessionWorktree = (
  sessionId: string,
  branchName?: string,
): Promise<Session> =>
  invoke("create_session_worktree", {
    sessionId,
    branchName: branchName?.trim() || null,
  });

export const removeSessionWorktree = (
  sessionId: string,
  force?: boolean,
): Promise<Session> =>
  invoke("remove_session_worktree", {
    sessionId,
    force: force ?? null,
  });

export const getWorktreeConfig = (params: {
  sessionId?: string | null;
  repoDir?: string | null;
}): Promise<WorktreeConfigStatus> =>
  invoke("get_worktree_config", {
    sessionId: params.sessionId ?? null,
    repoDir: params.repoDir ?? null,
  });

export const setWorktreeRepoTrust = (params: {
  repoRoot?: string | null;
  sessionId?: string | null;
  trusted: boolean;
  configHash?: string | null;
}): Promise<WorktreeRepoTrustRecord> =>
  invoke("set_worktree_repo_trust", {
    repoRoot: params.repoRoot ?? null,
    sessionId: params.sessionId ?? null,
    trusted: params.trusted,
    configHash: params.configHash ?? null,
  });

export const runWorktreeSetupHooks = (
  sessionId: string,
): Promise<WorktreeHookRunResult> =>
  invoke("run_worktree_setup_hooks", { sessionId });

export const listWorktreeCheckpoints = (
  sessionId: string,
): Promise<WorktreeCheckpoint[]> =>
  invoke("list_worktree_checkpoints", { sessionId });

export const createWorktreeCheckpoint = (params: {
  sessionId: string;
  messageId?: string | null;
  promptPreview?: string | null;
}): Promise<WorktreeCheckpoint> =>
  invoke("create_worktree_checkpoint", {
    sessionId: params.sessionId,
    messageId: params.messageId ?? null,
    promptPreview: params.promptPreview ?? null,
  });

export const previewWorktreeCheckpointRestore = (
  checkpointId: string,
): Promise<CheckpointRestorePreview> =>
  invoke("preview_worktree_checkpoint_restore", { checkpointId });

export const restoreWorktreeCheckpoint = (
  checkpointId: string,
): Promise<CheckpointRestoreResult> =>
  invoke("restore_worktree_checkpoint", { checkpointId });

export const pruneWorktreeCheckpoints = (
  sessionId: string,
): Promise<number> =>
  invoke("prune_worktree_checkpoints", { sessionId });

export const commitSessionChanges = (
  sessionId: string,
  message: string,
): Promise<string> => invoke("commit_session_changes", { sessionId, message });

// Memory
export const getMemoryConfig = (): Promise<MemoryConfig> =>
  invoke("get_memory_config");

export const updateMemoryConfig = (
  config: MemoryConfig,
): Promise<MemoryConfig> => invoke("update_memory_config", { config });

export const getMemoryContext = (scope: MemoryScope): Promise<MemoryContext> =>
  invoke("get_memory_context", { scope });

export const getAgentMemoryStatus = (
  agentId: string,
): Promise<AgentMemoryStatus> => invoke("get_agent_memory_status", { agentId });

export const testMemoryConnection = (): Promise<MemoryHealth> =>
  invoke("test_memory_connection");

export const listHindsightBanks = (
  baseUrl?: string,
  apiKey?: string,
): Promise<HindsightBank[]> =>
  invoke("list_hindsight_banks", {
    baseUrl: baseUrl ?? null,
    apiKey: apiKey ?? null,
  });

export const ensureHindsightBank = (
  bankId: string,
  baseUrl?: string,
  apiKey?: string,
): Promise<HindsightBank> =>
  invoke("ensure_hindsight_bank", {
    bankId,
    baseUrl: baseUrl ?? null,
    apiKey: apiKey ?? null,
  });

export const getUsageReport = (
  timeframe: UsageTimeframe = "7d",
): Promise<UsageReport> => invoke("get_usage_report", { timeframe });

export const getSessionStats = (sessionId: string): Promise<SessionStats> =>
  invoke("get_session_stats", { sessionId });

export const listMemories = (
  scope: MemoryScope,
  query?: string,
  limit?: number,
): Promise<MemoryItem[]> =>
  invoke("list_memories", {
    scope,
    query: query ?? null,
    limit: limit ?? null,
  });

export const retainMemory = (
  scope: MemoryScope,
  content: string,
  tags: string[] = [],
  source = "manual",
  pinned = false,
): Promise<MemoryItem> =>
  invoke("retain_memory", { scope, content, tags, source, pinned });

export const recallMemories = (
  scope: MemoryScope,
  query: string,
  limit?: number,
): Promise<MemoryItem[]> =>
  invoke("recall_memories", { scope, query, limit: limit ?? null });

export const reflectMemories = (
  scope: MemoryScope,
  query: string,
): Promise<MemoryReflectResult> =>
  invoke("reflect_memories", { scope, query });

export const setMemoryPinned = (
  id: string,
  pinned: boolean,
  scope?: MemoryScope | null,
): Promise<MemoryItem> =>
  invoke("set_memory_pinned", { scope: scope ?? null, id, pinned });

export const forgetMemory = (scope: MemoryScope, id: string): Promise<void> =>
  invoke("forget_memory", { scope, id });

export const clearMemories = (scope: MemoryScope): Promise<number> =>
  invoke("clear_memories", { scope });

// MCP Servers
export const createMcpServer = (
  name: string,
  transport: string,
  config: string,
  enabledByDefault = false,
): Promise<McpServer> =>
  invoke("create_mcp_server", { name, transport, config, enabledByDefault });

export const listMcpServers = (): Promise<McpServer[]> =>
  invoke("list_mcp_servers");

export const updateMcpServer = (
  id: string,
  name: string,
  transport: string,
  config: string,
  enabledByDefault = false,
): Promise<McpServer> =>
  invoke("update_mcp_server", {
    id,
    name,
    transport,
    config,
    enabledByDefault,
  });

export const deleteMcpServer = (id: string): Promise<void> =>
  invoke("delete_mcp_server", { id });

export const listMcpOAuthStatuses = (): Promise<McpOAuthStatus[]> =>
  invoke("list_mcp_oauth_statuses");

export const getMcpOAuthStatus = (
  mcpServerId: string,
): Promise<McpOAuthStatus> =>
  invoke("get_mcp_oauth_status", { mcpServerId });

export const startMcpOAuth = (
  mcpServerId: string,
  redirectUri?: string | null,
): Promise<McpOAuthStartResult> =>
  invoke("start_mcp_oauth", {
    mcpServerId,
    redirectUri: redirectUri?.trim() || null,
  });

export const completeMcpOAuth = (
  flowId: string,
  callbackUrlOrCode: string,
): Promise<McpOAuthStatus> =>
  invoke("complete_mcp_oauth", { flowId, callbackUrlOrCode });

export const cancelMcpOAuth = (flowId: string): Promise<void> =>
  invoke("cancel_mcp_oauth", { flowId });

export const disconnectMcpOAuth = (mcpServerId: string): Promise<void> =>
  invoke("disconnect_mcp_oauth", { mcpServerId });

export const startLocalOAuthLoopback = (): Promise<LocalOAuthLoopbackResult> =>
  tauriInvoke("start_local_oauth_loopback");

export const cancelLocalOAuthLoopback = (listenerId: string): Promise<void> =>
  tauriInvoke("cancel_local_oauth_loopback", { listenerId });

// Secrets Vault
export const listSecrets = (): Promise<SecretSummary[]> =>
  invoke("list_secrets");

export const createSecret = (
  name: string,
  value: string,
  description?: string,
): Promise<SecretMetadata> =>
  invoke("create_secret", {
    name,
    value,
    description: description ?? null,
  });

export const upsertSecret = (
  name: string,
  value: string,
  description?: string,
): Promise<SecretMetadata> =>
  invoke("upsert_secret", {
    name,
    value,
    description: description ?? null,
  });

export const updateSecret = (
  id: string,
  patch: { name?: string; value?: string; description?: string },
): Promise<SecretMetadata> =>
  invoke("update_secret", {
    id,
    name: patch.name ?? null,
    value: patch.value ?? null,
    description: patch.description ?? null,
  });

export const deleteSecret = (id: string): Promise<void> =>
  invoke("delete_secret", { id });

export const getSecretStoreInfo = (): Promise<SecretStoreInfo> =>
  invoke("get_secret_store_info");

export const getSecretsAccessConfig = (): Promise<SecretsAccessConfig> =>
  invoke("get_secrets_access_config");

export const saveSecretsAccessConfig = (
  config: SecretsAccessConfig,
): Promise<SecretsAccessConfig> =>
  invoke("save_secrets_access_config", { config });

export const updateProjectSecretsAccess = (
  projectId: string,
  secretsAccessMode: SecretsAccessMode | null,
): Promise<Project> =>
  invoke("update_project_secrets_access", { projectId, secretsAccessMode });

export const updateProjectDefaultWorktree = (
  projectId: string,
  defaultUseWorktree: boolean | null,
): Promise<Project> =>
  invoke("update_project_default_worktree", { projectId, defaultUseWorktree });

export const updateProjectWorktreeBaseBranch = (
  projectId: string,
  worktreeBaseBranch: string | null,
): Promise<Project> =>
  invoke("update_project_worktree_base_branch", {
    projectId,
    worktreeBaseBranch,
  });

export const listSecretPermissionRules = (): Promise<PermissionRule[]> =>
  invoke("list_secret_permission_rules");

export const updateProjectMcpServers = (
  projectId: string,
  serverIds: string[],
): Promise<Project> =>
  invoke("update_project_mcp_servers", { projectId, serverIds });

export const updateProjectMemory = (
  projectId: string,
  memoryProvider: string | null,
  memoryBankId: string | null,
): Promise<Project> =>
  invoke("update_project_memory", { projectId, memoryProvider, memoryBankId });

export const updateSessionMcpServers = (
  sessionId: string,
  serverIds: string[] | null,
): Promise<Session> =>
  invoke("update_session_mcp_servers", { sessionId, serverIds });

// Quick Chat Tool Permissions
export const getQuickChatPermissionPolicy = (): Promise<PermissionPolicy> =>
  invoke("get_quick_chat_permission_policy");

export const updateQuickChatPermissionPolicy = (
  policy: PermissionPolicy,
): Promise<PermissionPolicy> =>
  invoke("update_quick_chat_permission_policy", { policy });

// Terminal / Shell
export const getTerminalConfig = (): Promise<TerminalConfig> =>
  invoke("get_terminal_config");

export const updateTerminalConfig = (
  config: TerminalConfig,
): Promise<TerminalConfig> => invoke("update_terminal_config", { config });

export const listAvailableShells = (): Promise<DetectedShell[]> =>
  invoke("list_available_shells");

export const ptyCreate = (options?: {
  sessionId?: string | null;
  cwd?: string | null;
  shell?: string | null;
  cols?: number;
  rows?: number;
  title?: string | null;
}): Promise<PtySessionInfo> =>
  invoke("pty_create", {
    sessionId: options?.sessionId ?? null,
    cwd: options?.cwd ?? null,
    shell: options?.shell ?? null,
    cols: options?.cols ?? null,
    rows: options?.rows ?? null,
    title: options?.title ?? null,
  });

export const ptyList = (
  sessionId?: string | null,
): Promise<PtySessionInfo[]> =>
  invoke("pty_list", { sessionId: sessionId ?? null });

export const ptyWrite = (ptyId: string, data: string): Promise<void> =>
  invoke("pty_write", { ptyId, data });

export const ptyResize = (
  ptyId: string,
  cols: number,
  rows: number,
): Promise<void> => invoke("pty_resize", { ptyId, cols, rows });

export const ptyGetScrollback = (ptyId: string): Promise<PtyScrollback> =>
  invoke("pty_get_scrollback", { ptyId });

export const ptyClose = (ptyId: string): Promise<void> =>
  invoke("pty_close", { ptyId });

// Session fork, FTS5 search & conversation tags
export const forkSession = (
  sessionId: string,
  upToMessageId?: string | null,
  title?: string | null,
): Promise<ForkSessionResult> =>
  invoke("fork_session", {
    sessionId,
    upToMessageId: upToMessageId ?? null,
    title: title ?? null,
  });

export const searchSessions = (
  query: string,
  limit?: number,
): Promise<SessionSearchHit[]> =>
  invoke("search_sessions", {
    query,
    limit: limit ?? null,
  });

export const listTags = (): Promise<Tag[]> => invoke("list_tags");

export const createTag = (name: string, color: string): Promise<Tag> =>
  invoke("create_tag", { name, color });

export const updateTag = (
  id: string,
  name: string,
  color: string,
): Promise<Tag> => invoke("update_tag", { id, name, color });

export const deleteTag = (id: string): Promise<void> =>
  invoke("delete_tag", { id });

export const listAllSessionTags = (): Promise<SessionTagAssignment[]> =>
  invoke("list_all_session_tags");

export const listTagsForSession = (sessionId: string): Promise<Tag[]> =>
  invoke("list_tags_for_session", { sessionId });

export const addTagToSession = (
  sessionId: string,
  tagId: string,
): Promise<Tag[]> => invoke("add_tag_to_session", { sessionId, tagId });

export const removeTagFromSession = (
  sessionId: string,
  tagId: string,
): Promise<Tag[]> => invoke("remove_tag_from_session", { sessionId, tagId });

export const setSessionTags = (
  sessionId: string,
  tagIds: string[],
): Promise<Tag[]> => invoke("set_session_tags", { sessionId, tagIds });

// App Shell Control (helix-app MCP)
export const getAppControlConfig = (): Promise<AppControlConfig> =>
  invoke("get_app_control_config");

export const updateAppControlConfig = (
  config: AppControlConfig,
): Promise<AppControlConfig> => invoke("update_app_control_config", { config });

export const respondAppControl = (
  requestId: string,
  ok: boolean,
  result?: unknown,
  errorCode?: string | null,
  errorMessage?: string | null,
): Promise<void> =>
  invoke("respond_app_control", {
    requestId,
    ok,
    result: result ?? null,
    errorCode: errorCode ?? null,
    errorMessage: errorMessage ?? null,
  });

// Browser
export const getBrowserConfig = (): Promise<BrowserConfig> =>
  invoke("get_browser_config");

export const updateBrowserConfig = (
  config: BrowserConfig,
): Promise<BrowserConfig> => invoke("update_browser_config", { config });

export const detectBrowserExecutable = (): Promise<string | null> =>
  invoke("detect_browser_executable");

export const browserGetState = (sessionId?: string): Promise<BrowserState> =>
  invoke("browser_get_state", { sessionId: sessionId ?? null });

export const browserOpen = (
  url: string,
  sessionId?: string,
): Promise<BrowserState> =>
  invoke("browser_open", { url, sessionId: sessionId ?? null });

export const browserBack = (sessionId?: string): Promise<BrowserState> =>
  invoke("browser_back", { sessionId: sessionId ?? null });

export const browserForward = (sessionId?: string): Promise<BrowserState> =>
  invoke("browser_forward", { sessionId: sessionId ?? null });

export const browserReload = (sessionId?: string): Promise<BrowserState> =>
  invoke("browser_reload", { sessionId: sessionId ?? null });

export const browserScreenshot = (sessionId?: string): Promise<BrowserState> =>
  invoke("browser_screenshot", { sessionId: sessionId ?? null });

export const browserScroll = (
  direction: "up" | "down" | "left" | "right",
  amount = 300,
  sessionId?: string,
): Promise<BrowserState> =>
  invoke("browser_scroll", { direction, amount, sessionId: sessionId ?? null });

export const browserClickAt = (
  xRatio: number,
  yRatio: number,
  sessionId?: string,
): Promise<BrowserState> =>
  invoke("browser_click_at", { xRatio, yRatio, sessionId: sessionId ?? null });

export const browserSendKey = (
  key: string,
  text?: string,
  sessionId?: string,
): Promise<BrowserState> =>
  invoke("browser_send_key", {
    key,
    text: text ?? null,
    sessionId: sessionId ?? null,
  });

export const browserManualLogin = (
  url?: string,
  sessionId?: string,
): Promise<string> =>
  invoke("browser_manual_login", {
    url: url ?? null,
    sessionId: sessionId ?? null,
  });

export const browserClose = (sessionId?: string): Promise<void> =>
  invoke("browser_close", { sessionId: sessionId ?? null });

export interface BrowserPickedElement {
  picked?: boolean;
  tag?: string;
  selector?: string;
  text?: string;
  url?: string;
  title?: string;
  comment?: string;
  screenshotBase64?: string;
}

export const browserPickElement = (
  sessionId?: string,
): Promise<BrowserPickedElement> =>
  invoke("browser_pick_element", { sessionId: sessionId ?? null });

export const browserPopoutWindow = (url: string): Promise<void> =>
  invoke("browser_popout_window", { url });

export interface NativeBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const nativeBrowserOpen = (
  sessionId: string,
  url: string,
  bounds: NativeBrowserBounds,
): Promise<void> =>
  isTauriEnv()
    ? invoke("native_browser_open", {
        sessionId,
        url,
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      })
    : Promise.resolve();

export const nativeBrowserSetBounds = (
  sessionId: string,
  bounds: NativeBrowserBounds,
  visible: boolean,
): Promise<void> =>
  isTauriEnv()
    ? invoke("native_browser_set_bounds", {
        sessionId,
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        visible,
      })
    : Promise.resolve();

export const nativeBrowserHide = (sessionId: string): Promise<void> =>
  isTauriEnv()
    ? invoke("native_browser_hide", { sessionId })
    : Promise.resolve();

export const nativeBrowserGetUrl = (sessionId: string): Promise<string | null> =>
  isTauriEnv()
    ? invoke("native_browser_get_url", { sessionId })
    : Promise.resolve(null);

export const nativeBrowserNav = (
  sessionId: string,
  action: "back" | "forward" | "reload",
): Promise<void> =>
  isTauriEnv()
    ? invoke("native_browser_nav", { sessionId, action })
    : Promise.resolve();

export const nativeBrowserClose = (sessionId: string): Promise<void> =>
  isTauriEnv()
    ? invoke("native_browser_close", { sessionId })
    : Promise.resolve();

export const openExternalBrowserUrl = (url: string): Promise<void> =>
  isTauriEnv()
    ? tauriInvoke("open_external_browser_url", { url })
    : Promise.resolve();

export const pickExecutableFile = (): Promise<string | null> =>
  invoke("pick_executable_file");

export const pickDirectory = (initialDir?: string): Promise<string | null> =>
  invoke("pick_directory", { initialDir: initialDir?.trim() || null });

export const listFilesystemEntries = (
  path?: string,
  options?: { includeFiles?: boolean; showHidden?: boolean },
): Promise<FilesystemListResponse> =>
  invoke("list_filesystem_entries", {
    path: path?.trim() || null,
    includeFiles: options?.includeFiles ?? false,
    showHidden: options?.showHidden ?? false,
  });

export const createDirectory = (
  parentPath: string,
  name: string,
): Promise<FilesystemEntry> =>
  invoke("create_directory", {
    parentPath: parentPath.trim(),
    name: name.trim(),
  });

export const getAutostartEnabled = (): Promise<boolean> =>
  invoke("get_autostart_enabled");

export const setAutostartEnabled = (enabled: boolean): Promise<boolean> =>
  invoke("set_autostart_enabled", { enabled });

export const getEmbeddedServerStatus = (): Promise<EmbeddedServerStatus> =>
  invoke("get_embedded_server_status");

export const setEmbeddedServerConfig = (
  enabled: boolean,
  host?: string,
  port?: number,
): Promise<EmbeddedServerStatus> =>
  invoke("set_embedded_server_config", {
    enabled,
    host: host ?? null,
    port: port ?? null,
  });

export const generateEmbeddedPairingCode =
  (): Promise<EmbeddedPairingCodeInfo> =>
    invoke("generate_embedded_pairing_code");

export const listEmbeddedPairedDevices = (): Promise<
  Array<{
    id: string;
    device_id: string;
    device_name: string;
    created_at: string;
    last_seen_at: string;
  }>
> => invoke("list_embedded_paired_devices");

export const revokeEmbeddedPairedDevice = (id: string): Promise<void> =>
  invoke("revoke_embedded_paired_device", { id });

export const renameEmbeddedPairedDevice = (
  id: string,
  deviceName: string,
): Promise<{
  id: string;
  device_id: string;
  device_name: string;
  created_at: string;
  last_seen_at: string;
}> => invoke("rename_embedded_paired_device", { id, deviceName });

// Orchestrator / Agent Teamwork
export const listTeamPresets = (
  projectId?: string | null,
): Promise<TeamPreset[]> =>
  invoke("list_team_presets", { projectId: projectId ?? null });

export const createTeamPreset = (
  input: TeamPresetInput,
): Promise<TeamPreset> => invoke("create_team_preset", { input });

export const updateTeamPreset = (
  id: string,
  input: TeamPresetInput,
): Promise<TeamPreset> => invoke("update_team_preset", { id, input });

export const deleteTeamPreset = (id: string): Promise<void> =>
  invoke("delete_team_preset", { id });

// Helix Workflows
export const listWorkflows = (
  projectId?: string | null,
  options?: { allProjects?: boolean },
): Promise<WorkflowSummary[]> => {
  if (options?.allProjects) {
    return invoke("list_workflows", {
      projectId: projectId ?? null,
      allProjects: true,
    });
  }
  return invoke("list_workflows", { projectId: projectId ?? null });
};

export const getWorkflow = (
  workflowId: string,
  projectId?: string | null,
): Promise<WorkflowRecord> =>
  invoke("get_workflow", { workflowId, projectId: projectId ?? null });

export const validateWorkflow = (
  rawContent: string,
  format?: WorkflowFormat | null,
  projectId?: string | null,
  targetScope?: WorkflowTargetScope | null,
): Promise<WorkflowValidationResult> => {
  const args: Record<string, unknown> = {
    rawContent,
    format: format ?? null,
    projectId: projectId ?? null,
  };
  if (targetScope !== undefined) {
    args.targetScope = targetScope;
  }
  return invoke("validate_workflow", args);
};

export const saveWorkflow = (
  input: SaveWorkflowInput,
): Promise<WorkflowRecord> => invoke("save_workflow", { input });

export const deleteWorkflow = (
  workflowId: string,
  projectId?: string | null,
): Promise<void> =>
  invoke("delete_workflow", { workflowId, projectId: projectId ?? null });

export const forkWorkflow = (
  input: ForkWorkflowInput,
): Promise<WorkflowRecord> => invoke("fork_workflow", { input });

export const generateWorkflowWithAi = (
  input: GenerateWorkflowWithAiInput,
): Promise<GeneratedWorkflowResult> =>
  invoke("generate_workflow_with_ai", { input });

export const WORKFLOW_AI_PROGRESS_EVENT = "workflow-ai-progress";

export const onWorkflowAiProgress = (
  handler: (event: WorkflowAiProgressEvent) => void,
): Promise<() => void> =>
  backendListen<WorkflowAiProgressEvent>(
    WORKFLOW_AI_PROGRESS_EVENT,
    (event) => {
      if (event.payload) {
        handler(event.payload);
      }
    },
  );

export const startWorkflowRun = (
  input: StartWorkflowRunInput,
): Promise<StartWorkflowRunResponse> =>
  invoke("start_workflow_run", { input });

export const previewWorkflowRun = (
  input: StartWorkflowRunInput,
): Promise<WorkflowBindingPreview> =>
  invoke("preview_workflow_run", { input });

export const listWorkerAgentConnections = (
  nodeId: string,
): Promise<WorkerAgentConnection[]> =>
  invoke("list_worker_agent_connections", { nodeId });

export const WORKFLOW_GATE_AWAITING_EVENT = "workflow-gate-awaiting";
export const WORKFLOW_GATE_RESOLVED_EVENT = "workflow-gate-resolved";

export const resolveWorkflowGate = (
  input: ResolveWorkflowGateInput,
): Promise<ResolveWorkflowGateResult> =>
  invoke("resolve_workflow_gate", {
    runId: input.runId,
    taskId: input.taskId,
    decision: input.decision,
    ...(input.note !== undefined ? { note: input.note } : {}),
    ...(input.routeTo !== undefined ? { routeTo: input.routeTo } : {}),
  });

export const onWorkflowGateAwaiting = (
  handler: (event: WorkflowGateAwaitingEvent) => void,
): Promise<() => void> =>
  backendListen<WorkflowGateAwaitingEvent>(
    WORKFLOW_GATE_AWAITING_EVENT,
    (event) => {
      if (event.payload) {
        handler(event.payload);
      }
    },
  );

export const onWorkflowGateResolved = (
  handler: (event: WorkflowGateResolvedEvent) => void,
): Promise<() => void> =>
  backendListen<WorkflowGateResolvedEvent>(
    WORKFLOW_GATE_RESOLVED_EVENT,
    (event) => {
      if (event.payload) {
        handler(event.payload);
      }
    },
  );

// Helix Workflow Webhooks (Inbound & Outbound — #384)
export const createWorkflowWebhookEndpoint = (
  input: CreateWorkflowWebhookEndpointInput,
): Promise<CreateWorkflowWebhookEndpointResult> =>
  invoke("create_workflow_webhook_endpoint", { input });

export const listWorkflowWebhookEndpoints = (
  projectId?: string | null,
  workflowSlug?: string | null,
): Promise<WorkflowWebhookEndpoint[]> =>
  invoke("list_workflow_webhook_endpoints", {
    projectId: projectId ?? null,
    workflowSlug: workflowSlug ?? null,
  });

export const updateWorkflowWebhookEndpoint = (
  id: string,
  input: UpdateWorkflowWebhookEndpointInput,
): Promise<WorkflowWebhookEndpoint> =>
  invoke("update_workflow_webhook_endpoint", { id, input });

export const deleteWorkflowWebhookEndpoint = (id: string): Promise<void> =>
  invoke("delete_workflow_webhook_endpoint", { id });

export const rotateWorkflowWebhookSecret = (
  id: string,
  customSecret?: string | null,
): Promise<RotateWorkflowWebhookSecretResult> =>
  invoke("rotate_workflow_webhook_secret", {
    id,
    customSecret: customSecret ?? null,
  });

export const listWorkflowWebhookDeliveries = (params?: {
  endpointId?: string | null;
  workflowSlug?: string | null;
  limit?: number | null;
}): Promise<WorkflowWebhookDelivery[]> =>
  invoke("list_workflow_webhook_deliveries", {
    endpointId: params?.endpointId ?? null,
    workflowSlug: params?.workflowSlug ?? null,
    limit: params?.limit ?? null,
  });

export const getWorkflowWebhookDelivery = (
  id: string,
): Promise<WorkflowWebhookDelivery> =>
  invoke("get_workflow_webhook_delivery", { id });

export const replayWorkflowWebhookDelivery = (
  deliveryId: string,
): Promise<InboundWorkflowWebhookOutcome> =>
  invoke("replay_workflow_webhook_delivery", { deliveryId });

export const createWorkflowOutboundWebhook = (
  input: CreateWorkflowOutboundWebhookInput,
): Promise<CreateWorkflowOutboundWebhookResult> =>
  invoke("create_workflow_outbound_webhook", { input });

export const listWorkflowOutboundWebhooks = (
  projectId?: string | null,
): Promise<WorkflowOutboundWebhook[]> =>
  invoke("list_workflow_outbound_webhooks", {
    projectId: projectId ?? null,
  });

export const updateWorkflowOutboundWebhook = (
  id: string,
  input: UpdateWorkflowOutboundWebhookInput,
): Promise<WorkflowOutboundWebhook> =>
  invoke("update_workflow_outbound_webhook", { id, input });

export const deleteWorkflowOutboundWebhook = (id: string): Promise<void> =>
  invoke("delete_workflow_outbound_webhook", { id });

export const rotateWorkflowOutboundSecret = (
  id: string,
  customSecret?: string | null,
): Promise<RotateWorkflowOutboundSecretResult> =>
  invoke("rotate_workflow_outbound_secret", {
    id,
    customSecret: customSecret ?? null,
  });

export const listWorkflowOutboundDeliveries = (params?: {
  webhookId?: string | null;
  runId?: string | null;
  limit?: number | null;
}): Promise<WorkflowOutboundDelivery[]> =>
  invoke("list_workflow_outbound_deliveries", {
    webhookId: params?.webhookId ?? null,
    runId: params?.runId ?? null,
    limit: params?.limit ?? null,
  });

export const generateTeamPreset = (
  input: GenerateTeamPresetInput,
): Promise<GeneratedTeamPreset> => invoke("generate_team_preset", { input });

export const startTeamworkRun = (
  input: StartTeamworkRunInput,
): Promise<TeamworkRun> => invoke("start_teamwork_run", { input });

export const refineTeamworkPlan = (
  runId: string,
  feedback: string,
): Promise<TeamworkRun> => invoke("refine_teamwork_plan", { runId, feedback });

export const listTeamworkRunsForSession = (
  sessionId: string,
): Promise<TeamworkRun[]> =>
  invoke("list_teamwork_runs_for_session", { sessionId });

export const getTeamworkRunSnapshot = (
  runId: string,
): Promise<TeamworkRunSnapshot> =>
  invoke("get_teamwork_run_snapshot", { runId });

export const approveTeamworkRun = (runId: string): Promise<TeamworkRun> =>
  invoke("approve_teamwork_run", { runId });

export const resumeTeamworkRun = (runId: string): Promise<TeamworkRun> =>
  invoke("resume_teamwork_run", { runId });

export const cancelTeamworkRun = (runId: string): Promise<TeamworkRun> =>
  invoke("cancel_teamwork_run", { runId });

export const upsertTeamworkTask = (
  runId: string,
  task: UpsertTeamworkTaskInput,
): Promise<TeamworkTask[]> =>
  invoke("upsert_teamwork_task", { runId, task });

export const updateTeamworkTask = (
  taskId: string,
  patch: UpdateTeamworkTaskPatch,
): Promise<TeamworkTask> => invoke("update_teamwork_task", { taskId, patch });

export const deleteTeamworkTask = (taskId: string): Promise<void> =>
  invoke("delete_teamwork_task", { taskId });

export const retryTeamworkTask = (
  taskId: string,
  assignedRole?: string | null,
  agentConnectionId?: string | null,
  configOptions?: Record<string, string> | null,
  roleOverrides?: UpdateTeamworkRoleOverrides | null,
): Promise<TeamworkTask> =>
  invoke("retry_teamwork_task", {
    taskId,
    assignedRole: assignedRole ?? null,
    agentConnectionId: agentConnectionId ?? null,
    configOptions: configOptions ?? null,
    roleOverrides: roleOverrides ?? null,
  });

export const updateTeamworkRunConfig = (
  runId: string,
  patch: {
    maxRetries?: number | null;
    maxParallelWorkers?: number | null;
    roles?: TeamRoleConfig[] | null;
    autoMergeWorktrees?: boolean | null;
  },
): Promise<TeamworkRun> =>
  invoke("update_teamwork_run_config", {
    runId,
    maxRetries: patch.maxRetries ?? null,
    maxParallelWorkers: patch.maxParallelWorkers ?? null,
    roles: patch.roles ?? null,
    autoMergeWorktrees: patch.autoMergeWorktrees ?? null,
  });

export const skipTeamworkTask = (taskId: string): Promise<TeamworkTask> =>
  invoke("skip_teamwork_task", { taskId });

export const addTeamworkNote = (
  runId: string,
  kind: string,
  content: string,
  taskId?: string | null,
): Promise<TeamworkNote> =>
  invoke("add_teamwork_note", {
    runId,
    taskId: taskId ?? null,
    kind,
    content,
  });

export const mergeTeamworkTaskWorktree = (
  taskId: string,
): Promise<TeamworkTask> => invoke("merge_teamwork_task_worktree", { taskId });

// Source Control (GitHub & Azure DevOps Pull Requests & Issues / Work Items)
export const listSourceControlConfigs = (): Promise<SourceControlConfig[]> =>
  invoke("list_source_control_configs");

export const upsertSourceControlConfig = (
  provider: string,
  host: string,
  authMode: string,
  tokenRef: string,
  enabled: boolean,
  appId?: string | null,
  installationId?: string | null,
): Promise<SourceControlConfig> =>
  invoke("upsert_source_control_config", {
    provider,
    host,
    authMode,
    tokenRef,
    appId: appId ?? null,
    installationId: installationId ?? null,
    enabled,
  });

export const listSourceControlRateLimits = (): Promise<
  RateLimitBudgetSnapshot[]
> => invoke("list_source_control_rate_limits");

export const deleteSourceControlConfig = (id: string): Promise<void> =>
  invoke("delete_source_control_config", { id });

export const testSourceControlConnection = (
  provider: string,
  host: string,
  organizationHint?: string | null,
): Promise<AuthProbeResult> =>
  invoke("test_source_control_connection", {
    provider,
    host,
    organizationHint: organizationHint ?? null,
  });

export const detectProjectSourceControl = (
  projectId: string,
): Promise<DetectedRepository | null> =>
  invoke("detect_project_source_control", { projectId });

export const getProjectGitBranches = (
  projectId: string,
): Promise<ProjectGitBranches> =>
  invoke("get_project_git_branches", { projectId });

export const checkoutProjectGitBranch = (
  projectId: string,
  branch: string,
): Promise<ProjectGitBranches> =>
  invoke("checkout_project_git_branch", { projectId, branch });

export const getProjectSourceControl = (
  projectId: string,
): Promise<ProjectSourceControl | null> =>
  invoke("get_project_source_control", { projectId });

export const updateProjectSourceControl = (
  projectId: string,
  provider: string,
  host: string,
  repoPath: string,
  issueScope: string,
  defaultBranch: string,
  enabled: boolean,
): Promise<ProjectSourceControl> =>
  invoke("update_project_source_control", {
    projectId,
    provider,
    host,
    repoPath,
    issueScope,
    defaultBranch,
    enabled,
  });

export const deleteProjectSourceControl = (projectId: string): Promise<void> =>
  invoke("delete_project_source_control", { projectId });

export const listPullRequests = (
  projectId: string,
  filter?: PullRequestListFilter,
  forceRefresh?: boolean,
): Promise<PullRequestPage> =>
  invoke("list_pull_requests", {
    projectId,
    filter: filter ?? null,
    forceRefresh: forceRefresh ?? null,
  });

export const listAllPullRequests = (
  filter?: CrossProjectPullRequestFilter,
  forceRefresh?: boolean,
): Promise<CrossProjectPullRequestPage> =>
  invoke("list_all_pull_requests", {
    filter: filter ?? null,
    forceRefresh: forceRefresh ?? null,
  });

export const getPrViewState = (
  scopeKey: string,
): Promise<PrViewState | null> => invoke("get_pr_view_state", { scopeKey });

export const savePrViewState = (
  scopeKey: string,
  filters: PrFilterState,
  activePresetId: string | null = null,
): Promise<PrViewState> =>
  invoke("save_pr_view_state", { scopeKey, filters, activePresetId });

export const listPrFilterPresets = (): Promise<PrFilterPreset[]> =>
  invoke("list_pr_filter_presets");

export const createPrFilterPreset = (
  name: string,
  filters: PrFilterState,
): Promise<PrFilterPreset> =>
  invoke("create_pr_filter_preset", { name, filters });

export const updatePrFilterPreset = (
  id: string,
  name: string,
  filters: PrFilterState,
): Promise<PrFilterPreset> =>
  invoke("update_pr_filter_preset", { id, name, filters });

export const deletePrFilterPreset = (id: string): Promise<void> =>
  invoke("delete_pr_filter_preset", { id });

export const getPullRequest = (
  projectId: string,
  number: number,
  forceRefresh?: boolean,
): Promise<PullRequestDetail> =>
  invoke("get_pull_request", {
    projectId,
    number,
    forceRefresh: forceRefresh ?? null,
  });

export const getPullRequestDiff = (
  projectId: string,
  number: number,
  forceRefresh?: boolean,
): Promise<FileChangeEntry[]> =>
  invoke("get_pull_request_diff", {
    projectId,
    number,
    forceRefresh: forceRefresh ?? null,
  });

export const getPullRequestCheckFeedback = (params: {
  projectId: string;
  number?: number | null;
  branch?: string | null;
  sessionId?: string | null;
}): Promise<PullRequestCheckFeedback> =>
  invoke("get_pull_request_check_feedback", {
    projectId: params.projectId,
    number: params.number ?? null,
    branch: params.branch ?? null,
    sessionId: params.sessionId ?? null,
  });

export const getPullRequestReviewThreads = (params: {
  projectId: string;
  number?: number | null;
  branch?: string | null;
  sessionId?: string | null;
  forceRefresh?: boolean | null;
}): Promise<PullRequestReviewThreadsResponse> =>
  invoke("get_pull_request_review_threads", {
    projectId: params.projectId,
    number: params.number ?? null,
    branch: params.branch ?? null,
    sessionId: params.sessionId ?? null,
    forceRefresh: params.forceRefresh ?? null,
  });

export const revertDiffFile = (params: {
  sessionId?: string | null;
  projectId?: string | null;
  filePath: string;
}): Promise<RevertDiffResult> =>
  invoke("revert_diff_file", {
    sessionId: params.sessionId ?? null,
    projectId: params.projectId ?? null,
    filePath: params.filePath,
  });

export const revertDiffHunk = (params: {
  sessionId?: string | null;
  projectId?: string | null;
  filePath: string;
  hunkPatch: string;
}): Promise<RevertDiffResult> =>
  invoke("revert_diff_hunk", {
    sessionId: params.sessionId ?? null,
    projectId: params.projectId ?? null,
    filePath: params.filePath,
    hunkPatch: params.hunkPatch,
  });

export const createPullRequest = (
  projectId: string,
  input: CreatePullRequestInput,
  sessionId?: string | null,
): Promise<PullRequestSummary> =>
  invoke("create_pull_request", {
    projectId,
    input,
    sessionId: sessionId ?? null,
  });

export const commentPullRequest = (
  projectId: string,
  number: number,
  body: string,
  threadId?: string | null,
): Promise<PullRequestComment> =>
  invoke("comment_pull_request", {
    projectId,
    number,
    body,
    threadId: threadId ?? null,
  });

export const reviewPullRequest = (
  projectId: string,
  number: number,
  verdict: "approve" | "request_changes" | "comment",
  body?: string | null,
): Promise<void> =>
  invoke("review_pull_request", {
    projectId,
    number,
    verdict,
    body: body ?? null,
  });

export const mergePullRequest = (
  projectId: string,
  number: number,
  method?: "merge" | "squash" | "rebase",
  commitTitle?: string | null,
): Promise<void> =>
  invoke("merge_pull_request", {
    projectId,
    number,
    method: method ?? "squash",
    commitTitle: commitTitle ?? null,
  });

export const updatePullRequestState = (
  projectId: string,
  number: number,
  state: "open" | "closed",
): Promise<PullRequestSummary> =>
  invoke("update_pull_request_state", { projectId, number, state });

export const setPullRequestDraft = (
  projectId: string,
  number: number,
  isDraft: boolean,
): Promise<PullRequestSummary> =>
  invoke("set_pull_request_draft", { projectId, number, isDraft });

export const resolvePullRequestThread = (
  projectId: string,
  number: number,
  threadId: string,
  resolved: boolean,
): Promise<void> =>
  invoke("resolve_pull_request_thread", {
    projectId,
    number,
    threadId,
    resolved,
  });

export const listSessionsForPullRequest = (
  projectId: string,
  number: number,
): Promise<Session[]> =>
  invoke("list_sessions_for_pull_request", { projectId, number });

export const checkoutPullRequestSession = (
  projectId: string,
  number: number,
): Promise<Session> =>
  invoke("checkout_pull_request_session", { projectId, number });

export const getSessionGitBranch = (
  sessionId: string,
): Promise<string | null> => invoke("get_session_git_branch", { sessionId });

export const pushSessionGitBranch = (
  sessionId: string,
  branch?: string | null,
): Promise<string> =>
  invoke("push_session_git_branch", { sessionId, branch: branch ?? null });

export const listIssues = (
  projectId: string,
  filter?: IssueListFilter,
  forceRefresh?: boolean,
): Promise<IssuePage> =>
  invoke("list_issues", {
    projectId,
    filter: filter ?? null,
    forceRefresh: forceRefresh ?? null,
  });

export const listAllIssues = (
  filter?: CrossProjectIssueFilter,
  forceRefresh?: boolean,
): Promise<CrossProjectIssuePage> =>
  invoke("list_all_issues", {
    filter: filter ?? null,
    forceRefresh: forceRefresh ?? null,
  });

export const listSessionsForIssue = (
  projectId: string,
  issueKey: string,
): Promise<Session[]> =>
  invoke("list_sessions_for_issue", { projectId, issueKey });

export const getIssueViewState = (
  scopeKey: string,
): Promise<IssueViewState | null> => invoke("get_issue_view_state", { scopeKey });

export const saveIssueViewState = (
  scopeKey: string,
  filters: IssueFilterState,
  activePresetId: string | null = null,
): Promise<IssueViewState> =>
  invoke("save_issue_view_state", { scopeKey, filters, activePresetId });

export const listIssueFilterPresets = (): Promise<IssueFilterPreset[]> =>
  invoke("list_issue_filter_presets");

export const createIssueFilterPreset = (
  name: string,
  filters: IssueFilterState,
): Promise<IssueFilterPreset> =>
  invoke("create_issue_filter_preset", { name, filters });

export const updateIssueFilterPreset = (
  id: string,
  name: string,
  filters: IssueFilterState,
): Promise<IssueFilterPreset> =>
  invoke("update_issue_filter_preset", { id, name, filters });

export const deleteIssueFilterPreset = (id: string): Promise<void> =>
  invoke("delete_issue_filter_preset", { id });

export const getIssue = (
  projectId: string,
  key: string,
  forceRefresh?: boolean,
): Promise<IssueDetail> =>
  invoke("get_issue", {
    projectId,
    key,
    forceRefresh: forceRefresh ?? null,
  });

export const createIssue = (
  projectId: string,
  input: CreateIssueInput,
): Promise<IssueSummary> => invoke("create_issue", { projectId, input });

export const commentIssue = (
  projectId: string,
  key: string,
  body: string,
): Promise<IssueComment> =>
  invoke("comment_issue", { projectId, key, body });

export const updateIssueState = (
  projectId: string,
  key: string,
  state: string,
): Promise<void> => invoke("update_issue_state", { projectId, key, state });

export const startSessionFromIssue = (
  projectId: string,
  key: string,
  createWorktree = true,
): Promise<Session> =>
  invoke("start_session_from_issue", { projectId, key, createWorktree });

export const listSessionSourceControlLinks = (
  sessionId: string,
): Promise<SessionSourceControlLink[]> =>
  invoke("list_session_source_control_links", { sessionId });

export const linkSessionSourceControlItem = (
  sessionId: string,
  linkType: "pull_request" | "issue",
  provider: string,
  host: string,
  scope: string,
  itemKey: string,
  title: string,
  url: string,
  state: string,
): Promise<SessionSourceControlLink> =>
  invoke("link_session_source_control_item", {
    sessionId,
    linkType,
    provider,
    host,
    scope,
    itemKey,
    title,
    url,
    state,
  });

export const unlinkSessionSourceControlItem = (
  linkId: string,
): Promise<void> => invoke("unlink_session_source_control_item", { linkId });

// Chat Macros
export const listChatMacros = (): Promise<ChatMacro[]> =>
  invoke("list_chat_macros");

export const createChatMacro = (
  trigger: string,
  description: string,
  template: string,
): Promise<ChatMacro> =>
  invoke("create_chat_macro", { trigger, description, template });

export const updateChatMacro = (
  id: string,
  trigger: string,
  description: string,
  template: string,
): Promise<ChatMacro> =>
  invoke("update_chat_macro", { id, trigger, description, template });

export const deleteChatMacro = (id: string): Promise<void> =>
  invoke("delete_chat_macro", { id });

// Voice (Local STT)
export const getVoiceStatus = (): Promise<VoiceModelStatus> =>
  invoke("voice_get_status");

export const downloadVoiceModel = (): Promise<VoiceModelStatus> =>
  invoke("voice_download_model");

export const cancelVoiceDownload = (): Promise<VoiceModelStatus> =>
  invoke("voice_cancel_download");

export const deleteVoiceModel = (): Promise<VoiceModelStatus> =>
  invoke("voice_delete_model");

export const transcribeVoiceAudio = (
  audioBase64: string,
  sampleRate = 16000,
): Promise<VoiceTranscriptionResult> =>
  invoke("voice_transcribe", { audioBase64, sampleRate });

export const voiceTranscribe = transcribeVoiceAudio;

export const VOICE_TRANSCRIPT_PARTIAL_EVENT = "voice-transcript-partial";

export const voiceStreamStart = (
  sessionId: string,
  sampleRate = 16000,
): Promise<VoiceStreamStartResult> =>
  invoke("voice_stream_start", { sessionId, sampleRate });

export const voiceStreamChunk = (
  streamId: string,
  audioBase64: string,
): Promise<void> =>
  invoke("voice_stream_chunk", { streamId, audioBase64 });

export const voiceStreamFinish = (
  streamId: string,
): Promise<VoiceTranscriptionResult> =>
  invoke("voice_stream_finish", { streamId });

export const voiceStreamCancel = (streamId: string): Promise<void> =>
  invoke("voice_stream_cancel", { streamId });

export const voicePrewarm = (): Promise<VoiceModelStatus> =>
  invoke("voice_prewarm");

export const onVoiceTranscriptPartial = (
  handler: (event: VoiceTranscriptPartialEvent) => void,
): Promise<() => void> =>
  backendListen<VoiceTranscriptPartialEvent>(
    VOICE_TRANSCRIPT_PARTIAL_EVENT,
    (event) => {
      if (event.payload) {
        handler(event.payload);
      }
    },
  );

export const resetMicrophonePermission = async (
  allow = true,
): Promise<void> => {
  if (!isTauriEnv()) return;
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : undefined;
  await tauriInvoke("voice_reset_microphone_permission", { origin, allow });
};

const inFlightSessionWindows = new Map<string, Promise<void>>();
const inFlightWorkspaceWindows = new Map<string, Promise<void>>();
const openWebSessionPopups = new Map<string, Window>();
const openWebWorkspacePopups = new Map<string, Window>();

export const resetPopoutWindowGuardsForTesting = (): void => {
  inFlightSessionWindows.clear();
  inFlightWorkspaceWindows.clear();
  openWebSessionPopups.clear();
  openWebWorkspacePopups.clear();
};

export const openSessionWindow = (
  sessionId: string,
  title?: string,
): Promise<void> => {
  const existingInFlight = inFlightSessionWindows.get(sessionId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const pending = (async (): Promise<void> => {
    if (isTauriEnv()) {
      await tauriInvoke("open_session_window", {
        sessionId,
        title: title ?? null,
      });
      return;
    }
    if (typeof window !== "undefined") {
      const existingPopup = openWebSessionPopups.get(sessionId);
      if (existingPopup && !existingPopup.closed) {
        try {
          existingPopup.focus();
        } catch {
          // ignore focus restrictions
        }
        return;
      }
      if (existingPopup) {
        openWebSessionPopups.delete(sessionId);
      }
      const url = new URL(window.location.href);
      url.searchParams.set("detachedSession", sessionId);
      const popup = window.open(url.toString(), `helix-session-${sessionId}`);
      if (!popup) {
        throw new Error(
          "Pop-out window was blocked by the browser. Allow pop-ups for this site and try again.",
        );
      }
      openWebSessionPopups.set(sessionId, popup);
      try {
        popup.focus();
      } catch {
        // ignore focus restrictions
      }
      return;
    }
    throw new Error("Pop-out windows are unavailable in this environment.");
  })().finally(() => {
    if (inFlightSessionWindows.get(sessionId) === pending) {
      inFlightSessionWindows.delete(sessionId);
    }
  });

  inFlightSessionWindows.set(sessionId, pending);
  return pending;
};

export const focusSessionWindow = async (
  sessionId: string,
): Promise<boolean> => {
  if (!isTauriEnv()) return false;
  try {
    return await tauriInvoke<boolean>("focus_session_window", { sessionId });
  } catch {
    return false;
  }
};

export const reattachSessionWindow = async (
  sessionId: string,
): Promise<void> => {
  if (!isTauriEnv()) return;
  await tauriInvoke("reattach_session_window", { sessionId });
};

export const openWorkspaceWindow = (
  windowKey: string,
  queryParams: Record<string, string>,
  title?: string,
): Promise<void> => {
  const existingInFlight = inFlightWorkspaceWindows.get(windowKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const pending = (async (): Promise<void> => {
    const params = new URLSearchParams(queryParams);
    const query = params.toString();
    if (isTauriEnv()) {
      await tauriInvoke("open_workspace_window", {
        windowKey,
        query,
        title: title ?? null,
      });
      return;
    }
    if (typeof window !== "undefined") {
      const existingPopup = openWebWorkspacePopups.get(windowKey);
      if (existingPopup && !existingPopup.closed) {
        try {
          existingPopup.focus();
        } catch {
          // ignore focus restrictions
        }
        return;
      }
      if (existingPopup) {
        openWebWorkspacePopups.delete(windowKey);
      }
      const url = new URL(window.location.href);
      url.search = "";
      for (const [k, v] of Object.entries(queryParams)) {
        url.searchParams.set(k, v);
      }
      const popup = window.open(url.toString(), `helix-workspace-${windowKey}`);
      if (!popup) {
        throw new Error(
          "Pop-out window was blocked by the browser. Allow pop-ups for this site and try again.",
        );
      }
      openWebWorkspacePopups.set(windowKey, popup);
      try {
        popup.focus();
      } catch {
        // ignore focus restrictions
      }
      return;
    }
    throw new Error("Pop-out windows are unavailable in this environment.");
  })().finally(() => {
    if (inFlightWorkspaceWindows.get(windowKey) === pending) {
      inFlightWorkspaceWindows.delete(windowKey);
    }
  });

  inFlightWorkspaceWindows.set(windowKey, pending);
  return pending;
};

export const reattachWorkspaceWindow = async (
  windowKey: string,
  queryParams: Record<string, string>,
): Promise<void> => {
  if (!isTauriEnv()) return;
  const query = new URLSearchParams(queryParams).toString();
  await tauriInvoke("reattach_workspace_window", { windowKey, query });
};

// Devin Cloud
export const getProjectDevinConfig = (
  projectId: string,
): Promise<ProjectDevinConfig | null> =>
  invoke("get_project_devin_config", { projectId });

export const updateProjectDevinConfig = (
  config: ProjectDevinConfig,
): Promise<ProjectDevinConfig> =>
  invoke("update_project_devin_config", { config });

export const deleteProjectDevinConfig = (projectId: string): Promise<void> =>
  invoke("delete_project_devin_config", { projectId });

export const listDevinOrgResources = (
  agentConnectionId: string,
  orgIdOverride?: string | null,
): Promise<DevinOrgResources> =>
  invoke("list_devin_org_resources", {
    agentConnectionId,
    orgIdOverride: orgIdOverride ?? null,
  });

export const getDevinSessionStatus = (
  sessionId: string,
): Promise<DevinSessionInfo> =>
  invoke("get_devin_session_status", { sessionId });

export const archiveDevinSession = (sessionId: string): Promise<void> =>
  invoke("archive_devin_session", { sessionId });

export const unarchiveDevinSession = (sessionId: string): Promise<void> =>
  invoke("unarchive_devin_session", { sessionId });

export const terminateDevinSession = (sessionId: string): Promise<void> =>
  invoke("terminate_devin_session", { sessionId });

export const disconnectSessionAcp = (sessionId: string): Promise<void> =>
  invoke("disconnect_session_acp", { sessionId });

export const syncDevinSessionMessages = (
  sessionId: string,
  remoteUpdatedAt?: string | null,
  force?: boolean,
): Promise<number> =>
  invoke("sync_devin_session_messages", {
    sessionId,
    remoteUpdatedAt: remoteUpdatedAt ?? null,
    force: force ?? false,
  });

// Custom Themes & UI Preferences
export const getUiPreferences = (): Promise<UiPreferencesSnapshot> =>
  invoke("get_ui_preferences");

export const getUiSettings = (): Promise<AppSettings> =>
  invoke("get_ui_settings");

export const updateUiSettings = (settings: AppSettings): Promise<AppSettings> =>
  invoke("update_ui_settings", { settings });

export const getUiAppearance = (): Promise<AppearanceSettings> =>
  invoke("get_ui_appearance");

export const updateUiAppearance = (
  appearance: AppearanceSettings,
): Promise<AppearanceSettings> => invoke("update_ui_appearance", { appearance });

export const getPinnedSessions = (): Promise<string[]> =>
  invoke("get_pinned_sessions");

export const setPinnedSessions = (sessionIds: string[]): Promise<string[]> =>
  invoke("set_pinned_sessions", { sessionIds });

export const togglePinSession = (sessionId: string): Promise<string[]> =>
  invoke("toggle_pin_session", { sessionId });

export const getCustomThemes = (): Promise<CustomTheme[]> =>
  invoke("get_custom_themes");

export const saveCustomThemes = (
  themes: CustomTheme[],
): Promise<CustomTheme[]> => invoke("save_custom_themes", { themes });

export const generateCustomTheme = (
  input: GenerateCustomThemeInput,
): Promise<GeneratedCustomTheme> => invoke("generate_custom_theme", { input });

export const exportCustomThemes = async (): Promise<import("./types").SavedDownloadResult | CustomTheme[]> => {
  if (isLocalBackend()) {
    return invoke("export_custom_themes");
  }
  // Remote/web backend: fetch themes and let the client do a Blob download.
  const themes = await invoke<CustomTheme[]>("export_custom_themes");
  return themes;
};

export type CustomThemesImportPreview = {
  themes: CustomTheme[];
  filePath?: string;
  fileName?: string;
  jsonText?: string;
};

export const previewCustomThemesImport = async (
  source: string | { jsonText?: string; fileName?: string },
): Promise<CustomThemesImportPreview> => {
  const jsonText =
    typeof source === "string"
      ? source
      : (source.jsonText ?? "");
  if (!jsonText.trim()) {
    throw new Error("Import file is empty.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (e) {
    throw new Error(
      `Failed to parse JSON: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const rawThemes = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { themes?: unknown }).themes)
      ? (parsed as { themes: unknown[] }).themes
      : null;
  if (!rawThemes) {
    throw new Error("Import file is missing a 'themes' array");
  }
  const themes = sanitizeCustomThemes(rawThemes);
  return {
    themes,
    fileName: typeof source === "string" ? undefined : source.fileName,
    jsonText,
  };
};

export const importCustomThemes = (
  themes: CustomTheme[],
): Promise<CustomTheme[]> => invoke("import_custom_themes", { themes });

export const exportSingleCustomTheme = (
  themeName: string,
  jsonPayload: string,
): Promise<import("./types").SavedDownloadResult> =>
  invoke("export_single_custom_theme", { themeName, jsonPayload });

// On-Disk History Importers (Claude Code, Codex, Gemini CLI)
export const discoverExternalSessions = (params?: {
  source?: ImportSource | "all" | null;
  projectFilter?: string | null;
  search?: string | null;
  limit?: number | null;
}): Promise<DiscoveredExternalSession[]> =>
  invoke("discover_external_sessions", {
    source: params?.source ?? null,
    projectFilter: params?.projectFilter ?? null,
    search: params?.search ?? null,
    limit: params?.limit ?? null,
  });

export const previewExternalSession = (
  source: ImportSource,
  sourcePath: string,
): Promise<ExternalSessionPreview> =>
  invoke("preview_external_session", { source, sourcePath });

export const importExternalSessions = (params: {
  items: ImportExternalSessionItem[];
  projectId?: string | null;
  agentConnectionId?: string | null;
  matchProjectByPath?: boolean | null;
}): Promise<ImportExternalSessionsResult> =>
  invoke("import_external_sessions", {
    items: params.items,
    projectId: params.projectId ?? null,
    agentConnectionId: params.agentConnectionId ?? null,
    matchProjectByPath: params.matchProjectByPath ?? null,
  });

// AI Commit Message & PR Title/Description Generation
export const generateCommitMessage = (
  input: GenerateCommitMessageInput,
): Promise<GeneratedCommitMessage> => invoke("generate_commit_message", { input });

export const generatePrDraft = (
  input: GeneratePrDraftInput,
): Promise<GeneratedPrDraft> => invoke("generate_pr_draft", { input });

// Worker Nodes (Distributed / Multi-OS / Container / SSH Workers)
export type { SshWorkerConfig };

export const createSshWorkerNode = (params: {
  name: string;
  sshConfig: SshWorkerConfig;
  authToken?: string | null;
  labels?: string[];
  enabled?: boolean;
}): Promise<WorkerNode> =>
  createWorkerNode({
    name: params.name,
    kind: "ssh_remote",
    url: "",
    authToken: params.authToken ?? null,
    labels: params.labels ?? [],
    configJson: JSON.stringify(params.sshConfig),
    enabled: params.enabled ?? true,
  });

export const listWorkerNodes = (): Promise<WorkerNode[]> =>
  invoke("list_worker_nodes");

export const getWorkerNode = (id: string): Promise<WorkerNode> =>
  invoke("get_worker_node", { id });

export const createWorkerNode = (
  input: UpsertWorkerNodeInput,
): Promise<WorkerNode> => invoke("create_worker_node", { input });

export const updateWorkerNode = (
  id: string,
  input: UpsertWorkerNodeInput,
): Promise<WorkerNode> => invoke("update_worker_node", { id, input });

export const deleteWorkerNode = (id: string): Promise<void> =>
  invoke("delete_worker_node", { id });

export const probeWorkerNode = (id: string): Promise<WorkerNodeProbeResult> =>
  invoke("probe_worker_node", { id });

export const getWorkerNodesTelemetry = (
  refresh = true,
): Promise<WorkerNodeTelemetryStatus[]> =>
  invoke("get_worker_nodes_telemetry", { refresh });

export const checkFleetUpdates = (
  nodeIds?: string[] | null,
): Promise<FleetNodeUpdateStatus[]> =>
  invoke("check_fleet_updates", { nodeIds: nodeIds ?? null });

export const runFleetUpdate = (
  request: FleetUpdateRequest = {},
): Promise<FleetUpdateRunResult> =>
  invoke("run_fleet_update", { request });

export const setWorkerNodePropagateSkills = (
  id: string,
  propagateSkills: boolean,
): Promise<WorkerNode> =>
  invoke("set_worker_node_propagate_skills", { id, propagateSkills });

export const getWorkerSettingsSyncPayload = (
  options?: WorkerSettingsSyncOptions | null,
): Promise<WorkerSettingsSyncPayload> =>
  invoke("get_worker_settings_sync_payload", { options: options ?? null });

export const syncSettingsToWorkerNode = (
  nodeId: string,
  options?: WorkerSettingsSyncOptions | null,
): Promise<WorkerSettingsSyncResult> =>
  invoke("sync_settings_to_worker_node", {
    nodeId,
    options: options ?? null,
  });

export const probeWorkerAgentConfigOptions = (
  nodeId: string,
  agentConnectionId: string,
  workingDir?: string | null,
): Promise<SessionConfigOption[]> =>
  invoke("probe_worker_agent_config_options", {
    nodeId,
    agentConnectionId,
    workingDir: workingDir ?? null,
  });

export const listProjectNodeMappings = (
  projectId?: string | null,
  nodeId?: string | null,
): Promise<ProjectNodeMapping[]> =>
  invoke("list_project_node_mappings", {
    projectId: projectId ?? null,
    nodeId: nodeId ?? null,
  });

export const upsertProjectNodeMapping = (
  input: UpsertProjectNodeMappingInput,
): Promise<ProjectNodeMapping> =>
  invoke("upsert_project_node_mapping", { input });

export const deleteProjectNodeMapping = (id: string): Promise<void> =>
  invoke("delete_project_node_mapping", { id });

export const getLocalWorkerCapabilities = (): Promise<WorkerCapabilities> =>
  invoke("get_local_worker_capabilities");

export const getCoordinatorAdvertiseUrl = (): Promise<string | null> =>
  invoke("get_coordinator_advertise_url");

export const setCoordinatorAdvertiseUrl = (
  url: string | null,
): Promise<string | null> =>
  invoke("set_coordinator_advertise_url", { url: url ?? null });

export const delegateRemoteTask = (
  input: DelegateRemoteTaskInput,
): Promise<DelegateRemoteTaskResult> =>
  invoke("delegate_remote_task", { input });

export const listRemoteDelegations = (
  parentSessionId: string,
): Promise<RemoteDelegationSnapshot[]> =>
  invoke("list_remote_delegations", { parentSessionId });

// Storage & Database Management
export const getStorageStats = (): Promise<StorageStats> =>
  invoke("get_storage_stats");

export const previewStorageCleanup = (
  request: StorageCleanupRequest,
): Promise<StorageCleanupPreview> =>
  invoke("preview_storage_cleanup", { request });

export const runStorageCleanup = (
  request: StorageCleanupRequest,
): Promise<StorageCleanupResult> =>
  invoke("run_storage_cleanup", { request });

export const compactDatabase = (): Promise<StorageCleanupResult> =>
  invoke("compact_database");

export const getStorageRetentionConfig = (): Promise<AutoRetentionConfig> =>
  invoke("get_storage_retention_config");

export const updateStorageRetentionConfig = (
  enabled: boolean,
  retentionDays: number,
): Promise<AutoRetentionConfig> =>
  invoke("update_storage_retention_config", { enabled, retentionDays });

// Headless Server / Remote Desktop Self-Update
export interface ServerUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  platform: string;
  downloadUrl?: string | null;
  sha256?: string | null;
  notes?: string | null;
  releaseNotes?: string | null;
  pubDate?: string | null;
  selfUpdateSupported: boolean;
  target?: "desktop" | "server";
}

export interface ApplyServerUpdateResult {
  updated: boolean;
  version: string;
  restarting?: boolean;
  message?: string;
}

export interface ServerUpdateConfig {
  autoUpdateEnabled: boolean;
  checkIntervalMinutes: number;
  selfUpdateSupported: boolean;
  autoUpdateSupported?: boolean;
  target?: "desktop" | "server";
}

export const checkServerUpdate = (): Promise<ServerUpdateInfo> =>
  invoke("check_server_update");

export const applyServerUpdate = (): Promise<ApplyServerUpdateResult> =>
  invoke("apply_server_update");

export const getServerUpdateConfig = (): Promise<ServerUpdateConfig> =>
  invoke("get_server_update_config");

export const updateServerUpdateConfig = (
  autoUpdateEnabled: boolean,
  checkIntervalMinutes = 60,
): Promise<ServerUpdateConfig> =>
  invoke("update_server_update_config", {
    autoUpdateEnabled,
    checkIntervalMinutes,
  });

// Provider Rate-Limit & Quota Inspection
export const getProviderQuotas = (
  forceRefresh = false,
  provider?: string | null,
): Promise<ProviderQuotaReport> =>
  invoke("get_provider_quotas", {
    forceRefresh,
    provider: provider ?? null,
  });

export const getAgentProviderQuota = (
  agentConnectionId: string,
  forceRefresh = false,
): Promise<ProviderQuotaSnapshot | null> =>
  invoke("get_agent_provider_quota", {
    agentConnectionId,
    forceRefresh,
  });

// Scheduled / Cron Automations
export const listAutomations = (projectId?: string | null): Promise<Automation[]> =>
  invoke("list_automations", { projectId: projectId ?? null });

export const getAutomation = (id: string): Promise<Automation> =>
  invoke("get_automation", { id });

export const createAutomation = (input: CreateAutomationInput): Promise<Automation> =>
  invoke("create_automation", { input });

export const updateAutomation = (
  id: string,
  input: UpdateAutomationInput,
): Promise<Automation> => invoke("update_automation", { id, input });

export const toggleAutomationEnabled = (
  id: string,
  enabled: boolean,
): Promise<Automation> => invoke("toggle_automation_enabled", { id, enabled });

export const deleteAutomation = (id: string): Promise<void> =>
  invoke("delete_automation", { id });

export const listAutomationRuns = (
  automationId: string,
  limit = 50,
): Promise<AutomationRun[]> =>
  invoke("list_automation_runs", { automationId, limit });

export const triggerAutomationNow = (automationId: string): Promise<AutomationRun> =>
  invoke("trigger_automation_now", { automationId });

export const previewCronSchedule = (
  cronExpression: string,
  timezone = "UTC",
  count = 5,
): Promise<CronPreviewResult> =>
  invoke("preview_cron_schedule", { cronExpression, timezone, count });

export const rotateAutomationWebhookSecret = (
  id: string,
  customSecret?: string | null,
): Promise<RotateWebhookSecretResult> =>
  invoke("rotate_automation_webhook_secret", {
    id,
    customSecret: customSecret ?? null,
  });

export const testAutomationWebhook = (
  input: TestWebhookInput,
): Promise<TestWebhookResult> => invoke("test_automation_webhook", { input });

export const listWebhookDeliveries = (
  automationId: string,
  limit = 50,
): Promise<WebhookDelivery[]> =>
  invoke("list_webhook_deliveries", { automationId, limit });

export const getWebhookDelivery = (id: string): Promise<WebhookDelivery> =>
  invoke("get_webhook_delivery", { id });

export const WEBHOOK_DELIVERY_RECEIVED_EVENT = "webhook:delivery_received";

export const onWebhookDeliveryReceived = (
  handler: (delivery: WebhookDelivery) => void,
): Promise<() => void> =>
  backendListen<WebhookDelivery>(WEBHOOK_DELIVERY_RECEIVED_EVENT, (event) => {
    if (event.payload) {
      handler(event.payload);
    }
  });

// Project-Level Unattended Task Queue
export const getProjectTaskQueueConfig = (
  projectId: string,
): Promise<ProjectTaskQueueConfig> =>
  invoke("get_project_task_queue_config", { projectId });

export const updateProjectTaskQueueConfig = (
  projectId: string,
  input: UpdateProjectTaskQueueConfigInput,
): Promise<ProjectTaskQueueConfig> =>
  invoke("update_project_task_queue_config", { projectId, input });

export const listQueuedTasks = (projectId: string): Promise<QueuedTask[]> =>
  invoke("list_queued_tasks", { projectId });

export const getQueuedTask = (id: string): Promise<QueuedTask> =>
  invoke("get_queued_task", { id });

export const createQueuedTask = (input: CreateQueuedTaskInput): Promise<QueuedTask> =>
  invoke("create_queued_task", { input });

export const createQueuedTaskFromIssue = (
  input: CreateQueuedTaskFromIssueInput,
): Promise<QueuedTask> => invoke("create_queued_task_from_issue", { input });

export const updateQueuedTask = (
  id: string,
  input: UpdateQueuedTaskInput,
): Promise<QueuedTask> => invoke("update_queued_task", { id, input });

export const deleteQueuedTask = (id: string): Promise<void> =>
  invoke("delete_queued_task", { id });

export const retryQueuedTask = (id: string): Promise<QueuedTask> =>
  invoke("retry_queued_task", { id });

export const cancelQueuedTask = (id: string): Promise<QueuedTask> =>
  invoke("cancel_queued_task", { id });

export const getQueuedTaskDiff = (id: string): Promise<TaskDiffDetail> =>
  invoke("get_queued_task_diff", { id });

export const approveQueuedTask = (
  id: string,
  mergeWorktree = false,
): Promise<QueuedTask> => invoke("approve_queued_task", { id, mergeWorktree });

export const linkQueuedTaskPr = (
  id: string,
  prUrl: string,
  markDone = false,
): Promise<QueuedTask> => invoke("link_queued_task_pr", { id, prUrl, markDone });

export const processTaskQueueNow = (
  projectId?: string | null,
): Promise<QueuedTask[]> =>
  invoke("process_task_queue_now", { projectId: projectId ?? null });

// Mission Control: Project Activity Rollup & Cross-Project Task Queue (#37)
export const PROJECT_ACTIVITY_UPDATED_EVENT = "project:activity_updated";
export const TASK_QUEUE_GLOBAL_STATE_UPDATED_EVENT =
  "task-queue-global-state-updated";

export const getProjectActivityRollup = (): Promise<ProjectActivitySummary[]> =>
  invoke("get_project_activity_rollup");

export const getProjectActivitySummary = (
  projectId: string,
): Promise<ProjectActivitySummary> =>
  invoke("get_project_activity_summary", { projectId });

export const listAllQueuedTasks = (params?: {
  statuses?: string[] | null;
  projectId?: string | null;
}): Promise<CrossProjectQueuedTask[]> =>
  invoke("list_all_queued_tasks", {
    ...(params?.statuses !== undefined ? { statuses: params.statuses } : {}),
    ...(params?.projectId !== undefined ? { projectId: params.projectId } : {}),
  });

export const getGlobalTaskQueueState = (): Promise<GlobalTaskQueueState> =>
  invoke("get_global_task_queue_state");

export const pauseAllTaskQueues = (): Promise<GlobalTaskQueueState> =>
  invoke("pause_all_task_queues");

export const resumeAllTaskQueues = (): Promise<GlobalTaskQueueState> =>
  invoke("resume_all_task_queues");

export const setGlobalTaskQueuePaused = (
  paused: boolean,
): Promise<GlobalTaskQueueState> =>
  invoke("set_global_task_queue_paused", { paused });

export const onProjectActivityUpdated = (
  handler: (summary: ProjectActivitySummary) => void,
): Promise<() => void> =>
  backendListen<ProjectActivitySummary>(
    PROJECT_ACTIVITY_UPDATED_EVENT,
    (event) => {
      if (event.payload) {
        handler(event.payload);
      }
    },
  );

export const onGlobalTaskQueueStateUpdated = (
  handler: (state: GlobalTaskQueueState) => void,
): Promise<() => void> =>
  backendListen<GlobalTaskQueueState>(
    TASK_QUEUE_GLOBAL_STATE_UPDATED_EVENT,
    (event) => {
      if (event.payload) {
        handler(event.payload);
      }
    },
  );

// Unified Inbox, Persistent Notifications & Session Snooze (#24 + #15)
export const NOTIFICATION_CREATED_EVENT = "notification:created";
export const NOTIFICATION_UPDATED_EVENT = "notification:updated";
export const INBOX_UPDATED_EVENT = "inbox:updated";
export const SESSION_SNOOZE_UPDATED_EVENT = "session:snooze_updated";

export const getInboxSummary = (): Promise<InboxSummary> =>
  invoke("get_inbox_summary");

export const listActionNeededItems = (
  projectId?: string | null,
): Promise<ActionNeededItem[]> =>
  invoke(
    "list_action_needed_items",
    projectId ? { projectId } : {},
  );

export const listDismissedInboxActionItems = (): Promise<string[]> =>
  invoke("list_dismissed_inbox_action_items");

export const dismissInboxActionItem = (itemId: string): Promise<string[]> =>
  invoke("dismiss_inbox_action_item", { itemId });

export const restoreInboxActionItem = (itemId: string): Promise<string[]> =>
  invoke("restore_inbox_action_item", { itemId });

export const clearDismissedInboxActionItems = (): Promise<number> =>
  invoke("clear_dismissed_inbox_action_items");

export const CAPTAIN_CARD_ACTED_EVENT = "captain-card-acted";

export const listActedCaptainCards = (
  sessionId?: string | null,
): Promise<ActedCaptainCardRecord[]> =>
  invoke(
    "list_acted_captain_cards",
    sessionId ? { sessionId } : {},
  );

export const markCaptainCardActed = (
  sessionId: string,
  messageId: string,
  selectedLabel?: string | null,
): Promise<ActedCaptainCardRecord> =>
  invoke("mark_captain_card_acted", {
    sessionId,
    messageId,
    ...(selectedLabel?.trim() ? { selectedLabel: selectedLabel.trim() } : {}),
  });

export const resolvePermissionAction = (
  requestId: string,
  decision: PermissionDecision,
): Promise<void> =>
  invoke("resolve_permission_action", { requestId, decision });

export const answerSessionQuestion = (
  sessionId: string,
  answer: string,
): Promise<AnswerSessionQuestionResult> =>
  invoke("answer_session_question", { sessionId, answer });

export const replyToNotification = (
  notificationId: string,
  message: string,
): Promise<ReplyToNotificationResult> =>
  invoke("reply_to_notification", { notificationId, message });

export const listNotifications = (
  filter?: ListNotificationsFilter,
): Promise<Notification[]> =>
  invoke("list_notifications", filter ? { filter } : {});

export const createNotification = (
  input: CreateNotificationInput,
): Promise<Notification> => invoke("create_notification", { input });

export const markNotificationRead = (id: string): Promise<Notification> =>
  invoke("mark_notification_read", { id });

export const markAllNotificationsRead = (
  projectId?: string | null,
): Promise<number> =>
  invoke(
    "mark_all_notifications_read",
    projectId ? { projectId } : {},
  );

export const dismissNotification = (id: string): Promise<Notification> =>
  invoke("dismiss_notification", { id });

export const dismissAllNotifications = (
  projectId?: string | null,
): Promise<number> =>
  invoke(
    "dismiss_all_notifications",
    projectId ? { projectId } : {},
  );

export const snoozeSession = (
  sessionId: string,
  snoozedUntil: string,
): Promise<Session> =>
  invoke("snooze_session", { sessionId, snoozedUntil });

export const unsnoozeSession = (sessionId: string): Promise<Session> =>
  invoke("unsnooze_session", { sessionId });

export const onNotificationCreated = (
  handler: (notification: Notification) => void,
): Promise<() => void> =>
  backendListen<Notification>(NOTIFICATION_CREATED_EVENT, (event) => {
    if (event.payload) {
      handler(event.payload);
    }
  });

export const onNotificationUpdated = (
  handler: (notification: Notification) => void,
): Promise<() => void> =>
  backendListen<Notification>(NOTIFICATION_UPDATED_EVENT, (event) => {
    if (event.payload) {
      handler(event.payload);
    }
  });

export const onInboxUpdated = (
  handler: (event: InboxUpdatedEvent) => void,
): Promise<() => void> =>
  backendListen<InboxUpdatedEvent>(INBOX_UPDATED_EVENT, (event) => {
    if (event.payload) {
      handler(event.payload);
    }
  });

export const onCaptainCardActed = (
  handler: (record: ActedCaptainCardRecord) => void,
): Promise<() => void> =>
  backendListen<ActedCaptainCardRecord>(CAPTAIN_CARD_ACTED_EVENT, (event) => {
    if (event.payload) {
      handler(event.payload);
    }
  });

export const onSessionSnoozeUpdated = (
  handler: (event: SessionSnoozeUpdatedEvent) => void,
): Promise<() => void> =>
  backendListen<SessionSnoozeUpdatedEvent>(
    SESSION_SNOOZE_UPDATED_EVENT,
    (event) => {
      if (event.payload) {
        handler(event.payload);
      }
    },
  );

// Messaging Connectors Framework & Telegram Bot (#40)
export const CONNECTOR_STATUS_CHANGED_EVENT = "connector-status-changed";
export const CONNECTOR_EVENT_LOGGED_EVENT = "connector-event-logged";
export const CONNECTOR_UPDATED_EVENT = "connector-updated";

export interface ConnectorUpdatedEvent {
  connectorId: string;
}

export const listMessagingConnectors = (): Promise<MessagingConnectorRecord[]> =>
  invoke("list_messaging_connectors");

export const createMessagingConnector = (
  input: CreateMessagingConnectorInput,
): Promise<MessagingConnectorRecord> =>
  invoke("create_messaging_connector", { input });

export const updateMessagingConnector = (
  id: string,
  input: UpdateMessagingConnectorInput,
): Promise<MessagingConnectorRecord> =>
  invoke("update_messaging_connector", { id, input });

export const deleteMessagingConnector = (id: string): Promise<void> =>
  invoke("delete_messaging_connector", { id });

export const testMessagingConnector = (
  id: string,
): Promise<ConnectorTestResult> =>
  invoke("test_messaging_connector", { id });

export const startConnectorPairing = (
  connectorId: string,
  ttlSeconds?: number,
): Promise<ConnectorPairingCode> =>
  invoke(
    "start_connector_pairing",
    ttlSeconds !== undefined ? { connectorId, ttlSeconds } : { connectorId },
  );

export const listConnectorAllowedSenders = (
  connectorId: string,
): Promise<ConnectorAllowedSender[]> =>
  invoke("list_connector_allowed_senders", { connectorId });

export const addConnectorAllowedSender = (
  connectorId: string,
  input: AddConnectorAllowedSenderInput,
): Promise<ConnectorAllowedSender> =>
  invoke("add_connector_allowed_sender", { connectorId, input });

export const removeConnectorAllowedSender = (
  connectorId: string,
  senderId: string,
): Promise<void> =>
  invoke("remove_connector_allowed_sender", { connectorId, senderId });

export const listConnectorEvents = (
  connectorId: string,
  limit?: number,
): Promise<ConnectorEvent[]> =>
  invoke(
    "list_connector_events",
    limit !== undefined ? { connectorId, limit } : { connectorId },
  );

export const listConnectorStatuses = (): Promise<ConnectorStatus[]> =>
  invoke("list_connector_statuses");

export const onConnectorStatusChanged = (
  handler: (status: ConnectorStatus) => void,
): Promise<() => void> =>
  backendListen<ConnectorStatus>(CONNECTOR_STATUS_CHANGED_EVENT, (event) => {
    if (event.payload) {
      handler(event.payload);
    }
  });

export const onConnectorEventLogged = (
  handler: (event: ConnectorEvent) => void,
): Promise<() => void> =>
  backendListen<ConnectorEvent>(CONNECTOR_EVENT_LOGGED_EVENT, (event) => {
    if (event.payload) {
      handler(event.payload);
    }
  });

export const onConnectorUpdated = (
  handler: (event: ConnectorUpdatedEvent) => void,
): Promise<() => void> =>
  backendListen<ConnectorUpdatedEvent>(CONNECTOR_UPDATED_EVENT, (event) => {
    if (event.payload) {
      handler(event.payload);
    }
  });

// Worktree Storage & Auto-Cleanup (#104)
export const listWorktreeStorageSummary = (): Promise<WorktreeStorageSummary> =>
  invoke("list_worktree_storage_summary");

export const cleanupMergedWorktrees = (
  projectId?: string | null,
  paths?: string[] | null,
  force?: boolean | null,
): Promise<WorktreeCleanupReport> =>
  invoke("cleanup_merged_worktrees", {
    projectId: projectId ?? null,
    paths: paths ?? null,
    force: force ?? null,
  });

// Embedded Virtual Display / Screen Viewer (Phase 2 — #176)
export const screenGetStatus = (sessionId: string): Promise<ScreenStatus> =>
  invoke("screen_get_status", { sessionId });

export const screenStart = (
  sessionId: string,
  resolution?: string,
): Promise<ScreenStatus> =>
  invoke(
    "screen_start",
    resolution ? { sessionId, resolution } : { sessionId },
  );

export const screenStop = (sessionId: string): Promise<ScreenStatus> =>
  invoke("screen_stop", { sessionId });

export const screenGetWsUrl = async (
  sessionId: string,
  existingStatus?: ScreenStatus,
): Promise<ScreenWsConnectionInfo> => {
  const remote = getActiveRemoteBackend();
  if (remote) {
    const status = existingStatus ?? (await screenGetStatus(sessionId));
    const wsUrl = await buildScreenWsUrl(sessionId, status.wsPath);
    if (!wsUrl) {
      throw new Error(
        "Unable to construct authenticated Screen WebSocket URL for the active remote backend.",
      );
    }
    return {
      wsUrl,
      protocols: ["binary"],
      status,
    };
  }
  return invoke<ScreenWsConnectionInfo>("screen_get_ws_url", { sessionId });
};
