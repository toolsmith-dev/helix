import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import {
  backendInvoke as invoke,
  getActiveRemoteBackend,
  getDeviceId,
  isLocalBackend,
  isTauriEnv,
  validateServerUrl,
} from "./backend";
import type {
  AcpListedSession,
  ActiveSessionsSummary,
  AgentAuthMethodInfo,
  AgentAuthStateEvent,
  AgentConnection,
  AgentMemoryStatus,
  AgentSkill,
  AgentTestResult,
  AppControlConfig,
  AuthProbeResult,
  AutoRetentionConfig,
  AvailableCommand,
  BrowserConfig,
  BrowserState,
  BulkAgentSpec,
  ChatMacro,
  ContextTransferMode,
  CreateIssueInput,
  CreatePullRequestInput,
  CrossProjectPullRequestFilter,
  CrossProjectPullRequestPage,
  DetectedAcpAgent,
  DetectedRepository,
  DetectedShell,
  DevinOrgResources,
  DevinSessionInfo,
  EmbeddedPairingCodeInfo,
  EmbeddedServerStatus,
  FileChangeEntry,
  FilesystemEntry,
  FilesystemListResponse,
  GenerateCustomThemeInput,
  GeneratedCustomTheme,
  GenerateTeamPresetInput,
  GeneratedTeamPreset,
  HindsightBank,
  IssueComment,
  IssueDetail,
  IssueListFilter,
  IssuePage,
  IssueSummary,
  McpServer,
  MemoryConfig,
  MemoryContext,
  MemoryHealth,
  MemoryItem,
  MemoryReflectResult,
  MemoryScope,
  Message,
  PermissionPolicy,
  PermissionRule,
  PermissionScope,
  PrFilterPreset,
  PrFilterState,
  PrViewState,
  Project,
  ProjectDevinConfig,
  ProjectGitBranches,
  ProjectNodeMapping,
  ProjectSourceControl,
  AttachmentCleanupStats,
  AttachmentDataResponse,
  AttachmentStorageStats,
  PromptAttachment,
  PullRequestComment,
  PullRequestDetail,
  PullRequestListFilter,
  PullRequestPage,
  PullRequestSummary,
  SaveAgentSkillInput,
  SecretMetadata,
  SecretStoreInfo,
  SecretSummary,
  SecretsAccessConfig,
  SecretsAccessMode,
  Session,
  SessionConfigOption,
  SessionLiveState,
  SessionSourceControlLink,
  Skill,
  SkillScope,
  SourceControlConfig,
  SshWorkerConfig,
  StartTeamworkRunInput,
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
  TeamWorkflowDefinition,
  TeamWorkflowEdge,
  TeamWorkflowMode,
  TeamWorkflowNode,
  TeamWorkflowPosition,
  TeamworkNote,
  TeamworkRun,
  TeamworkRunConfig,
  TeamworkRunSnapshot,
  TeamworkTask,
  TerminalConfig,
  UpsertProjectNodeMappingInput,
  UpsertWorkerNodeInput,
  WorkerCapabilities,
  WorkerNode,
  WorkerNodeProbeResult,
  DelegateRemoteTaskInput,
  DelegateRemoteTaskResult,
  RemoteDelegationSnapshot,
  Transport,
  UpdateTeamworkTaskPatch,
  UpsertTeamworkTaskInput,
  UsageReport,
  UsageTimeframe,
  VoiceModelStatus,
  VoiceTranscriptionResult,
  WorkspaceFileContent,
} from "./types";
import type { SessionStats } from "./utils/sessionStats";
import type { CustomTheme } from "./themes";

