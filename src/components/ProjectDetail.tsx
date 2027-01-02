import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Columns2,
  FolderOpen,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Plus,
  Server,
  Sparkles,
  Trash2,
  Users,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  McpServer,
  PermissionPolicy,
  PermissionRule,
  Project,
  ProjectSourceControl,
  PullRequestSummary,
  SecretsAccessMode,
  Session,
  SessionConfigOption,
  Skill,
} from "../types";
import SearchableConfigSelect from "./SearchableConfigSelect";
import UnifiedModelPicker, {
  isModelOption,
  isReasoningOption,
} from "./UnifiedModelPicker";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import { Input } from "./ui/input";
import { cn } from "../lib/utils";
import {
  createSession,
  createSkill,
  deletePermissionRule,
  deleteProject,
  deleteProjectSourceControl,
  deleteSession,
  deleteSkill,
  detectProjectSourceControl,
  getProjectSourceControl,
  listAgentConnections,
  listMcpServers,
  listPermissionRules,
  listSessionsForProject,
  listSkillsForProject,
  pickDirectory,
  probeAgentConfigOptions,
  updateProject,
  updateProjectDefaultWorktree,
  updateProjectMcpServers,
  updateProjectMemory,
  updateProjectSecretsAccess,
  updateProjectSourceControl,
  updateProjectWorktreeBaseBranch,
  updateSkill,
} from "../api";
import { isLocalBackend } from "../backend";
import { useHorizontalScrollFade } from "../hooks/useHorizontalScrollFade";
import RemotePathPickerModal from "./RemotePathPickerModal";
import PullRequestsPanel from "./sourceControl/PullRequestsPanel";
import IssuesPanel from "./sourceControl/IssuesPanel";
import DevinProjectConfigCard from "./DevinProjectConfigCard";
import AgentSkillsPanel from "./AgentSkillsPanel";
import TaskQueueBoard from "./TaskQueueBoard";
import type { CaptainPlanPrefill } from "../utils/plannerHandoff";

function parseMcpServerIds(raw?: string | null): string[] {
  if (!raw) return [];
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

function parseDefaultConfigOptions(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && v.trim()) {
          result[k] = v;
        }
      }
      return result;
    }
  } catch {
    // ignore invalid JSON
  }
  return {};
}

function projectInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  return (words[0]?.slice(0, 2) || "P").toUpperCase();
}

interface ProjectDetailProps {
  project: Project;
  onProjectUpdated: (p: Project) => void;
  onProjectDeleted: (id: string) => void;
  onSessionSelected: (id: string) => void;
  onSessionTiled?: (session: Session) => void;
  onSessionDeleted?: (id: string) => void;
  onOpenMemory?: (projectId: string) => void;
  onOpenPullRequestTab?: (pr: PullRequestSummary, repoPath?: string) => void;
  onOpenIssueTab?: (
    issue: import("../types").IssueSummary,
    issueScope?: string,
  ) => void;
  onOpenSourceControlSettings?: () => void;
  onManageAgents?: () => void;
  onStartTeamwork?: (projectId: string, initialPrompt?: string) => void;
  onSendToPlanner?: (prefill: CaptainPlanPrefill) => void | Promise<void>;
  onOpenWorkerSync?: (project: Project) => void;
  isCreatingSession?: boolean;
}

type ProjectTab = "sessions" | "tasks" | "pull_requests" | "issues" | "instructions" | "config";

function getQuickStartPrompts(project: {
  name: string;
  description: string;
  instructions: string;
}): string[] {
  const text = `${project.name} ${project.description} ${project.instructions}`.toLowerCase();
  const isDocsOrGeneral =
    /\b(health|doc|docs|document|form|forms|note|notes|research|finance|legal|personal|medical|tax|hr|resume)\b/.test(
      text,
    );
  const isCode =
    /\b(code|repo|app|api|cli|server|test|rust|python|typescript|javascript|react|tauri|web|src|dev)\b/.test(
      text,
    );
  if (isDocsOrGeneral && !isCode) {
    return [
      "Summarize files in this folder",
      "Draft a document from workspace files",
      "Start a multi-agent task",
    ];
  }
  if (isCode) {
    return [
      "Explain this codebase",
      "Run tests and fix failures",
      "Start a multi-agent feature build",
    ];
  }
  return [
    "Summarize files in this folder",
    "Plan and organize next steps",
    "Start a multi-agent task",
  ];
}

