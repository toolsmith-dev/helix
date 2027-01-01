import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  ArrowUpRight,
  ClipboardList,
  Compass,
  FileEdit,
  FileText,
  Flame,
  FolderGit2,
  Loader2,
  MessageSquarePlus,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  AgentSkill,
  ChatMacro,
  ConfigOptionChoice,
  Message,
  Project,
  PromptAttachment,
  Session,
  SessionConfigOption,
} from "../../types";
import type {
  CaptainPlanPrefill,
  CaptainPlanPrefillMode,
} from "../../utils/plannerHandoff";
import {
  createSession,
  deleteSession,
  getVoiceStatus,
  listAgentConnections,
  listAgentSkills,
  listChatMacros,
  listProjectWorkspaceFiles,
  listSessionWorkspaceFiles,
  probeAgentConfigOptions,
  setSessionConfigOption,
} from "../../api";
import { backendListen, isTauriEnv } from "../../backend";
import { cn } from "../../lib/utils";
import { processFilesToAttachments } from "../../utils/attachments";
import { extractDroppedFiles, hasDraggedFiles } from "../../utils/fileDrop";
import { hasBrowserMicrophoneSupport } from "../../utils/voiceRecorder";
import { clearCachedSessionMessages } from "../../utils/sessionMessagesCache";
import {
  composeMessageWithMacros,
  filterChatMacros,
  findActiveMacroToken,
  stripActiveMacroToken,
} from "../../utils/chatMacros";
import {
  filterAgentSkills,
  findActiveSkillToken,
  resolveSkillInvocation,
  stripActiveSkillToken,
} from "../../utils/chatSkills";
import {
  buildSlashCommands,
  findActiveSlashToken,
  parseSlashArgAutocomplete,
  resolveAgentSlashCommandInvocation,
  stripActiveSlashToken,
  type SlashCommandItem,
} from "../../utils/slashCommands";
import { AGENT_SKILLS_CHANGED_EVENT } from "../AgentSkillsPanel";
import { CHAT_MACROS_CHANGED_EVENT } from "../ChatMacrosSettingsPanel";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";
import SessionComposer from "../SessionComposer";
import type { VoiceInputHandle, VoiceInputState } from "../VoiceInputButton";

export type PlanningStarterMode = "grill_me" | "draft_spec" | "freeform";

function resolvePrefillStarterMode(
  mode?: CaptainPlanPrefillMode,
): PlanningStarterMode {
  if (mode === "grill_me") return "grill_me";
  if (mode === "freeform") return "freeform";
  return "draft_spec";
}

export interface PlanningStarterModeMeta {
  id: PlanningStarterMode;
  label: string;
  description: string;
  placeholder: string;
  titlePrefix: string;
}

export const PLANNING_STARTER_MODES: PlanningStarterModeMeta[] = [
  {
    id: "grill_me",
    label: "Grill Me",
    description:
      "Relentless Q&A interview to stress-test your idea and lock down every decision before building.",
    placeholder:
      "Describe the feature, refactor, or problem you want stress-tested...",
    titlePrefix: "Grill Me",
  },
  {
    id: "draft_spec",
    label: "Draft Spec / Plan",
    description:
      "Explore the codebase (read-only) and collaborate on a concrete implementation plan.",
    placeholder:
      "Describe what you want to plan or specify (e.g. architecture, API, UI flow)...",
    titlePrefix: "Spec",
  },
  {
    id: "freeform",
    label: "Freeform Brainstorm",
    description:
      "Open planning scratchpad for ideas, architecture, or exploration.",
    placeholder:
      "Jot down an idea, question, or area of the codebase to explore...",
    titlePrefix: "Brainstorm",
  },
];

export function derivePlanTitle(
  topic: string,
  mode: PlanningStarterMode,
): string {
  const cleaned = topic
    .replace(/\s+/g, " ")
    .replace(/^#+\s*/, "")
    .trim();
  const modeMeta =
    PLANNING_STARTER_MODES.find((m) => m.id === mode) ??
    PLANNING_STARTER_MODES[0];
  if (!cleaned) {
    return `${modeMeta.titlePrefix} Draft`;
  }
  const maxLen = 54;
  const snippet =
    cleaned.length > maxLen
      ? `${cleaned.slice(0, maxLen - 1).trimEnd()}…`
      : cleaned;
  return `${modeMeta.titlePrefix}: ${snippet}`;
}

export function buildPlanningStarterPrompt(opts: { topic: string }): string {
  // Planning instructions are injected server-side as hidden system context on
  // the first turn, so the visible user message is exactly the topic.
  return opts.topic.trim();
}

const PLACEHOLDER_ASSISTANT_PREFIX =
  "Select an ACP agent from the dropdown to get a real response.";

export function extractLatestSubstantiveAssistantMessage(
  messages: Message[],
): Message | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant") continue;
    if (msg.visibility === "internal") continue;
    const content = (msg.content ?? "").trim();
    if (!content) continue;
    if (content === PLACEHOLDER_ASSISTANT_PREFIX) continue;
    return msg;
  }
  return null;
}

export function buildCaptainPlanHandoffPrompt(opts: {
  planTitle: string;
  projectName?: string | null;
  planContent: string;
}): string {
  const lines = [`## Plan Handoff: ${opts.planTitle.trim() || "Planning Draft"}`];
  if (opts.projectName) {
    lines.push(`**Target Project:** ${opts.projectName}`);
  }
  lines.push(
    "",
    opts.planContent.trim(),
    "",
    "---",
    "Please execute this plan or break it down into workstreams as appropriate.",
  );
  return lines.join("\n");
}

function isPrimaryPlanningConfigOption(opt: SessionConfigOption): boolean {
  const cat = (opt.category ?? "").toLowerCase();
  const id = opt.id.toLowerCase();
  const name = opt.name.toLowerCase();
  return (
    cat === "model" ||
    id === "model" ||
    id === "devin_version" ||
    name === "model" ||
    cat === "thought_level" ||
    cat === "reasoning" ||
    id === "thought_level" ||
    id === "thinking" ||
    id === "reasoning" ||
    id === "reasoning_effort" ||
    id === "effort" ||
    name.includes("thinking") ||
    name.includes("reasoning")
  );
}

export interface PlanningSessionRenderProps {
  session: Session;
  projectName?: string;
  initialAutoSendPrompt: {
    token: string;
    text: string;
    attachments?: PromptAttachment[];
  } | null;
  onConsumeInitialAutoSendPrompt: () => void;
  onMessagesChange: (messages: Message[]) => void;
  onSessionUpdated: (updated: Session) => void;
}

export interface CaptainPlanDrawerProps {
  captainSession: Session;
  plans: Session[];
  loading?: boolean;
  projects?: Project[];
  currentProjectName?: string;
  agents?: AgentConnection[];
  defaultAgentId?: string | null;
  configOptions?: SessionConfigOption[];
  voiceSupported?: boolean;
  voiceLiveStreaming?: boolean;
  onOpenAgents?: () => void;
  onPlansChange: (nextPlans: Session[]) => void;
  onSendToCaptain: (handoffText: string) => void;
  onInsertIntoComposer: (handoffText: string) => void;
  onClose: () => void;
  prefill?: CaptainPlanPrefill | null;
  onPrefillConsumed?: () => void;
  renderPlanningSession?: (props: PlanningSessionRenderProps) => React.ReactNode;
}