// Projects
export const createProject = (
  name: string,
  description: string,
  instructions: string,
  workingDir = "",
  defaultAgentConnectionId: string | null = null,
  defaultConfigOptions = "{}",
  permissionPolicy: PermissionPolicy = "ask",
): Promise<Project> =>
  invoke("create_project", {
    name,
    description,
    instructions,
    workingDir,
    defaultAgentConnectionId,
    defaultConfigOptions,
    permissionPolicy,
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
  });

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
): Promise<Session> =>
  invoke("create_session", {
    projectId,
    title,
    agentConnectionId: agentConnectionId ?? null,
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

export const listMessagesForSession = (sessionId: string): Promise<Message[]> =>
  invoke("list_messages_for_session", { sessionId });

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
}): Promise<SwitchSessionContextResult> =>
  invoke("switch_session_context", {
    sessionId: params.sessionId,
    targetAgentConnectionId: params.targetAgentConnectionId ?? null,
    targetModelConfigId: params.targetModelConfigId ?? null,
    targetModelValue: params.targetModelValue ?? null,
    mode: params.mode,
    summaryOverride: params.summaryOverride ?? null,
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

export const sendPrompt = (
  sessionId: string,
  content: string,
  attachments?: PromptAttachment[],
): Promise<void> =>
  invoke(
    "send_prompt",
    attachments && attachments.length > 0
      ? { sessionId, content, attachments }
      : { sessionId, content },
  );

export const cancelPrompt = (sessionId: string): Promise<void> =>
  invoke("cancel_prompt", { sessionId });

export const getSessionLiveState = (
  sessionId: string,
): Promise<SessionLiveState | null> =>
  invoke("get_session_live_state", { sessionId });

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
): Promise<AgentConnection> =>
  invoke(
    "create_agent_connection",
    defaultConfigOptions !== undefined
      ? { name, transport, config, defaultConfigOptions }
      : { name, transport, config },
  );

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
): Promise<AgentConnection> =>
  invoke(
    "update_agent_connection",
    defaultConfigOptions !== undefined
      ? { id, name, transport, config, defaultConfigOptions }
      : { id, name, transport, config },
  );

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
): Promise<SubagentActivitySnapshot> =>
  invoke("read_subagent_activity", { conversationId });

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

// Orchestrator / Agent Teamwork
export type {
  GeneratedTeamPreset,
  StartTeamworkRunInput,
  TeamPreset,
  TeamPresetInput,
  TeamWorkflowDefinition,
  TeamWorkflowEdge,
  TeamWorkflowMode,
  TeamWorkflowNode,
  TeamWorkflowPosition,
  TeamworkRunConfig,
  TeamworkTask,
  UpsertTeamworkTaskInput,
};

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
): Promise<TeamworkTask> =>
  invoke("retry_teamwork_task", {
    taskId,
    assignedRole: assignedRole ?? null,
    agentConnectionId: agentConnectionId ?? null,
    configOptions: configOptions ?? null,
  });

export const updateTeamworkRunConfig = (
  runId: string,
  patch: {
    maxRetries?: number | null;
    maxParallelWorkers?: number | null;
    roles?: TeamRoleConfig[] | null;
  },
): Promise<TeamworkRun> =>
  invoke("update_teamwork_run_config", {
    runId,
    maxRetries: patch.maxRetries ?? null,
    maxParallelWorkers: patch.maxParallelWorkers ?? null,
    roles: patch.roles ?? null,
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
): Promise<SourceControlConfig> =>
  invoke("upsert_source_control_config", {
    provider,
    host,
    authMode,
    tokenRef,
    enabled,
  });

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
): Promise<PullRequestPage> =>
  invoke("list_pull_requests", { projectId, filter: filter ?? null });

export const listAllPullRequests = (
  filter?: CrossProjectPullRequestFilter,
): Promise<CrossProjectPullRequestPage> =>
  invoke("list_all_pull_requests", { filter: filter ?? null });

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
): Promise<PullRequestDetail> =>
  invoke("get_pull_request", { projectId, number });

export const getPullRequestDiff = (
  projectId: string,
  number: number,
): Promise<FileChangeEntry[]> =>
  invoke("get_pull_request_diff", { projectId, number });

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
): Promise<IssuePage> =>
  invoke("list_issues", { projectId, filter: filter ?? null });

export const getIssue = (
  projectId: string,
  key: string,
): Promise<IssueDetail> => invoke("get_issue", { projectId, key });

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

export const openSessionWindow = async (
  sessionId: string,
  title?: string,
): Promise<void> => {
  if (isTauriEnv()) {
    await tauriInvoke("open_session_window", {
      sessionId,
      title: title ?? null,
    });
    return;
  }
  if (typeof window !== "undefined") {
    const url = new URL(window.location.href);
    url.searchParams.set("detachedSession", sessionId);
    window.open(url.toString(), `helix-session-${sessionId}`);
  }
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

// Custom Themes
export const getCustomThemes = (): Promise<CustomTheme[]> =>
  invoke("get_custom_themes");

export const saveCustomThemes = (
  themes: CustomTheme[],
): Promise<CustomTheme[]> => invoke("save_custom_themes", { themes });

export const generateCustomTheme = (
  input: GenerateCustomThemeInput,
): Promise<GeneratedCustomTheme> => invoke("generate_custom_theme", { input });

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

// Headless Server Self-Update
export interface ServerUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  platform: string;
  downloadUrl?: string | null;
  sha256?: string | null;
  notes?: string | null;
  pubDate?: string | null;
  selfUpdateSupported: boolean;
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