export default function ProjectDetail({
  project,
  onProjectUpdated,
  onProjectDeleted,
  onSessionSelected,
  onSessionTiled,
  onSessionDeleted,
  onOpenMemory,
  onOpenPullRequestTab,
  onOpenIssueTab,
  onOpenSourceControlSettings,
  onManageAgents,
  onStartTeamwork,
  onSendToPlanner,
  onOpenWorkerSync,
  isCreatingSession: externalIsCreatingSession = false,
}: ProjectDetailProps) {
  const creatingLocalSessionRef = useRef(false);
  const [isCreatingLocalSession, setIsCreatingLocalSession] = useState(false);
  const isCreatingAnySession = externalIsCreatingSession || isCreatingLocalSession;
  const [activeTab, setActiveTab] = useState<ProjectTab>("sessions");
  const [tabStripRef, tabStripOverflow] = useHorizontalScrollFade<HTMLDivElement>();
  const [sourceControl, setSourceControl] = useState<ProjectSourceControl | null>(null);
  const [scProvider, setScProvider] = useState("github");
  const [scHost, setScHost] = useState("github.com");
  const [scRepoPath, setScRepoPath] = useState("");
  const [scIssueScope, setScIssueScope] = useState("");
  const [scDefaultBranch, setScDefaultBranch] = useState("main");
  const [scSaving, setScSaving] = useState(false);
  const [scStatus, setScStatus] = useState<string | null>(null);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  useEffect(() => {
    let cancelled = false;
    getProjectSourceControl(project.id)
      .then((binding) => {
        if (cancelled) return;
        setSourceControl(binding);
        if (binding) {
          setScProvider(binding.provider);
          setScHost(binding.host);
          setScRepoPath(binding.repoPath);
          setScIssueScope(binding.issueScope);
          setScDefaultBranch(binding.defaultBranch || "main");
        }
      })
      .catch(() => {
        if (!cancelled) setSourceControl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [project.id]);

  const topLevelSessions = useMemo(
    () => sessions.filter((s) => !s.parent_session_id),
    [sessions],
  );
  const childrenByParentId = useMemo(() => {
    const map = new Map<string, Session[]>();
    for (const s of sessions) {
      if (!s.parent_session_id) continue;
      const list = map.get(s.parent_session_id);
      if (list) list.push(s);
      else map.set(s.parent_session_id, [s]);
    }
    return map;
  }, [sessions]);
  const [name, setName] = useState(project.name);
  const [isRenamingTitle, setIsRenamingTitle] = useState(false);
  const [description, setDescription] = useState(project.description);
  const [instructions, setInstructions] = useState(project.instructions);
  const [instructionsSaveState, setInstructionsSaveState] = useState<
    "idle" | "saving" | "saved"
  >("idle");
  const [workingDir, setWorkingDir] = useState(project.working_dir);
  const [defaultAgentId, setDefaultAgentId] = useState<string | null>(
    project.default_agent_connection_id,
  );
  const [defaultConfigOptions, setDefaultConfigOptions] = useState<
    Record<string, string>
  >(() => parseDefaultConfigOptions(project.default_config_options));
  const [permissionPolicy, setPermissionPolicy] = useState<PermissionPolicy>(
    project.permission_policy,
  );
  const [permissionRules, setPermissionRules] = useState<PermissionRule[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServer[]>([]);
  const [enabledMcpIds, setEnabledMcpIds] = useState<string[]>(() =>
    parseMcpServerIds(project.enabled_mcp_server_ids),
  );
  const [memoryProvider, setMemoryProvider] = useState<string>(
    project.memory_provider ?? "",
  );
  const [memoryBankId, setMemoryBankId] = useState<string>(
    project.memory_bank_id ?? "",
  );
  const [secretsAccessMode, setSecretsAccessMode] = useState<string>(
    project.secrets_access_mode ?? "",
  );
  const { t: tSettings } = useTranslation("settings");
  const [defaultUseWorktree, setDefaultUseWorktree] = useState<string>(
    project.default_use_worktree === true
      ? "true"
      : project.default_use_worktree === false
        ? "false"
        : "",
  );
  const [worktreeBaseBranch, setWorktreeBaseBranch] = useState<string>(
    project.worktreeBaseBranch ?? "",
  );
  const [isSavingWorktreeBaseBranch, setIsSavingWorktreeBaseBranch] =
    useState(false);
  const [agentConnections, setAgentConnections] = useState<AgentConnection[]>(
    [],
  );
  const [agentConfigOptions, setAgentConfigOptions] = useState<
    SessionConfigOption[]
  >([]);
  const [isProbingAgent, setIsProbingAgent] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [quickPickerOpen, setQuickPickerOpen] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [showOverflowMenu, setShowOverflowMenu] = useState(false);
  const overflowMenuRef = useRef<HTMLDivElement | null>(null);

  // Skill form
  const [showSkillForm, setShowSkillForm] = useState(false);
  const [skillName, setSkillName] = useState("");
  const [skillContent, setSkillContent] = useState("");
  const [editingSkill, setEditingSkill] = useState<Skill | null>(null);

  useEffect(() => {
    setName(project.name);
    setIsRenamingTitle(false);
    setDescription(project.description);
    setInstructions(project.instructions);
    setInstructionsSaveState("idle");
    setWorkingDir(project.working_dir);
    setDefaultAgentId(project.default_agent_connection_id);
    setDefaultConfigOptions(
      parseDefaultConfigOptions(project.default_config_options),
    );
    setPermissionPolicy(project.permission_policy);
    setEnabledMcpIds(parseMcpServerIds(project.enabled_mcp_server_ids));
    setMemoryProvider(project.memory_provider ?? "");
    setMemoryBankId(project.memory_bank_id ?? "");
    setSecretsAccessMode(project.secrets_access_mode ?? "");
    setDefaultUseWorktree(
      project.default_use_worktree === true
        ? "true"
        : project.default_use_worktree === false
          ? "false"
          : "",
    );
    setWorktreeBaseBranch(project.worktreeBaseBranch ?? "");
    setQuickPickerOpen(false);
    setProjectError(null);
    setShowSkillForm(false);
    setEditingSkill(null);
    setSkillName("");
    setSkillContent("");
    loadSkills();
    loadSessions();
    loadAgents();
    loadPermissionRules();
    listMcpServers()
      .then(setMcpServers)
      .catch(() => setMcpServers([]));
  }, [project.id]);

  useEffect(() => {
    let active = true;
    if (!defaultAgentId) {
      setAgentConfigOptions([]);
      setIsProbingAgent(false);
      setProbeError(null);
      return;
    }

    setIsProbingAgent(true);
    setProbeError(null);
    setAgentConfigOptions([]);
    probeAgentConfigOptions(defaultAgentId, workingDir.trim() || undefined)
      .then((opts) => {
        if (active) setAgentConfigOptions(opts);
      })
      .catch((err) => {
        if (active) {
          setAgentConfigOptions([]);
          setProbeError(String(err));
        }
      })
      .finally(() => {
        if (active) setIsProbingAgent(false);
      });

    return () => {
      active = false;
    };
  }, [defaultAgentId, workingDir]);

  const pickerConfigOptions = useMemo<SessionConfigOption[]>(() => {
    const modelOption = agentConfigOptions.find(isModelOption);
    return agentConfigOptions.map((opt) => {
      const override = defaultConfigOptions[opt.id];
      const currentValue = override || opt.currentValue;
      if (
        opt === modelOption ||
        opt.options.some((choice) => choice.value === "")
      ) {
        return { ...opt, currentValue };
      }
      return {
        ...opt,
        currentValue,
        options: [{ value: "", name: "Default" }, ...opt.options],
      };
    });
  }, [agentConfigOptions, defaultConfigOptions]);

  const hasPickerModelOption = agentConfigOptions.some(isModelOption);

  const pickerTriggerSummary = useMemo(() => {
    const parts: string[] = [];
    for (const opt of agentConfigOptions) {
      if (isModelOption(opt) || isReasoningOption(opt)) continue;
      const override = defaultConfigOptions[opt.id];
      const currentValue = override || opt.currentValue;
      if (!currentValue) continue;
      const choice = opt.options.find((c) => c.value === currentValue);
      parts.push(`${opt.name}: ${choice?.name ?? currentValue}`);
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  }, [agentConfigOptions, defaultConfigOptions]);

  useEffect(() => {
    if (!showOverflowMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        overflowMenuRef.current &&
        !overflowMenuRef.current.contains(e.target as Node)
      ) {
        setShowOverflowMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowOverflowMenu(false);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [showOverflowMenu]);

  const loadAgents = async () => {
    const data = await listAgentConnections();
    setAgentConnections(data);
  };

  const loadPermissionRules = async () => {
    const data = await listPermissionRules(project.id);
    setPermissionRules(data);
  };

  const removePermissionRule = async (id: string) => {
    await deletePermissionRule(id);
    await loadPermissionRules();
  };

  const loadSkills = async () => {
    const data = await listSkillsForProject(project.id);
    setSkills(data);
  };

  const loadSessions = async () => {
    const data = await listSessionsForProject(project.id);
    setSessions(data);
  };

  const persistProjectFields = async (
    overrides: Partial<{
      name: string;
      description: string;
      instructions: string;
      workingDir: string;
      defaultAgentId: string | null;
      defaultConfigOptions: Record<string, string>;
      permissionPolicy: PermissionPolicy;
    }> = {},
  ) => {
    const nextName = (overrides.name ?? name).trim();
    if (!nextName) {
      setProjectError("Project name cannot be empty.");
      return;
    }
    setProjectError(null);
    const nextDesc = (overrides.description ?? description).trim();
    const nextInstructions = overrides.instructions ?? instructions;
    const nextWorkingDir = (overrides.workingDir ?? workingDir).trim();
    const nextAgentId =
      overrides.defaultAgentId !== undefined
        ? overrides.defaultAgentId
        : defaultAgentId;
    const nextConfigOpts =
      overrides.defaultConfigOptions ?? defaultConfigOptions;
    const nextPolicy = overrides.permissionPolicy ?? permissionPolicy;

    try {
      const updated = await updateProject(
        project.id,
        nextName,
        nextDesc,
        nextInstructions,
        nextWorkingDir,
        nextAgentId,
        JSON.stringify(nextConfigOpts),
        nextPolicy,
      );
      onProjectUpdated(updated);
    } catch (err) {
      setProjectError(String(err));
    }
  };

  const handleQuickAgentChange = (agentId: string) => {
    const nextAgentId = agentId || null;
    setDefaultAgentId(nextAgentId);
    setDefaultConfigOptions({});
    void persistProjectFields({
      defaultAgentId: nextAgentId,
      defaultConfigOptions: {},
    });
  };

  const handleQuickConfigOptionChange = (configId: string, value: string) => {
    const nextOpts = { ...defaultConfigOptions };
    if (value) nextOpts[configId] = value;
    else delete nextOpts[configId];
    setDefaultConfigOptions(nextOpts);
    void persistProjectFields({ defaultConfigOptions: nextOpts });
  };

  const commitTitleRename = async () => {
    setIsRenamingTitle(false);
    const trimmed = name.trim();
    if (!trimmed) {
      setName(project.name);
      return;
    }
    if (trimmed !== project.name) {
      await persistProjectFields({ name: trimmed });
    }
  };

  const [showRemoteDirPicker, setShowRemoteDirPicker] = useState(false);

  const handleBrowseWorkingDir = async () => {
    if (!isLocalBackend()) {
      setShowRemoteDirPicker(true);
      return;
    }
    try {
      const picked = await pickDirectory(workingDir);
      if (picked) {
        setWorkingDir(picked);
        await persistProjectFields({ workingDir: picked });
      }
    } catch {
      // ignore cancelled/unsupported pick
    }
  };

  const handleToggleMcpServer = async (serverId: string, checked: boolean) => {
    const nextIds = checked
      ? [...enabledMcpIds, serverId]
      : enabledMcpIds.filter((id) => id !== serverId);
    setEnabledMcpIds(nextIds);
    try {
      const updated = await updateProjectMcpServers(project.id, nextIds);
      onProjectUpdated(updated);
    } catch (err) {
      setProjectError(String(err));
    }
  };

  const handleSaveMemoryOverride = async () => {
    try {
      const updated = await updateProjectMemory(
        project.id,
        memoryProvider.trim() || null,
        memoryProvider === "local" || memoryProvider === "none"
          ? null
          : memoryBankId.trim() || null,
      );
      onProjectUpdated(updated);
    } catch (err) {
      setProjectError(String(err));
    }
  };

  const handleSecretsAccessModeChange = async (nextValue: string) => {
    const mode: SecretsAccessMode | null =
      nextValue === "enabled" || nextValue === "disabled" ? nextValue : null;
    setSecretsAccessMode(nextValue);
    try {
      const updated = await updateProjectSecretsAccess(project.id, mode);
      onProjectUpdated(updated);
    } catch (err) {
      setProjectError(String(err));
    }
  };

  const handleDefaultUseWorktreeChange = async (nextValue: string) => {
    const nextOverride: boolean | null =
      nextValue === "true" ? true : nextValue === "false" ? false : null;
    setDefaultUseWorktree(nextValue);
    try {
      const updated = await updateProjectDefaultWorktree(
        project.id,
        nextOverride,
      );
      onProjectUpdated(updated);
    } catch (err) {
      setProjectError(String(err));
    }
  };

  const handleSaveWorktreeBaseBranch = async (overrideValue?: string) => {
    const raw = overrideValue !== undefined ? overrideValue : worktreeBaseBranch;
    const normalized = raw.trim() || null;
    setIsSavingWorktreeBaseBranch(true);
    setProjectError(null);
    try {
      const updated = await updateProjectWorktreeBaseBranch(
        project.id,
        normalized,
      );
      setWorktreeBaseBranch(updated.worktreeBaseBranch ?? "");
      onProjectUpdated(updated);
    } catch (err) {
      setProjectError(String(err));
    } finally {
      setIsSavingWorktreeBaseBranch(false);
    }
  };

  const saveSkill = async () => {
    if (!skillName.trim() || !skillContent.trim()) return;
    if (editingSkill) {
      await updateSkill(editingSkill.id, skillName, skillContent);
    } else {
      await createSkill(project.id, skillName, skillContent);
    }
    setSkillName("");
    setSkillContent("");
    setEditingSkill(null);
    setShowSkillForm(false);
    await loadSkills();
  };

  const removeSkill = async (id: string) => {
    await deleteSkill(id);
    await loadSkills();
  };

  const startNewSession = async (title = "New chat") => {
    if (creatingLocalSessionRef.current || externalIsCreatingSession) return;
    creatingLocalSessionRef.current = true;
    setIsCreatingLocalSession(true);
    try {
      const session = await createSession(
        project.id,
        title,
        defaultAgentId ?? project.default_agent_connection_id ?? undefined,
      );
      await loadSessions();
      onSessionSelected(session.id);
    } catch (err) {
      console.error("Failed to create session:", err);
      alert("Failed to create session: " + String(err));
    } finally {
      creatingLocalSessionRef.current = false;
      setIsCreatingLocalSession(false);
    }
  };

  const removeSession = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation();
    await deleteSession(id);
    await loadSessions();
    onSessionDeleted?.(id);
  };

  const removeProject = async () => {
    if (!confirm("Delete this project and all its sessions?")) return;
    await deleteProject(project.id);
    onProjectDeleted(project.id);
  };

  return (
    <div className="flex-1 h-full overflow-auto p-3.5 sm:p-6">
      <div className="max-w-[920px] mx-auto space-y-5">
        {projectError && (
          <div className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30">
            {projectError}
          </div>
        )}

        {/* Top Hero Header (Always Live) */}
        <div className="space-y-3">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex flex-1 min-w-0 items-start gap-3">
              <div className="h-10 w-10 rounded-xl bg-primary/15 border border-primary/30 text-primary flex items-center justify-center text-sm font-bold shrink-0">
                {projectInitials(name || project.name)}
              </div>
              <div className="min-w-0 space-y-1">
                {isRenamingTitle ? (
                  <Input
                    aria-label="Project name"
                    autoFocus
                    className="h-8 text-lg font-semibold px-2 w-full max-w-64"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    onBlur={() => void commitTitleRename()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitTitleRename();
                      } else if (e.key === "Escape") {
                        setName(project.name);
                        setIsRenamingTitle(false);
                      }
                    }}
                  />
                ) : (
                  <div className="group flex items-center gap-1.5 min-w-0">
                    <h2
                      onDoubleClick={() => setIsRenamingTitle(true)}
                      className="text-xl font-bold tracking-tight truncate cursor-pointer"
                      title="Click pencil or double-click to rename"
                    >
                      {name}
                    </h2>
                    <button
                      type="button"
                      aria-label="Rename project"
                      title="Rename project"
                      onClick={() => setIsRenamingTitle(true)}
                      className="opacity-70 sm:opacity-60 group-hover:opacity-100 h-8 w-8 sm:h-auto sm:w-auto sm:p-1 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-foreground shrink-0"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}

                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleBrowseWorkingDir()}
                    title="Click to change working directory"
                    className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border border-border/80 bg-card/50 hover:bg-accent text-xs font-mono text-muted-foreground hover:text-foreground transition-colors max-w-full"
                  >
                    <FolderOpen className="h-3 w-3 shrink-0 text-primary" />
                    <span className="truncate">
                      {workingDir || "Set working directory…"}
                    </span>
                  </button>
                  {description && (
                    <span className="min-w-0 truncate text-xs text-muted-foreground">
                      {description}
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                size="sm"
                disabled={isCreatingAnySession}
                onClick={() => void startNewSession()}
              >
                <MessageSquarePlus className="h-3.5 w-3.5" />
                New chat
              </Button>
              {onStartTeamwork && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isCreatingAnySession}
                  onClick={() => onStartTeamwork(project.id)}
                  className="hover:border-violet-500/40 hover:bg-violet-500/5"
                >
                  <Users className="h-3.5 w-3.5 text-violet-400" />
                  Orchestrate Team
                </Button>
              )}
              <div ref={overflowMenuRef} className="relative">
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  aria-label="Project actions"
                  aria-expanded={showOverflowMenu}
                  title="Project actions"
                  onClick={() => setShowOverflowMenu((v) => !v)}
                  className="h-9 w-9 sm:h-8 sm:w-8"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
                {showOverflowMenu && (
                  <div
                    role="menu"
                    aria-label="Project actions menu"
                    className="absolute right-0 top-full mt-1 w-48 rounded-lg border border-border bg-card text-card-foreground shadow-xl p-1 z-50 text-xs"
                  >
                    {onOpenWorkerSync && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowOverflowMenu(false);
                          onOpenWorkerSync(project);
                        }}
                        className="w-full flex items-center gap-2 text-left px-2.5 py-1.5 rounded hover:bg-accent transition-colors"
                      >
                        <Server className="h-3.5 w-3.5" />
                        <span>Sync with Worker</span>
                      </button>
                    )}
                    {onOpenMemory && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowOverflowMenu(false);
                          onOpenMemory(project.id);
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded hover:bg-accent transition-colors"
                      >
                        View Project Memory
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowOverflowMenu(false);
                        void removeProject();
                      }}
                      className="w-full flex items-center gap-2 text-left px-2.5 py-1.5 rounded text-destructive hover:bg-destructive/10 transition-colors"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Delete project</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Live Quick-Config Strip */}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            <div
              data-testid="project-quick-model-picker"
              className="min-w-0 max-w-full"
            >
              <UnifiedModelPicker
                agents={agentConnections}
                selectedAgentId={defaultAgentId ?? ""}
                isConnectingAgent={isProbingAgent && Boolean(defaultAgentId)}
                configOptions={pickerConfigOptions}
                open={quickPickerOpen}
                onOpenChange={setQuickPickerOpen}
                onSelectAgent={handleQuickAgentChange}
                onChangeConfigOption={handleQuickConfigOptionChange}
                onManageAgents={() => onManageAgents?.()}
                hideManageAgents={!onManageAgents}
                align="left"
                emptyAgentLabel="Global default"
                emptyAgentDescription="Uses the global default agent. Select an ACP agent to set a project default and model options."
                emptyModelLabel={hasPickerModelOption ? "Default" : null}
                triggerSummary={pickerTriggerSummary}
              />
            </div>

            <div className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/80 bg-card/50 px-2 py-0.5 text-[11px]">
              <label
                htmlFor="project-quick-permissions"
                className="text-muted-foreground select-none"
              >
                Permissions:
              </label>
              <SearchableConfigSelect
                id="project-quick-permissions"
                ariaLabel="Tool permissions"
                optionName="Tool permissions"
                choices={[
                  { value: "ask", name: "Ask" },
                  { value: "allow_all", name: "Allow all" },
                ]}
                value={permissionPolicy}
                variant="pill"
                onChange={(val) => {
                  const next = val as PermissionPolicy;
                  setPermissionPolicy(next);
                  void persistProjectFields({ permissionPolicy: next });
                }}
              />
            </div>

            {probeError && !isProbingAgent && (
              <span
                role="alert"
                data-testid="project-quick-probe-error"
                title={probeError}
                className="min-w-0 max-w-full sm:max-w-[280px] truncate text-[11px] text-warning"
              >
                {probeError}
              </span>
            )}
          </div>
        </div>

        {/* Workspace Hub Sub-Tabs */}
        <div
          role="tablist"
          aria-label="Project sections"
          data-testid="project-detail-tab-strip"
          ref={tabStripRef}
          className={cn(
            "flex items-center gap-1 border-b border-border overflow-x-auto no-scrollbar",
            tabStripOverflow && "helix-scroll-mask-fade-right",
          )}
        >
          {[
            {
              id: "sessions" as const,
              label: `Sessions (${topLevelSessions.length})`,
            },
            {
              id: "tasks" as const,
              label: "Task Queue",
            },
            {
              id: "pull_requests" as const,
              label: "Pull Requests",
            },
            {
              id: "issues" as const,
              label: sourceControl?.provider === "azure_devops" ? "Work Items" : "Issues",
            },
            {
              id: "instructions" as const,
              label: `Instructions & Skills (${skills.length})`,
            },
            { id: "config" as const, label: "Configuration" },
          ].map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  "px-3.5 py-2.5 sm:py-2 text-xs font-medium border-b-2 -mb-px transition-colors cursor-pointer whitespace-nowrap shrink-0",
                  selected
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Tab 1: Sessions */}
        {activeTab === "sessions" && (
          <div className="space-y-3">
            {topLevelSessions.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border/80 bg-card/30 p-6 text-center space-y-4">
                <div className="space-y-1">
                  <p className="text-sm font-medium text-foreground">
                    No sessions in this project yet
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Start a chat or kick off a multi-agent team with one of
                    these quick-start prompts.
                  </p>
                </div>
                <div className="flex flex-wrap justify-center gap-2">
                  {getQuickStartPrompts({
                    name,
                    description,
                    instructions,
                  }).map((prompt) => {
                    const isMultiAgent = prompt
                      .toLowerCase()
                      .includes("multi-agent");
                    return (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => {
                          if (isMultiAgent && onStartTeamwork) {
                            onStartTeamwork(project.id, prompt);
                          } else {
                            void startNewSession(prompt);
                          }
                        }}
                        className={cn(
                          "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs transition-colors focus-visible:outline-none focus-visible:ring-2",
                          isMultiAgent
                            ? "border-violet-500/30 bg-violet-500/5 text-foreground hover:bg-violet-500/10 focus-visible:ring-violet-500/50"
                            : "border-border/80 bg-card/60 hover:bg-accent text-foreground focus-visible:ring-primary/50",
                        )}
                      >
                        {isMultiAgent ? (
                          <Users className="h-3 w-3 text-violet-400" />
                        ) : (
                          <Sparkles className="h-3 w-3 text-primary" />
                        )}
                        <span>{prompt}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {topLevelSessions.map((s) => {
                  const childRunCount =
                    childrenByParentId.get(s.id)?.length ?? 0;
                  return (
                  <div
                    key={s.id}
                    onClick={() => onSessionSelected(s.id)}
                    className="group flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border border-border/70 bg-card/40 hover:bg-card/80 hover:border-border transition-colors cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-foreground truncate">
                        {s.title}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span>{new Date(s.created_at).toLocaleString()}</span>
                        {childRunCount > 0 && (
                          <span
                            title="Child agent runs are nested under this session"
                            className="inline-flex items-center gap-1 px-1.5 py-px rounded-full border border-violet-500/30 bg-violet-500/10 text-violet-300 text-[10px] font-medium"
                          >
                            <Users className="h-2.5 w-2.5" />
                            {childRunCount} agent{" "}
                            {childRunCount === 1 ? "run" : "runs"}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {onSessionTiled && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSessionTiled(s);
                          }}
                          title="Open in side-by-side tile"
                          aria-label={`Tile ${s.title}`}
                          className="hidden md:inline-flex p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground opacity-60 group-hover:opacity-100"
                        >
                          <Columns2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={(e) => void removeSession(e, s.id)}
                        title="Delete session"
                        aria-label={`Delete ${s.title}`}
                        className="h-8 w-8 sm:h-auto sm:w-auto sm:p-1.5 inline-flex items-center justify-center rounded hover:bg-destructive/15 text-muted-foreground hover:text-destructive opacity-80 sm:opacity-60 sm:group-hover:opacity-100"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );})}
              </div>
            )}
          </div>
        )}

        {/* Tab 2: Instructions & Skills */}
        {activeTab === "instructions" && (
          <div className="space-y-6">
            <section className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <label
                    htmlFor="project-system-instructions"
                    className="block text-sm font-semibold text-foreground select-none"
                  >
                    System Instructions
                  </label>
                  <p className="text-xs text-muted-foreground">
                    Automatically prepended as workspace context for every chat
                    in this project. Auto-saves when you leave the field.
                  </p>
                </div>
                {instructionsSaveState !== "idle" && (
                  <span className="text-[11px] text-muted-foreground">
                    {instructionsSaveState === "saving" ? "Saving…" : "Saved"}
                  </span>
                )}
              </div>
              <textarea
                id="project-system-instructions"
                rows={4}
                placeholder="Project system instructions..."
                value={instructions}
                onChange={(e) => {
                  setInstructions(e.target.value);
                  setInstructionsSaveState("idle");
                }}
                onBlur={async () => {
                  if (instructions === project.instructions) return;
                  setInstructionsSaveState("saving");
                  await persistProjectFields({ instructions });
                  setInstructionsSaveState("saved");
                }}
                className="w-full px-3 py-2 rounded-lg border border-border bg-card/40 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
              />
            </section>

            <section>
              <AgentSkillsPanel
                mode="project"
                projectId={project.id}
                workingDir={workingDir}
              />
            </section>

            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">
                    Reusable Skills
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Prompt fragments injected into sessions for this project.
                  </p>
                </div>
                {!showSkillForm && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setEditingSkill(null);
                      setSkillName("");
                      setSkillContent("");
                      setShowSkillForm(true);
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add skill
                  </Button>
                )}
              </div>

              {showSkillForm && (
                <div className="rounded-xl border border-border bg-card/50 p-4 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold">
                      {editingSkill ? "Edit skill" : "New skill"}
                    </span>
                    <button
                      type="button"
                      aria-label="Close skill form"
                      onClick={() => {
                        setShowSkillForm(false);
                        setEditingSkill(null);
                        setSkillName("");
                        setSkillContent("");
                      }}
                      className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <Input
                    placeholder="New skill name"
                    value={skillName}
                    onChange={(e) => setSkillName(e.target.value)}
                  />
                  <textarea
                    rows={3}
                    placeholder="Skill content / prompt fragment"
                    value={skillContent}
                    onChange={(e) => setSkillContent(e.target.value)}
                    className="w-full px-3 py-2 rounded-md border border-input bg-background text-sm focus:outline-none focus:ring-2 focus:ring-ring"
                  />
                  <div className="flex gap-2">
                    <Button size="sm" onClick={() => void saveSkill()}>
                      {editingSkill ? "Update skill" : "Save skill"}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setShowSkillForm(false);
                        setEditingSkill(null);
                        setSkillName("");
                        setSkillContent("");
                      }}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              )}

              {skills.length === 0 && !showSkillForm ? (
                <p className="text-xs text-muted-foreground py-4 px-4 rounded-xl border border-dashed border-border/70 text-center">
                  No skills yet. Click &ldquo;Add skill&rdquo; to save reusable
                  prompts.
                </p>
              ) : (
                <div className="space-y-2">
                  {skills.map((sk) => (
                    <div
                      key={sk.id}
                      className="rounded-xl border border-border/70 bg-card/40 p-3.5 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-sm">{sk.name}</span>
                        <div className="flex items-center gap-2 text-xs">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingSkill(sk);
                              setSkillName(sk.name);
                              setSkillContent(sk.content);
                              setShowSkillForm(true);
                            }}
                            className="text-primary hover:underline"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => void removeSkill(sk.id)}
                            className="text-destructive hover:underline"
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                      <p className="text-xs text-muted-foreground whitespace-pre-wrap">
                        {sk.content}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {/* Tab: Pull Requests */}
        {activeTab === "pull_requests" && (
          <PullRequestsPanel
            projectId={project.id}
            projectName={project.name}
            projectWorkingDir={project.working_dir}
            binding={sourceControl}
            onBindingUpdated={(saved) => setSourceControl(saved)}
            onOpenSettings={onOpenSourceControlSettings}
            onSessionCreated={(sid) => onSessionSelected(sid)}
            onOpenPullRequestTab={
              onOpenPullRequestTab
                ? (pr) => onOpenPullRequestTab(pr, sourceControl?.repoPath)
                : undefined
            }
          />
        )}

        {/* Tab: Unattended Task Queue */}
        {activeTab === "tasks" && (
          <TaskQueueBoard
            project={project}
            sourceControl={sourceControl}
            onOpenSession={onSessionSelected}
            onOpenPullRequestTab={onOpenPullRequestTab}
            onSendToPlanner={onSendToPlanner}
          />
        )}

        {/* Tab: Issues / Work Items */}
        {activeTab === "issues" && (
          <IssuesPanel
            projectId={project.id}
            projectName={project.name}
            binding={sourceControl}
            onOpenSettings={onOpenSourceControlSettings}
            onSessionCreated={(sid) => onSessionSelected(sid)}
            onTaskQueued={() => setActiveTab("tasks")}
            onSendToPlanner={onSendToPlanner}
            onOpenIssueTab={
              onOpenIssueTab
                ? (issue) => onOpenIssueTab(issue, sourceControl?.issueScope)
                : undefined
            }
            onOpenLinkedPr={
              onOpenPullRequestTab
                ? (pr, issue) =>
                    onOpenPullRequestTab(
                      {
                        provider: issue.provider,
                        number: pr.number,
                        title: pr.title || `PR #${pr.number}`,
                        url: pr.url,
                        state: pr.state || "open",
                        isDraft: false,
                        headBranch: "",
                        baseBranch: "",
                        labels: [],
                        createdAt: issue.createdAt,
                        updatedAt: issue.updatedAt,
                      },
                      sourceControl?.repoPath,
                    )
                : undefined
            }
          />
        )}

        {/* Tab 3: Configuration */}
        {activeTab === "config" && (
          <div className="divide-y divide-border/60">
              <DevinProjectConfigCard
                projectId={project.id}
                agents={agentConnections}
              />
              <div className="space-y-2.5 py-4 first:pt-0">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-muted-foreground">
                      Source Control (GitHub / Azure DevOps)
                    </div>
                    <p className="text-[11px] text-muted-foreground/80">
                      Auto-detected from git remote, or override manually for Pull Requests &amp; Issues.
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={async () => {
                        setScStatus(null);
                        try {
                          const det = await detectProjectSourceControl(project.id);
                          if (det) {
                            setScProvider(det.provider);
                            setScHost(det.host);
                            setScRepoPath(det.repoPath);
                            setScIssueScope(det.issueScope);
                            setScDefaultBranch(det.defaultBranch || "main");
                            setScStatus(`Detected ${det.provider} (${det.repoPath})`);
                          } else {
                            setScStatus("No GitHub or Azure DevOps git remote detected.");
                          }
                        } catch (err) {
                          setScStatus(String(err));
                        }
                      }}
                    >
                      Detect Remote
                    </Button>
                    {sourceControl && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          await deleteProjectSourceControl(project.id);
                          setSourceControl(null);
                          setScRepoPath("");
                          setScIssueScope("");
                          setScStatus("Cleared binding.");
                        }}
                      >
                        Reset
                      </Button>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <SearchableConfigSelect
                    ariaLabel="Source control provider"
                    optionName="Provider"
                    value={scProvider}
                    onChange={(next) => {
                      setScProvider(next);
                      if (next === "github" && (scHost === "dev.azure.com" || scHost === "gitlab.com")) {
                        setScHost("github.com");
                      }
                      if (next === "gitlab" && (scHost === "github.com" || scHost === "dev.azure.com")) {
                        setScHost("gitlab.com");
                      }
                      if (next === "azure_devops" && (scHost === "github.com" || scHost === "gitlab.com")) {
                        setScHost("dev.azure.com");
                      }
                    }}
                    variant="form"
                    triggerClassName="h-8 text-xs"
                    choices={[
                      { value: "github", name: "GitHub" },
                      { value: "gitlab", name: "GitLab" },
                      { value: "azure_devops", name: "Azure DevOps" },
                    ]}
                  />
                  <Input
                    aria-label="Source control host"
                    placeholder={
                      scProvider === "github"
                        ? "github.com"
                        : scProvider === "gitlab"
                          ? "gitlab.com"
                          : "dev.azure.com"
                    }
                    value={scHost}
                    onChange={(e) => setScHost(e.target.value)}
                    className="h-8 text-xs font-mono"
                  />
                  <Input
                    aria-label="Repository path"
                    placeholder={
                      scProvider === "github"
                        ? "owner/repo"
                        : scProvider === "gitlab"
                          ? "group/subgroup/repo"
                          : "org/project/repo"
                    }
                    value={scRepoPath}
                    onChange={(e) => {
                      setScRepoPath(e.target.value);
                      if (scProvider === "github" || scProvider === "gitlab") {
                        setScIssueScope(e.target.value);
                      }
                    }}
                    className="h-8 text-xs font-mono"
                  />
                  <Input
                    aria-label="Issue scope"
                    placeholder={scProvider === "github" ? "owner/repo" : "org/project"}
                    value={scIssueScope}
                    onChange={(e) => setScIssueScope(e.target.value)}
                    className="h-8 text-xs font-mono"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    aria-label="Default base branch"
                    placeholder="Default branch (main)"
                    value={scDefaultBranch}
                    onChange={(e) => setScDefaultBranch(e.target.value)}
                    className="h-8 text-xs font-mono max-w-[180px]"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={scSaving || !scHost.trim() || !scRepoPath.trim()}
                    onClick={async () => {
                      setScSaving(true);
                      setScStatus(null);
                      try {
                        const saved = await updateProjectSourceControl(
                          project.id,
                          scProvider,
                          scHost.trim(),
                          scRepoPath.trim(),
                          (scIssueScope.trim() || scRepoPath.trim()),
                          scDefaultBranch.trim() || "main",
                          true,
                        );
                        setSourceControl(saved);
                        setScStatus("Saved repository binding.");
                      } catch (err) {
                        setScStatus(String(err));
                      } finally {
                        setScSaving(false);
                      }
                    }}
                  >
                    Save Repository
                  </Button>
                  {scStatus && (
                    <span className="text-[11px] text-muted-foreground">{scStatus}</span>
                  )}
                </div>
              </div>
              <div className="space-y-1.5 py-4 first:pt-0">
                <label
                  htmlFor="project-config-description"
                  className="block text-xs font-medium text-muted-foreground select-none"
                >
                  Description
                </label>
                <div className="flex gap-2">
                  <Input
                    id="project-config-description"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Project description"
                    className="flex-1"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void persistProjectFields({ description })}
                  >
                    Save
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5 py-4">
                <label
                  htmlFor="project-config-workdir"
                  className="block text-xs font-medium text-muted-foreground select-none"
                >
                  Working directory
                </label>
                <div className="flex flex-wrap sm:flex-nowrap gap-2">
                  <Input
                    id="project-config-workdir"
                    className="font-mono text-xs flex-1 min-w-0"
                    value={workingDir}
                    onChange={(e) => setWorkingDir(e.target.value)}
                    placeholder="C:\path\to\workspace"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label="Browse working directory"
                    onClick={() => void handleBrowseWorkingDir()}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    Browse
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void persistProjectFields({ workingDir })}
                  >
                    Apply
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5 py-4">
                <label
                  htmlFor="project-default-use-worktree"
                  className="block text-xs font-medium text-muted-foreground select-none"
                >
                  Default Git Worktree for New Chats
                </label>
                <p className="text-[11px] text-muted-foreground/80">
                  Override the global default for isolating new chats in a Git worktree.
                </p>
                <div className="w-full sm:max-w-[280px]">
                  <SearchableConfigSelect
                    id="project-default-use-worktree"
                    ariaLabel="Default Git Worktree for New Chats"
                    optionName="Default Git Worktree"
                    choices={[
                      { value: "true", name: "Always use Git worktree" },
                      { value: "false", name: "Never use Git worktree" },
                    ]}
                    value={defaultUseWorktree}
                    emptyOptionLabel="Use global default"
                    variant="form"
                    onChange={(val) => void handleDefaultUseWorktreeChange(val)}
                  />
                </div>
              </div>

              <div className="space-y-1.5 py-4">
                <label
                  htmlFor="project-worktree-base-branch"
                  className="block text-xs font-medium text-muted-foreground select-none"
                >
                  {tSettings("worktrees.baseBranchLabel")}
                </label>
                <p className="text-[11px] text-muted-foreground/80">
                  {tSettings("worktrees.baseBranchDescription")}
                </p>
                <div className="flex flex-wrap sm:flex-nowrap gap-2 max-w-md">
                  <Input
                    id="project-worktree-base-branch"
                    className="font-mono text-xs flex-1 min-w-0"
                    value={worktreeBaseBranch}
                    onChange={(e) => setWorktreeBaseBranch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleSaveWorktreeBaseBranch();
                      }
                    }}
                    placeholder={tSettings("worktrees.baseBranchPlaceholder")}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={isSavingWorktreeBaseBranch}
                    onClick={() => void handleSaveWorktreeBaseBranch()}
                  >
                    {tSettings("worktrees.baseBranchSave")}
                  </Button>
                  {(worktreeBaseBranch.trim().length > 0 ||
                    Boolean(project.worktreeBaseBranch)) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={isSavingWorktreeBaseBranch}
                      onClick={() => void handleSaveWorktreeBaseBranch("")}
                    >
                      {tSettings("worktrees.baseBranchClear")}
                    </Button>
                  )}
                </div>
              </div>

              {mcpServers.length > 0 && (
                <div className="space-y-1.5 py-4">
                  <label className="block text-xs font-medium text-muted-foreground select-none">
                    Project MCP Servers
                  </label>
                  <div className="flex flex-wrap gap-2">
                    {mcpServers.map((srv) => {
                      const checked = enabledMcpIds.includes(srv.id);
                      return (
                        <label
                          key={srv.id}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-border bg-background/70 text-xs cursor-pointer select-none"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              void handleToggleMcpServer(
                                srv.id,
                                e.target.checked,
                              )
                            }
                          />
                          <span>{srv.name}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="space-y-2 py-4">
                <label className="block text-xs font-medium text-muted-foreground select-none">
                  Project Memory Override
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-2 items-end">
                  <div className="space-y-1">
                    <label
                      htmlFor="project-memory-provider"
                      className="block text-[11px] text-muted-foreground select-none"
                    >
                      Provider
                    </label>
                    <SearchableConfigSelect
                      id="project-memory-provider"
                      ariaLabel="Project memory provider"
                      optionName="Memory provider"
                      choices={[
                        { value: "local", name: "Local SQLite" },
                        { value: "hindsight", name: "Hindsight" },
                        { value: "none", name: "Disabled" },
                      ]}
                      value={memoryProvider}
                      emptyOptionLabel="Use global setting"
                      variant="form"
                      onChange={setMemoryProvider}
                    />
                  </div>
                  {memoryProvider !== "local" && memoryProvider !== "none" && (
                    <div className="space-y-1">
                      <label
                        htmlFor="project-memory-bank"
                        className="block text-[11px] text-muted-foreground select-none"
                      >
                        Hindsight Bank ID
                      </label>
                      <Input
                        id="project-memory-bank"
                        aria-label="Project memory bank ID"
                        placeholder="Optional bank ID"
                        value={memoryBankId}
                        onChange={(e) => setMemoryBankId(e.target.value)}
                      />
                    </div>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => void handleSaveMemoryOverride()}
                  >
                    Save memory
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5 py-4">
                <label
                  htmlFor="project-secrets-access-mode"
                  className="block text-xs font-medium text-muted-foreground select-none"
                >
                  Project Secrets Access Override
                </label>
                <p className="text-[11px] text-muted-foreground/80">
                  Override the global Agent Secret Access setting for sessions in this project.
                </p>
                <select
                  id="project-secrets-access-mode"
                  aria-label="Project secrets access override"
                  value={secretsAccessMode}
                  onChange={(e) =>
                    void handleSecretsAccessModeChange(e.target.value)
                  }
                  className="h-8 w-full sm:w-auto sm:min-w-[240px] rounded-md border border-input bg-background px-2 text-xs text-foreground"
                >
                  <option value="">Use global setting</option>
                  <option value="enabled">Enabled for this project</option>
                  <option value="disabled">Disabled for this project</option>
                </select>
              </div>

            {permissionRules.length > 0 && (
              <div className="space-y-2 py-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Saved tool approvals
                </h3>
                <div className="flex flex-wrap gap-2">
                  {permissionRules.map((rule) => (
                    <Badge
                      key={rule.id}
                      variant="secondary"
                      className="gap-1.5"
                    >
                      <span className="font-mono">{rule.tool_name}</span>
                      <button
                        type="button"
                        aria-label={`Remove rule ${rule.tool_name}`}
                        onClick={() => void removePermissionRule(rule.id)}
                        className="text-muted-foreground hover:text-destructive"
                      >
                        ×
                      </button>
                    </Badge>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
      {showRemoteDirPicker && (
        <RemotePathPickerModal
          mode="directory"
          initialPath={workingDir}
          title="Select Project Working Directory"
          onSelect={(picked) => {
            setShowRemoteDirPicker(false);
            setWorkingDir(picked);
            void persistProjectFields({ workingDir: picked });
          }}
          onClose={() => setShowRemoteDirPicker(false)}
        />
      )}
    </div>
  );
}