export default function CaptainPlanDrawer({
  captainSession,
  plans,
  loading = false,
  projects = [],
  currentProjectName,
  agents,
  defaultAgentId = null,
  configOptions = [],
  voiceSupported,
  voiceLiveStreaming = false,
  onOpenAgents,
  onPlansChange,
  onSendToCaptain,
  onInsertIntoComposer,
  onClose,
  prefill = null,
  onPrefillConsumed,
  renderPlanningSession,
}: CaptainPlanDrawerProps) {
  const { t } = useTranslation("captain");
  const isWorkspaceCaptain = !captainSession.project_id;
  const [activePlanId, setActivePlanId] = useState<string | null>(
    () => plans[0]?.id ?? null,
  );
  const [showNewPlanView, setShowNewPlanView] = useState<boolean>(
    () => plans.length === 0,
  );
  const [selectedMode, setSelectedMode] =
    useState<PlanningStarterMode>("grill_me");
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    () => captainSession.project_id ?? "",
  );

  // Composer draft state (shared SessionComposer)
  const [topic, setTopic] = useState("");
  const [topicCursor, setTopicCursor] = useState(0);
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  // ACP agent & config options (model, thought_level/reasoning effort, etc.)
  const [loadedAgents, setLoadedAgents] = useState<AgentConnection[]>([]);
  const effectiveAgents = agents ?? loadedAgents;
  const [manualAgentId, setManualAgentId] = useState<string | null>(null);
  const [probedConfigOptions, setProbedConfigOptions] = useState<
    SessionConfigOption[]
  >([]);
  const [isProbingConfigOptions, setIsProbingConfigOptions] = useState(false);
  const [configOverrides, setConfigOverrides] = useState<
    Record<string, string>
  >({});
  const [modelPickerOpen, setModelPickerOpen] = useState(false);

  // Skills ($), Macros (!), Workspace Files (@), Slash Commands (/)
  const [chatMacros, setChatMacros] = useState<ChatMacro[]>([]);
  const [attachedMacros, setAttachedMacros] = useState<ChatMacro[]>([]);
  const [macroDismissed, setMacroDismissed] = useState(false);
  const [selectedMacroIndex, setSelectedMacroIndex] = useState(0);
  const macroItemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [agentSkills, setAgentSkills] = useState<AgentSkill[]>([]);
  const [attachedSkill, setAttachedSkill] = useState<AgentSkill | null>(null);
  const [skillDismissed, setSkillDismissed] = useState(false);
  const [selectedSkillIndex, setSelectedSkillIndex] = useState(0);
  const skillItemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [attachedSlashCommand, setAttachedSlashCommand] =
    useState<SlashCommandItem | null>(null);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [fileResults, setFileResults] = useState<string[]>([]);
  const [fileSearchFilter, setFileSearchFilter] = useState("");
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [selectedFileIndex, setSelectedFileIndex] = useState(0);
  const fileItemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Voice dictation state
  const [detectedVoiceSupported, setDetectedVoiceSupported] = useState<boolean>(
    () => isTauriEnv(),
  );
  const effectiveVoiceSupported =
    typeof voiceSupported === "boolean"
      ? voiceSupported
      : detectedVoiceSupported;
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
  const [voiceNotice, setVoiceNotice] = useState<{
    kind: "info" | "error";
    text: string;
  } | null>(null);

  const [creating, setCreating] = useState(false);
  const [deletingPlanId, setDeletingPlanId] = useState<string | null>(null);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [messagesByPlanId, setMessagesByPlanId] = useState<
    Record<string, Message[]>
  >({});
  const [pendingAutoSend, setPendingAutoSend] = useState<{
    sessionId: string;
    token: string;
    text: string;
    attachments?: PromptAttachment[];
  } | null>(null);

  const composerMenuRef = useRef<HTMLDivElement | null>(null);
  const topicInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastAppliedPrefillIdRef = useRef<string | null>(null);
  const prevCaptainSessionIdRef = useRef<string>(captainSession.id);
  const plansRef = useRef<Session[]>(plans);
  plansRef.current = plans;
  const onPlansChangeRef = useRef(onPlansChange);
  onPlansChangeRef.current = onPlansChange;

  // Keep saved plans list & active plan header in sync when backend auto-generates
  // or updates a planning session title (emits `session-updated`).
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void backendListen<Session>("session-updated", ({ payload }) => {
      if (cancelled || !payload?.id) return;
      const currentPlans = plansRef.current;
      const idx = currentPlans.findIndex((p) => p.id === payload.id);
      if (idx === -1) return;
      const existing = currentPlans[idx];
      if (
        existing.title === payload.title &&
        existing.updated_at === payload.updated_at &&
        existing.agent_connection_id === payload.agent_connection_id &&
        existing.project_id === payload.project_id
      ) {
        return;
      }
      const nextPlans = currentPlans.map((p) =>
        p.id === payload.id ? { ...p, ...payload } : p,
      );
      onPlansChangeRef.current(nextPlans);
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (unlisten) {
        try {
          unlisten();
        } catch {
          // ignore cleanup errors
        }
      }
    };
  }, []);

  // Sync activePlanId if plans list updates externally (e.g. initial load finishes)
  useEffect(() => {
    if (plans.length === 0) {
      setActivePlanId(null);
      setShowNewPlanView(true);
      return;
    }
    if (activePlanId && !plans.some((p) => p.id === activePlanId)) {
      setActivePlanId(plans[0].id);
    } else if (!activePlanId && !showNewPlanView) {
      setActivePlanId(plans[0].id);
    }
  }, [plans, activePlanId, showNewPlanView]);

  // Reset default project & manual agent/config selections when switching Captain sessions
  useEffect(() => {
    if (prevCaptainSessionIdRef.current !== captainSession.id) {
      prevCaptainSessionIdRef.current = captainSession.id;
      setSelectedProjectId(captainSession.project_id ?? "");
      setManualAgentId(null);
      setConfigOverrides({});
    }
  }, [captainSession.id, captainSession.project_id]);

  // Fallback load of ACP agents when not passed via prop
  useEffect(() => {
    if (agents !== undefined) return;
    let cancelled = false;
    void listAgentConnections()
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) {
          setLoadedAgents(rows);
        }
      })
      .catch(() => {
        if (!cancelled) setLoadedAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [agents]);

  // Auto-detect remote voice support when voiceSupported prop is not explicitly provided
  useEffect(() => {
    if (typeof voiceSupported === "boolean") return;
    if (isTauriEnv()) {
      setDetectedVoiceSupported(true);
      return;
    }
    if (!hasBrowserMicrophoneSupport()) {
      setDetectedVoiceSupported(false);
      return;
    }
    let active = true;
    void getVoiceStatus()
      .then((status) => {
        if (!active) return;
        setDetectedVoiceSupported(Boolean(status && status.modelId));
      })
      .catch(() => {
        if (!active) return;
        setDetectedVoiceSupported(false);
      });
    return () => {
      active = false;
    };
  }, [voiceSupported]);

  // Auto-dismiss transient voice notices
  useEffect(() => {
    if (!voiceNotice) return;
    const timer = window.setTimeout(() => setVoiceNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [voiceNotice]);

  // Clear drag highlight if drag ends outside the drawer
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

  // Apply external prefill payload (e.g. "Send to Planner" from Issues or Task Queue)
  useEffect(() => {
    if (!prefill) return;
    if (lastAppliedPrefillIdRef.current === prefill.requestId) return;
    lastAppliedPrefillIdRef.current = prefill.requestId;
    setDrawerError(null);
    setShowNewPlanView(true);
    setSelectedMode(resolvePrefillStarterMode(prefill.starterMode ?? "spec"));
    setTopic(prefill.topic);
    setTopicCursor(prefill.topic.length);
    if (isWorkspaceCaptain) {
      setSelectedProjectId(prefill.projectId ?? "");
    }
    onPrefillConsumed?.();
  }, [prefill, isWorkspaceCaptain, onPrefillConsumed]);

  // Auto-resize starter textarea identically to SessionView
  useLayoutEffect(() => {
    if (!showNewPlanView) return;
    const el = topicInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [topic, showNewPlanView]);

  // Focus textarea when opening the New Plan starter view
  useEffect(() => {
    if (!showNewPlanView) return;
    const id = window.requestAnimationFrame(() => {
      topicInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(id);
  }, [showNewPlanView]);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  const resolvedTargetProjectId = isWorkspaceCaptain
    ? selectedProjectId || null
    : (captainSession.project_id ?? null);

  const resolvedTargetProject = resolvedTargetProjectId
    ? (projectById.get(resolvedTargetProjectId) ?? null)
    : null;

  const inheritedAgentId =
    defaultAgentId ??
    captainSession.agent_connection_id ??
    resolvedTargetProject?.default_agent_connection_id ??
    null;

  const resolvedAgentId = manualAgentId ?? inheritedAgentId;

  const shouldUsePropConfigOptions =
    manualAgentId === null &&
    configOptions.length > 0 &&
    (!resolvedAgentId ||
      resolvedAgentId === (defaultAgentId ?? captainSession.agent_connection_id));

  // Probe config options (model, thought_level/reasoning effort, etc.) whenever
  // the user selects an ACP agent or when Captain didn't supply configOptions.
  useEffect(() => {
    if (shouldUsePropConfigOptions || !resolvedAgentId) {
      setProbedConfigOptions([]);
      setIsProbingConfigOptions(false);
      return;
    }
    let cancelled = false;
    setIsProbingConfigOptions(true);
    void probeAgentConfigOptions(
      resolvedAgentId,
      resolvedTargetProject?.working_dir || undefined,
    )
      .then((opts) => {
        if (!cancelled) {
          setProbedConfigOptions(Array.isArray(opts) ? opts : []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProbedConfigOptions([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsProbingConfigOptions(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    shouldUsePropConfigOptions,
    resolvedAgentId,
    resolvedTargetProject?.working_dir,
  ]);

  const baseConfigOptions = shouldUsePropConfigOptions
    ? configOptions
    : probedConfigOptions;

  const effectiveConfigOptions = useMemo<SessionConfigOption[]>(
    () =>
      baseConfigOptions.map((opt) =>
        Object.prototype.hasOwnProperty.call(configOverrides, opt.id)
          ? { ...opt, currentValue: configOverrides[opt.id] }
          : opt,
      ),
    [baseConfigOptions, configOverrides],
  );

  // Load Chat Macros (!)
  useEffect(() => {
    let cancelled = false;
    const loadMacros = () => {
      const req = listChatMacros?.();
      if (!req) return;
      req
        .then((rows) => {
          if (!cancelled) setChatMacros(Array.isArray(rows) ? rows : []);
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

  // Load Agent Skills ($) scoped to the selected Target Project
  useEffect(() => {
    let cancelled = false;
    const loadSkills = () => {
      const req = listAgentSkills?.(resolvedTargetProjectId ?? null);
      if (!req) return;
      req
        .then((rows) => {
          if (!cancelled) setAgentSkills(Array.isArray(rows) ? rows : []);
        })
        .catch(() => {
          if (!cancelled) setAgentSkills([]);
        });
    };
    loadSkills();
    window.addEventListener(AGENT_SKILLS_CHANGED_EVENT, loadSkills);
    return () => {
      cancelled = true;
      window.removeEventListener(AGENT_SKILLS_CHANGED_EVENT, loadSkills);
    };
  }, [resolvedTargetProjectId]);

  const focusComposerInput = useCallback((cursorPos?: number) => {
    window.requestAnimationFrame(() => {
      const el = topicInputRef.current;
      if (!el) return;
      el.focus();
      if (typeof cursorPos === "number") {
        try {
          el.setSelectionRange(cursorPos, cursorPos);
        } catch {
          // ignore selection errors on detached inputs
        }
      }
    });
  }, []);

  // Slash commands (/) — config options + skills
  const allSlashCommands = useMemo(
    () =>
      buildSlashCommands({
        availableCommands: [],
        configOptions: effectiveConfigOptions,
        hasBtw: false,
        hasNewSession: false,
        agentSkills,
      }),
    [effectiveConfigOptions, agentSkills],
  );

  const slashArgMatch = useMemo(
    () => parseSlashArgAutocomplete(topic, effectiveConfigOptions),
    [topic, effectiveConfigOptions],
  );
  const activeSlashToken = useMemo(
    () =>
      slashArgMatch ? null : findActiveSlashToken(topic, topicCursor),
    [slashArgMatch, topic, topicCursor],
  );
  const matchingSlashCommands = useMemo(() => {
    if (!activeSlashToken) return [];
    const q = activeSlashToken.query.trim().toLowerCase();
    if (!q) return allSlashCommands;
    return allSlashCommands.filter(
      (cmd) =>
        cmd.name.toLowerCase().includes(q) ||
        (cmd.description ?? "").toLowerCase().includes(q),
    );
  }, [activeSlashToken, allSlashCommands]);
  const isSlashArgOpen =
    slashArgMatch !== null && !slashDismissed && slashArgMatch.choices.length > 0;
  const isSlashCommandOpen =
    activeSlashToken !== null &&
    !slashDismissed &&
    matchingSlashCommands.length > 0;
  const isSlashOpen = isSlashArgOpen || isSlashCommandOpen;
  const activeSlashCount = isSlashArgOpen
    ? (slashArgMatch?.choices.length ?? 0)
    : matchingSlashCommands.length;

  useEffect(() => {
    setSelectedSlashIndex(0);
  }, [
    activeSlashToken?.query,
    matchingSlashCommands.length,
    slashArgMatch?.query,
    slashArgMatch?.choices.length,
  ]);

  useEffect(() => {
    if (!isSlashOpen) return;
    slashItemRefs.current[selectedSlashIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [isSlashOpen, selectedSlashIndex]);

  const handleChangeConfigOption = useCallback(
    (configId: string, value: string) => {
      setConfigOverrides((prev) => ({ ...prev, [configId]: value }));
      focusComposerInput();
    },
    [focusComposerInput],
  );

  const selectSlashConfigChoice = useCallback(
    (configOption: SessionConfigOption, choice: ConfigOptionChoice) => {
      setTopic("");
      setTopicCursor(0);
      setSelectedSlashIndex(0);
      setSlashDismissed(true);
      handleChangeConfigOption(configOption.id, choice.value);
    },
    [handleChangeConfigOption],
  );

  const selectSlashCommand = useCallback(
    (cmd: SlashCommandItem) => {
      if (cmd.source === "config") {
        const nextText = `/${cmd.name} `;
        setTopic(nextText);
        setTopicCursor(nextText.length);
        setSelectedSlashIndex(0);
        setSlashDismissed(false);
        focusComposerInput(nextText.length);
        return;
      }
      if (cmd.source === "skill") {
        const matchedSkill = agentSkills.find(
          (s) => s.name.toLowerCase() === cmd.name.toLowerCase(),
        );
        if (matchedSkill && activeSlashToken) {
          const { nextInput, nextCursor } = stripActiveSlashToken(
            topic,
            activeSlashToken,
          );
          setTopic(nextInput);
          setTopicCursor(nextCursor);
          setAttachedSkill(matchedSkill);
          setSelectedSlashIndex(0);
          setSlashDismissed(true);
          focusComposerInput(nextCursor);
          return;
        }
      }
      if (activeSlashToken) {
        const { nextInput, nextCursor } = stripActiveSlashToken(
          topic,
          activeSlashToken,
        );
        setTopic(nextInput);
        setTopicCursor(nextCursor);
        setAttachedSlashCommand(cmd);
        setSelectedSlashIndex(0);
        setSlashDismissed(true);
        focusComposerInput(nextCursor);
      }
    },
    [agentSkills, activeSlashToken, topic, focusComposerInput],
  );

  // Workspace Files (@) mentions
  const mentionMatch = topic.match(/(?:^|\s)@([^\s@]*)$/);
  const mentionQuery = mentionMatch ? mentionMatch[1] : null;

  useEffect(() => {
    if (mentionQuery === null) {
      setFileResults([]);
      setFileSearchFilter("");
      setSelectedFileIndex(0);
      return;
    }
    let cancelled = false;
    const req = resolvedTargetProjectId
      ? listProjectWorkspaceFiles?.(resolvedTargetProjectId, mentionQuery)
      : listSessionWorkspaceFiles?.(captainSession.id, mentionQuery);
    if (!req) return;
    req
      .then((files) => {
        if (!cancelled) setFileResults(Array.isArray(files) ? files : []);
      })
      .catch(() => {
        if (!cancelled) setFileResults([]);
      });
    return () => {
      cancelled = true;
    };
  }, [resolvedTargetProjectId, captainSession.id, mentionQuery]);

  const displayedFiles = fileSearchFilter.trim()
    ? fileResults.filter((p) =>
        p.toLowerCase().includes(fileSearchFilter.trim().toLowerCase()),
      )
    : fileResults;

  const isMentionOpen =
    mentionQuery !== null && !mentionDismissed && fileResults.length > 0;

  useEffect(() => {
    setSelectedFileIndex(0);
  }, [mentionQuery, fileSearchFilter, displayedFiles.length]);

  useEffect(() => {
    if (!isMentionOpen) return;
    fileItemRefs.current[selectedFileIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [isMentionOpen, selectedFileIndex]);

  const selectMentionFile = useCallback(
    (filePath: string) => {
      const nextInput = topic.replace(/(^|\s)@[^\s@]*$/, `$1@${filePath} `);
      setTopic(nextInput);
      setTopicCursor(nextInput.length);
      setFileResults([]);
      setFileSearchFilter("");
      setSelectedFileIndex(0);
      setMentionDismissed(false);
      focusComposerInput(nextInput.length);
    },
    [topic, focusComposerInput],
  );

  const handleMentionKeyDown = useCallback(
    (e: ReactKeyboardEvent): boolean => {
      if (!isMentionOpen) return false;
      if (e.key === "ArrowDown") {
        if (displayedFiles.length === 0) return false;
        e.preventDefault();
        setSelectedFileIndex((prev) => (prev + 1) % displayedFiles.length);
        return true;
      }
      if (e.key === "ArrowUp") {
        if (displayedFiles.length === 0) return false;
        e.preventDefault();
        setSelectedFileIndex(
          (prev) => (prev - 1 + displayedFiles.length) % displayedFiles.length,
        );
        return true;
      }
      if (e.key === "Enter" || e.key === "Tab") {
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
        selectMentionFile(target);
        return true;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMentionDismissed(true);
        focusComposerInput();
        return true;
      }
      return false;
    },
    [isMentionOpen, displayedFiles, selectedFileIndex, selectMentionFile, focusComposerInput],
  );

  // Chat Macros (!)
  const activeMacroToken =
    !isSlashOpen && !isMentionOpen
      ? findActiveMacroToken(topic, topicCursor)
      : null;
  const matchingMacros = activeMacroToken
    ? filterChatMacros(chatMacros, activeMacroToken.query)
    : [];
  const isMacroOpen =
    activeMacroToken !== null && !macroDismissed && matchingMacros.length > 0;

  useEffect(() => {
    setSelectedMacroIndex(0);
  }, [activeMacroToken?.query, matchingMacros.length]);

  useEffect(() => {
    if (!isMacroOpen) return;
    macroItemRefs.current[selectedMacroIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [isMacroOpen, selectedMacroIndex]);

  const selectMacroItem = useCallback(
    (macro: ChatMacro) => {
      if (!activeMacroToken) return;
      const { nextInput, nextCursor } = stripActiveMacroToken(
        topic,
        activeMacroToken,
      );
      setTopic(nextInput);
      setTopicCursor(nextCursor);
      setAttachedMacros((prev) =>
        prev.some((m) => m.id === macro.id) ? prev : [...prev, macro],
      );
      setSelectedMacroIndex(0);
      setMacroDismissed(true);
      focusComposerInput(nextCursor);
    },
    [activeMacroToken, topic, focusComposerInput],
  );

  // Agent Skills ($)
  const activeSkillToken =
    !isSlashOpen && !isMentionOpen && !isMacroOpen
      ? findActiveSkillToken(topic, topicCursor)
      : null;
  const matchingSkills = activeSkillToken
    ? filterAgentSkills(agentSkills, activeSkillToken.query)
    : [];
  const isSkillOpen =
    activeSkillToken !== null && !skillDismissed && matchingSkills.length > 0;

  useEffect(() => {
    setSelectedSkillIndex(0);
  }, [activeSkillToken?.query, matchingSkills.length]);

  useEffect(() => {
    if (!isSkillOpen) return;
    skillItemRefs.current[selectedSkillIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [isSkillOpen, selectedSkillIndex]);

  const selectSkillItem = useCallback(
    (skill: AgentSkill) => {
      if (!activeSkillToken) return;
      const { nextInput, nextCursor } = stripActiveSkillToken(
        topic,
        activeSkillToken,
      );
      setTopic(nextInput);
      setTopicCursor(nextCursor);
      setAttachedSkill(skill);
      setSelectedSkillIndex(0);
      setSkillDismissed(true);
      focusComposerInput(nextCursor);
    },
    [activeSkillToken, topic, focusComposerInput],
  );

  // Close UnifiedModelPicker on outside click
  useEffect(() => {
    if (!modelPickerOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('[data-model-picker-popover="true"]')) {
        return;
      }
      if (
        composerMenuRef.current &&
        !composerMenuRef.current.contains(e.target as Node)
      ) {
        setModelPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [modelPickerOpen]);

  // Voice keyboard shortcut (Ctrl+Shift+D) + Escape-to-close drawer
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        showNewPlanView &&
        effectiveVoiceSupported &&
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "d"
      ) {
        e.preventDefault();
        voiceInputRef.current?.toggle();
        return;
      }
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (voiceState.phase === "recording") {
        e.preventDefault();
        e.stopPropagation();
        voiceInputRef.current?.discard();
        return;
      }
      if (modelPickerOpen) {
        e.preventDefault();
        e.stopPropagation();
        setModelPickerOpen(false);
        return;
      }
      if (document.querySelector('[data-searchable-select-popover="true"]')) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, voiceState.phase, modelPickerOpen, showNewPlanView, effectiveVoiceSupported]);

  const showLiveTranscriptPreview =
    voiceState.phase === "recording" ||
    (voiceState.phase === "transcribing" &&
      (voiceState.committedText.trim().length > 0 ||
        voiceState.tentativeText.trim().length > 0));

  const handleAttachFiles = useCallback(
    async (files: FileList | File[]) => {
      const { loaded, oversizedNames, failedNames } =
        await processFilesToAttachments(files, captainSession.id);
      if (oversizedNames.length > 0) {
        setDrawerError(
          t("planDrawer.fileTooLargeError", {
            files: oversizedNames.join(", "),
            defaultValue: `File too large (max 20 MB): ${oversizedNames.join(", ")}`,
          }),
        );
      } else if (failedNames.length > 0) {
        setDrawerError(
          t("planDrawer.fileReadError", {
            files: failedNames.join(", "),
            defaultValue: `Failed to read file: ${failedNames.join(", ")}`,
          }),
        );
      }
      if (loaded.length > 0) {
        setAttachments((prev) => [...prev, ...loaded]);
      }
    },
    [captainSession.id, t],
  );

  const handleStarterDragEnter = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      setIsDraggingFiles(true);
    },
    [],
  );

  const handleStarterDragOver = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "copy";
      }
      setIsDraggingFiles(true);
    },
    [],
  );

  const handleStarterDragLeave = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setIsDraggingFiles(false);
      }
    },
    [],
  );

  const handleStarterDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      setIsDraggingFiles(false);
      const { files, skippedDirectories } = extractDroppedFiles(e.dataTransfer);
      if (skippedDirectories.length > 0) {
        setDrawerError(
          t("planDrawer.foldersNotSupportedError", {
            folders: skippedDirectories.join(", "),
            defaultValue: `Folders cannot be attached directly: ${skippedDirectories.join(", ")}`,
          }),
        );
      }
      if (files.length > 0) {
        void handleAttachFiles(files);
        topicInputRef.current?.focus();
      }
    },
    [handleAttachFiles, t],
  );

  const handleVoiceTranscript = useCallback(
    (transcript: string) => {
      const clean = transcript.trim();
      if (!clean) return;
      setTopic((prev) => {
        const pos = Math.max(0, Math.min(topicCursor, prev.length));
        const before = prev.slice(0, pos);
        const after = prev.slice(pos);
        const needLeadingSpace = before.length > 0 && !/\s$/.test(before);
        const needTrailingSpace = after.length > 0 && !/^\s/.test(after);
        const inserted = `${needLeadingSpace ? " " : ""}${clean}${needTrailingSpace ? " " : ""}`;
        const nextCursor = before.length + inserted.length;
        window.requestAnimationFrame(() => {
          setTopicCursor(nextCursor);
          const el = topicInputRef.current;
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
    },
    [topicCursor],
  );

  const handleVoiceNotice = useCallback(
    (notice: { kind: "info" | "error"; text: string }) => {
      setVoiceNotice(notice);
    },
    [],
  );

  const projectChoices = useMemo<SelectChoice[]>(
    () =>
      projects
        .filter((p) => p.lifecycle_status !== "archived")
        .map((p) => ({
          value: p.id,
          name: p.name,
          description: p.working_dir || undefined,
        })),
    [projects],
  );

  const activePlan = useMemo(
    () =>
      !showNewPlanView && activePlanId
        ? plans.find((p) => p.id === activePlanId) ?? null
        : null,
    [plans, activePlanId, showNewPlanView],
  );

  const activePlanProjectName = useMemo(() => {
    if (!activePlan?.project_id) return null;
    if (
      activePlan.project_id === captainSession.project_id &&
      currentProjectName
    ) {
      return currentProjectName;
    }
    return projectById.get(activePlan.project_id)?.name ?? null;
  }, [activePlan, captainSession.project_id, currentProjectName, projectById]);

  const activePlanMessages = activePlan
    ? (messagesByPlanId[activePlan.id] ?? [])
    : [];

  const latestAssistantMessage = useMemo(
    () => extractLatestSubstantiveAssistantMessage(activePlanMessages),
    [activePlanMessages],
  );

  const selectedModeMeta = useMemo(
    () =>
      PLANNING_STARTER_MODES.find((m) => m.id === selectedMode) ??
      PLANNING_STARTER_MODES[0],
    [selectedMode],
  );

  const hasComposerContent =
    topic.trim().length > 0 ||
    attachments.length > 0 ||
    attachedSkill !== null ||
    attachedMacros.length > 0 ||
    attachedSlashCommand !== null;

  const canStartPlanning = hasComposerContent && !creating;

  const handleStartPlanning = useCallback(async () => {
    const rawText = topic.trim();
    if (
      (!rawText &&
        attachments.length === 0 &&
        attachedSkill === null &&
        attachedMacros.length === 0 &&
        attachedSlashCommand === null) ||
      creating
    ) {
      return;
    }
    setCreating(true);
    setDrawerError(null);
    try {
      // Compose final prompt using the exact same skill/macro/slash resolution as SessionView.send
      const { command: resolvedCommand, remainingText: rawTextAfterCommand } =
        resolveAgentSlashCommandInvocation(
          attachedSlashCommand,
          rawText,
          allSlashCommands,
        );
      const { skill: resolvedSkill, remainingText: rawTextAfterSkill } =
        resolveSkillInvocation(
          attachedSkill,
          rawTextAfterCommand,
          agentSkills,
        );
      const expandedMacroText = composeMessageWithMacros(
        attachedMacros,
        rawTextAfterSkill,
        chatMacros,
      );
      const textWithSkill = resolvedSkill
        ? expandedMacroText
          ? `/${resolvedSkill.name} ${expandedMacroText}`
          : `/${resolvedSkill.name}`
        : expandedMacroText;
      const composedPrompt = resolvedCommand
        ? textWithSkill
          ? `/${resolvedCommand.name} ${textWithSkill}`
          : `/${resolvedCommand.name}`
        : textWithSkill;

      const titleSource =
        rawText ||
        resolvedSkill?.name ||
        attachedMacros[0]?.trigger ||
        resolvedCommand?.name ||
        "";
      const planTitle = derivePlanTitle(titleSource, selectedMode);
      const created = await createSession(
        resolvedTargetProjectId,
        planTitle,
        resolvedAgentId || undefined,
        undefined,
        "planning",
        captainSession.id,
      );

      // Apply all selected config options (model, thought_level/reasoning effort,
      // and any other explicitly chosen config overrides) before auto-sending.
      const optionsToApply = new Map<string, string>();
      for (const opt of effectiveConfigOptions) {
        if (isPrimaryPlanningConfigOption(opt) && opt.currentValue) {
          optionsToApply.set(opt.id, opt.currentValue);
        }
      }
      for (const [configId, value] of Object.entries(configOverrides)) {
        if (value) {
          optionsToApply.set(configId, value);
        }
      }
      for (const [configId, value] of optionsToApply.entries()) {
        try {
          await setSessionConfigOption(created.id, configId, value);
        } catch {
          // Non-fatal: proceed with agent's default option if applying fails
        }
      }

      const starterPrompt = buildPlanningStarterPrompt({
        topic: composedPrompt,
      });
      const pendingAttachments =
        attachments.length > 0 ? [...attachments] : undefined;
      const nextPlans = [
        created,
        ...plans.filter((p) => p.id !== created.id),
      ];
      onPlansChange(nextPlans);
      setActivePlanId(created.id);
      setShowNewPlanView(false);
      setTopic("");
      setTopicCursor(0);
      setAttachments([]);
      setAttachedSkill(null);
      setAttachedMacros([]);
      setAttachedSlashCommand(null);
      setPendingAutoSend({
        sessionId: created.id,
        token: `${created.id}:${Date.now()}`,
        text: starterPrompt,
        attachments: pendingAttachments,
      });
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }, [
    topic,
    attachments,
    attachedSkill,
    attachedMacros,
    attachedSlashCommand,
    allSlashCommands,
    agentSkills,
    chatMacros,
    creating,
    resolvedTargetProjectId,
    resolvedAgentId,
    captainSession.id,
    effectiveConfigOptions,
    configOverrides,
    selectedMode,
    plans,
    onPlansChange,
  ]);

  const handleComposerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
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
          const target =
            matchingSlashCommands[selectedSlashIndex] ??
            matchingSlashCommands[0];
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
            (prev) =>
              (prev - 1 + matchingMacros.length) % matchingMacros.length,
          );
          return;
        }
        if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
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
            (prev) =>
              (prev - 1 + matchingSkills.length) % matchingSkills.length,
          );
          return;
        }
        if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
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

      if (handleMentionKeyDown(e)) {
        return;
      }

      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
        e.preventDefault();
        void handleStartPlanning();
      }
    },
    [
      isSlashOpen,
      activeSlashCount,
      isSlashArgOpen,
      slashArgMatch,
      selectedSlashIndex,
      selectSlashConfigChoice,
      matchingSlashCommands,
      selectSlashCommand,
      isMacroOpen,
      matchingMacros,
      selectedMacroIndex,
      selectMacroItem,
      isSkillOpen,
      matchingSkills,
      selectedSkillIndex,
      selectSkillItem,
      handleMentionKeyDown,
      handleStartPlanning,
      focusComposerInput,
    ],
  );

  const handleDeletePlan = useCallback(
    async (planId: string) => {
      if (deletingPlanId) return;
      setDeletingPlanId(planId);
      setDrawerError(null);
      try {
        await deleteSession(planId);
        clearCachedSessionMessages(planId);
        const remaining = plans.filter((p) => p.id !== planId);
        onPlansChange(remaining);
        setMessagesByPlanId((prev) => {
          if (!(planId in prev)) return prev;
          const next = { ...prev };
          delete next[planId];
          return next;
        });
        if (activePlanId === planId) {
          if (remaining.length > 0) {
            setActivePlanId(remaining[0].id);
            setShowNewPlanView(false);
          } else {
            setActivePlanId(null);
            setShowNewPlanView(true);
          }
        }
      } catch (err) {
        setDrawerError(err instanceof Error ? err.message : String(err));
      } finally {
        setDeletingPlanId(null);
      }
    },
    [deletingPlanId, plans, onPlansChange, activePlanId],
  );

  const handleHandoff = useCallback(
    (action: "send" | "insert") => {
      if (!activePlan || !latestAssistantMessage) return;
      const handoffText = buildCaptainPlanHandoffPrompt({
        planTitle: activePlan.title,
        projectName: activePlanProjectName,
        planContent: latestAssistantMessage.content,
      });
      if (action === "send") {
        onSendToCaptain(handoffText);
      } else {
        onInsertIntoComposer(handoffText);
      }
      onClose();
    },
    [
      activePlan,
      latestAssistantMessage,
      activePlanProjectName,
      onSendToCaptain,
      onInsertIntoComposer,
      onClose,
    ],
  );

  const handleMessagesChangeForActivePlan = useCallback(
    (msgs: Message[]) => {
      if (!activePlan) return;
      const planId = activePlan.id;
      setMessagesByPlanId((prev) => {
        if (prev[planId] === msgs) return prev;
        return { ...prev, [planId]: msgs };
      });
    },
    [activePlan],
  );

  const handlePlanSessionUpdated = useCallback(
    (updated: Session) => {
      onPlansChange(plans.map((p) => (p.id === updated.id ? updated : p)));
    },
    [plans, onPlansChange],
  );

  const handleConsumeAutoSend = useCallback(() => {
    setPendingAutoSend((prev) =>
      prev && activePlan && prev.sessionId === activePlan.id ? null : prev,
    );
  }, [activePlan]);

  // Slash arg autocomplete popover (for `/model <choice>`, `/thought_level <choice>`, etc.)
  const slashArgPopover =
    isSlashArgOpen && slashArgMatch ? (
      <div className="absolute bottom-full left-3 right-3 mb-1.5 rounded-lg border border-border bg-card text-card-foreground shadow-lg z-50 overflow-hidden flex flex-col">
        <div className="px-2.5 py-1.5 border-b border-border/70 bg-muted/30 flex items-center justify-between">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            /{slashArgMatch.commandName} — {slashArgMatch.configOption.name}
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
                  selectSlashConfigChoice(slashArgMatch.configOption, choice)
                }
                className={cn(
                  "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded text-left text-xs transition-colors",
                  isSelected
                    ? "bg-accent text-accent-foreground"
                    : "hover:bg-accent/60",
                )}
              >
                <span className="font-mono font-medium truncate">
                  {choice.name}
                </span>
                {isCurrent && (
                  <span className="text-[10px] text-primary shrink-0">
                    Current
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>
    ) : undefined;

  const drawerContent = (
    <div
      className="fixed inset-0 z-[60] flex justify-end"
      data-testid="captain-plan-drawer-overlay"
    >
      <div
        data-testid="captain-plan-drawer-backdrop"
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 bg-black/40 backdrop-blur-[1px] transition-opacity"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={t("planDrawer.ariaLabel")}
        data-testid="captain-plan-drawer"
        className="relative z-10 w-full sm:w-[560px] lg:w-[640px] max-w-full h-dvh pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] flex flex-col bg-card text-card-foreground border-l border-border shadow-2xl"
      >
        {/* Top Header + Draft Bar */}
        <div className="shrink-0 border-b border-border bg-card/95 backdrop-blur-sm">
          <div className="flex items-center justify-between gap-2 px-3 sm:px-4 py-2 sm:py-2.5">
            <div className="flex items-center gap-2 min-w-0">
              <ClipboardList className="h-4 w-4 text-primary shrink-0" />
              <h2 className="text-sm font-semibold text-foreground truncate">
                {t("planDrawer.title")}
              </h2>
              <span
                data-testid="captain-plan-drawer-count"
                className="text-[11px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground tabular-nums"
              >
                {plans.length}
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="captain-plan-new-btn"
                onClick={() => {
                  setDrawerError(null);
                  setShowNewPlanView(true);
                }}
                className={cn(
                  "inline-flex items-center gap-1 h-7 px-2.5 rounded-md border text-xs font-medium transition-colors cursor-pointer",
                  showNewPlanView
                    ? "border-primary/40 bg-primary/15 text-primary"
                    : "border-border/80 bg-muted/40 hover:bg-accent text-foreground/90 hover:text-foreground",
                )}
              >
                <Plus className="h-3.5 w-3.5 shrink-0" />
                <span>{t("planDrawer.newPlan")}</span>
              </button>
              <button
                type="button"
                data-testid="captain-plan-close-btn"
                aria-label={t("planDrawer.closeAria")}
                title={t("planDrawer.closeTitle")}
                onClick={onClose}
                className="inline-flex items-center justify-center h-9 w-9 sm:h-7 sm:w-7 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Saved Drafts Switcher Strip */}
          {plans.length > 0 && (
            <div
              data-testid="captain-plan-draft-bar"
              className="flex items-center gap-1.5 px-3 sm:px-4 pb-2 sm:pb-2.5 overflow-x-auto no-scrollbar"
              role="tablist"
              aria-label={t("planDrawer.planningDraftsAria")}
            >
              {plans.map((plan) => {
                const isSelected = !showNewPlanView && activePlanId === plan.id;
                const isDeleting = deletingPlanId === plan.id;
                const draftProjectName = plan.project_id
                  ? (projectById.get(plan.project_id)?.name ??
                    (plan.project_id === captainSession.project_id
                      ? currentProjectName
                      : null))
                  : null;
                return (
                  <div
                    key={plan.id}
                    data-testid={`captain-plan-draft-tab-${plan.id}`}
                    className={cn(
                      "group inline-flex items-center gap-1 rounded-md border text-xs shrink-0 max-w-[230px] transition-colors",
                      isSelected
                        ? "border-primary/45 bg-primary/12 text-foreground"
                        : "border-border/80 bg-background/70 hover:border-primary/30 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      onClick={() => {
                        setDrawerError(null);
                        setActivePlanId(plan.id);
                        setShowNewPlanView(false);
                      }}
                      className="inline-flex items-center gap-1.5 pl-2.5 pr-1 py-1 min-w-0 text-left cursor-pointer"
                      title={
                        draftProjectName
                          ? `${plan.title} (${draftProjectName})`
                          : plan.title
                      }
                    >
                      <FileText className="h-3 w-3 shrink-0 text-primary/80" />
                      <span className="truncate font-medium max-w-[145px]">
                        {plan.title}
                      </span>
                    </button>
                    <button
                      type="button"
                      data-testid={`captain-plan-delete-${plan.id}`}
                      aria-label={t("planDrawer.deletePlanAria", { title: plan.title })}
                      title={t("planDrawer.deletePlanTitle")}
                      disabled={Boolean(deletingPlanId)}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeletePlan(plan.id);
                      }}
                      className="p-1 mr-0.5 rounded hover:bg-destructive/15 hover:text-destructive text-muted-foreground/70 transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {isDeleting ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {drawerError && (
          <div
            role="alert"
            className="shrink-0 mx-4 mt-2.5 px-3 py-2 rounded-md border border-destructive/30 bg-destructive/10 text-destructive text-xs flex items-center justify-between gap-2"
          >
            <span className="truncate">{drawerError}</span>
            <button
              type="button"
              onClick={() => setDrawerError(null)}
              aria-label="Dismiss error"
              className="p-0.5 rounded hover:bg-destructive/15 cursor-pointer shrink-0"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Main Content: New Plan Starter View OR Embedded Planning Chat */}
        {showNewPlanView || !activePlan ? (
          <div
            data-testid="captain-plan-starter-view"
            onDragEnter={handleStarterDragEnter}
            onDragOver={handleStarterDragOver}
            onDragLeave={handleStarterDragLeave}
            onDrop={handleStarterDrop}
            className="flex-1 min-h-0 flex flex-col"
          >
            {/* Scrollable Starter Context & Mode Selection */}
            <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-4">
              <div className="space-y-1">
                <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-primary/10 text-primary text-[11px] font-medium">
                  <Sparkles className="h-3 w-3" />
                  <span>{t("planDrawer.isolatedBadge")}</span>
                </div>
                <h3 className="text-sm font-semibold text-foreground">
                  {t("planDrawer.startDraftTitle")}
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {t("planDrawer.startDraftDescription")}
                </p>
              </div>

              {/* Project Picker (Workspace Captain) or Current Project Pill (Project Captain) */}
              {isWorkspaceCaptain ? (
                <div className="space-y-1.5">
                  <label
                    htmlFor="captain-plan-project-select"
                    className="text-xs font-medium text-foreground flex items-center gap-1.5"
                  >
                    <FolderGit2 className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>{t("planDrawer.targetProject")}</span>
                  </label>
                  <SearchableConfigSelect
                    id="captain-plan-project-select"
                    ariaLabel={t("planDrawer.targetProjectAria")}
                    optionName={t("planDrawer.projectOptionName")}
                    choices={projectChoices}
                    value={selectedProjectId}
                    onChange={setSelectedProjectId}
                    emptyOptionLabel={t("planDrawer.workspaceNoProject")}
                    placeholder={t("planDrawer.selectProjectPlaceholder")}
                    variant="form"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    {t("planDrawer.targetProjectHint")}
                  </p>
                </div>
              ) : (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span>{t("planDrawer.projectContext")}</span>
                  <span
                    data-testid="captain-plan-locked-project"
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-border/80 bg-muted/50 text-foreground font-medium"
                  >
                    <FolderGit2 className="h-3 w-3 text-primary shrink-0" />
                    <span>
                      {currentProjectName ??
                        projectById.get(captainSession.project_id ?? "")?.name ??
                        t("planDrawer.currentProject")}
                    </span>
                  </span>
                </div>
              )}

              {/* Starter Mode Cards */}
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground block">
                  {t("planDrawer.starterMode")}
                </span>
                <div
                  className="grid grid-cols-1 gap-2"
                  role="radiogroup"
                  aria-label={t("planDrawer.starterModeAria")}
                >
                  {PLANNING_STARTER_MODES.map((mode) => {
                    const isActive = selectedMode === mode.id;
                    const ModeIcon =
                      mode.id === "grill_me"
                        ? Flame
                        : mode.id === "draft_spec"
                          ? ClipboardList
                          : MessageSquarePlus;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        role="radio"
                        aria-checked={isActive}
                        data-testid={`captain-plan-mode-${mode.id}`}
                        onClick={() => setSelectedMode(mode.id)}
                        className={cn(
                          "w-full text-left rounded-lg border p-3 transition-colors cursor-pointer",
                          isActive
                            ? "border-primary/50 bg-primary/[0.08] ring-1 ring-primary/25"
                            : "border-border/80 bg-background/70 hover:border-primary/35 hover:bg-accent/40",
                        )}
                      >
                        <div className="flex items-center gap-2">
                          <ModeIcon
                            className={cn(
                              "h-4 w-4 shrink-0",
                              isActive ? "text-primary" : "text-muted-foreground",
                            )}
                          />
                          <span className="text-xs font-semibold text-foreground">
                            {t(`planDrawer.modes.${mode.id}.label`, {
                              defaultValue: mode.label,
                            })}
                          </span>
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-1 leading-relaxed">
                          {t(`planDrawer.modes.${mode.id}.description`, {
                            defaultValue: mode.description,
                          })}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Real Shared Chat Composer (pinned at bottom so popovers open cleanly upward) */}
            <div className="shrink-0 relative border-t border-border/60 bg-card/95 px-3 sm:px-4 pt-2.5 pb-3">
              {voiceNotice && (
                <div
                  role="status"
                  className={cn(
                    "mb-2 px-2.5 py-1.5 rounded-md border text-[11px] flex items-center justify-between gap-2",
                    voiceNotice.kind === "error"
                      ? "border-destructive/30 bg-destructive/10 text-destructive"
                      : "border-border bg-muted/50 text-muted-foreground",
                  )}
                >
                  <span className="truncate">{voiceNotice.text}</span>
                  <button
                    type="button"
                    onClick={() => setVoiceNotice(null)}
                    aria-label="Dismiss notice"
                    className="p-0.5 rounded hover:bg-accent shrink-0 cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              )}

              <SessionComposer
                composerMenuRef={composerMenuRef}
                textareaRef={topicInputRef}
                fileInputRef={fileInputRef}
                textareaId="captain-plan-topic-input"
                textareaTestId="captain-plan-topic-input"
                formTestId="captain-plan-composer"
                fileInputTestId="captain-plan-file-input"
                attachButtonTestId="captain-plan-attach-btn"
                submitButtonTestId="captain-plan-start-btn"
                input={topic}
                placeholder={t(
                  `planDrawer.modes.${selectedModeMeta.id}.placeholder`,
                  {
                    defaultValue: selectedModeMeta.placeholder,
                  },
                )}
                onInputChange={(next, selStart) => {
                  setTopic(next);
                  setTopicCursor(selStart);
                  setMentionDismissed(false);
                  setSlashDismissed(false);
                  setMacroDismissed(false);
                  setSkillDismissed(false);
                }}
                onCursorChange={setTopicCursor}
                onKeyDown={handleComposerKeyDown}
                onClearInput={() => {
                  setTopic("");
                  setTopicCursor(0);
                  topicInputRef.current?.focus();
                }}
                onSubmit={() => {
                  void handleStartPlanning();
                }}
                disabled={creating}
                disableClear={creating}
                isSubmitting={creating}
                canSubmit={canStartPlanning}
                submitAriaLabel={
                  creating
                    ? t("planDrawer.starting")
                    : t("planDrawer.startPlanning")
                }
                submitTitle={
                  creating
                    ? t("planDrawer.starting")
                    : t("planDrawer.startPlanning")
                }
                isDraggingFiles={isDraggingFiles}
                hideMcp
                hideTeamwork
                attachments={attachments}
                onAttachFiles={(files) => {
                  void handleAttachFiles(files);
                }}
                onRemoveAttachment={(idx) =>
                  setAttachments((prev) => prev.filter((_, i) => i !== idx))
                }
                attachedSlashCommand={attachedSlashCommand}
                onRemoveSlashCommand={() => setAttachedSlashCommand(null)}
                attachedSkill={attachedSkill}
                onRemoveSkill={() => setAttachedSkill(null)}
                attachedMacros={attachedMacros}
                onRemoveMacro={(macroId) =>
                  setAttachedMacros((prev) =>
                    prev.filter((m) => m.id !== macroId),
                  )
                }
                slashPopoverSlot={slashArgPopover}
                isSlashOpen={isSlashCommandOpen}
                matchingSlashCommands={matchingSlashCommands}
                selectedSlashIndex={selectedSlashIndex}
                slashItemRefs={slashItemRefs}
                onSelectSlashCommand={selectSlashCommand}
                onHoverSlashIndex={setSelectedSlashIndex}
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
                voiceSupported={effectiveVoiceSupported}
                voiceSessionId={captainSession.id}
                voiceLiveStreaming={voiceLiveStreaming}
                voiceInputRef={voiceInputRef}
                voiceState={voiceState}
                showLiveTranscriptPreview={showLiveTranscriptPreview}
                onVoiceTranscript={handleVoiceTranscript}
                onVoiceNotice={handleVoiceNotice}
                onVoiceStateChange={setVoiceState}
                modelPickerProps={{
                  agents: effectiveAgents,
                  selectedAgentId: resolvedAgentId ?? "",
                  isConnectingAgent: isProbingConfigOptions,
                  configOptions: effectiveConfigOptions,
                  disabled: creating,
                  align: "left",
                  open: modelPickerOpen,
                  onOpenChange: (nextOpen) => {
                    setModelPickerOpen(nextOpen);
                    if (!nextOpen) {
                      focusComposerInput();
                    }
                  },
                  onSelectAgent: (id) => {
                    setManualAgentId(id);
                    setConfigOverrides({});
                    focusComposerInput();
                  },
                  onChangeConfigOption: handleChangeConfigOption,
                  onManageAgents: () => {
                    setModelPickerOpen(false);
                    onOpenAgents?.();
                  },
                }}
              />

              {loading && (
                <div className="mt-1.5 px-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t("planDrawer.loadingDrafts")}
                  </span>
                </div>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Compact Active Draft Context Strip */}
            <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-1.5 border-b border-border/60 bg-muted/25 text-[11px] text-muted-foreground">
              <div className="flex items-center gap-1.5 min-w-0">
                <Compass className="h-3 w-3 text-primary shrink-0" />
                <span
                  data-testid="captain-plan-active-title"
                  className="truncate font-medium text-foreground/90"
                >
                  {activePlan.title}
                </span>
                {activePlanProjectName && (
                  <span
                    data-testid="captain-plan-active-project-badge"
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0 max-w-[140px] truncate"
                  >
                    <FolderGit2 className="h-2.5 w-2.5 shrink-0" />
                    <span className="truncate">{activePlanProjectName}</span>
                  </span>
                )}
              </div>
              <span className="shrink-0 text-[10px] text-muted-foreground/80 hidden sm:inline">
                {t("planDrawer.readOnlyIsolated")}
              </span>
            </div>

            {/* Embedded Native Planning Chat */}
            <div
              data-testid="captain-plan-chat-container"
              className="flex-1 min-h-0 flex flex-col overflow-hidden"
            >
              {renderPlanningSession ? (
                renderPlanningSession({
                  session: activePlan,
                  projectName: activePlanProjectName ?? undefined,
                  initialAutoSendPrompt:
                    pendingAutoSend && pendingAutoSend.sessionId === activePlan.id
                      ? {
                          token: pendingAutoSend.token,
                          text: pendingAutoSend.text,
                          attachments: pendingAutoSend.attachments,
                        }
                      : null,
                  onConsumeInitialAutoSendPrompt: handleConsumeAutoSend,
                  onMessagesChange: handleMessagesChangeForActivePlan,
                  onSessionUpdated: handlePlanSessionUpdated,
                })
              ) : (
                <div className="flex-1 flex items-center justify-center p-6 text-xs text-muted-foreground">
                  {t("planDrawer.planningSessionReady")}
                </div>
              )}
            </div>

            {/* Sticky 1-Click Handoff Bar */}
            {latestAssistantMessage && (
              <div
                data-testid="captain-plan-handoff-bar"
                className="shrink-0 border-t border-border bg-card/95 backdrop-blur-sm px-3 sm:px-4 py-2 sm:py-2.5 flex items-center justify-between gap-2"
              >
                <div className="hidden sm:block min-w-0 flex-1">
                  <p className="text-xs font-medium text-foreground truncate">
                    {t("planDrawer.readyToHandoff")}
                  </p>
                  <p className="text-[11px] text-muted-foreground truncate">
                    {activePlanProjectName
                      ? t("planDrawer.distillsLatestForProject", {
                          project: activePlanProjectName,
                        })
                      : t("planDrawer.distillsLatest")}
                  </p>
                </div>
                <div className="flex items-center justify-end gap-2 w-full sm:w-auto shrink-0">
                  <button
                    type="button"
                    data-testid="captain-plan-insert-composer-btn"
                    onClick={() => handleHandoff("insert")}
                    className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 h-8 px-2.5 sm:px-3 rounded-md border border-border bg-background hover:bg-accent text-foreground text-xs font-medium transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <FileEdit className="h-3.5 w-3.5 shrink-0" />
                    <span>{t("planDrawer.insertIntoComposer")}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="captain-plan-send-captain-btn"
                    onClick={() => handleHandoff("send")}
                    className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 h-8 px-2.5 sm:px-3 rounded-md bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <span>{t("planDrawer.sendToCaptain")}</span>
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </aside>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(drawerContent, document.body);
  }
  return drawerContent;
}
