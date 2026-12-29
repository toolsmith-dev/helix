import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  Paperclip,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type {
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
  probeAgentConfigOptions,
  setSessionConfigOption,
} from "../../api";
import { isTauriEnv } from "../../backend";
import { cn } from "../../lib/utils";
import {
  extractClipboardFiles,
  formatFileSize,
  isImageAttachment,
  processFilesToAttachments,
} from "../../utils/attachments";
import { extractDroppedFiles, hasDraggedFiles } from "../../utils/fileDrop";
import { hasBrowserMicrophoneSupport } from "../../utils/voiceRecorder";
import AttachmentThumbnail from "../AttachmentThumbnail";
import LiveTranscriptPreview from "../LiveTranscriptPreview";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";
import VoiceInputButton, {
  type VoiceInputHandle,
  type VoiceInputState,
} from "../VoiceInputButton";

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

export function findModelConfigOption(
  options: SessionConfigOption[],
): SessionConfigOption | null {
  return (
    options.find((opt) => {
      const cat = (opt.category ?? "").toLowerCase();
      const id = opt.id.toLowerCase();
      const name = opt.name.toLowerCase();
      return (
        cat === "model" ||
        id === "model" ||
        id === "devin_version" ||
        name === "model"
      );
    }) ?? null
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
  defaultAgentId?: string | null;
  configOptions?: SessionConfigOption[];
  voiceSupported?: boolean;
  voiceLiveStreaming?: boolean;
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
  defaultAgentId = null,
  configOptions = [],
  voiceSupported,
  voiceLiveStreaming = false,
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
  const [topic, setTopic] = useState("");
  const [topicCursor, setTopicCursor] = useState(0);
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [probedConfigOptions, setProbedConfigOptions] = useState<
    SessionConfigOption[]
  >([]);
  const [selectedModelValue, setSelectedModelValue] = useState<string>("");
  const hasManualModelSelectionRef = useRef(false);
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

  const topicInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastAppliedPrefillIdRef = useRef<string | null>(null);
  const prevCaptainSessionIdRef = useRef<string>(captainSession.id);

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

  // Reset default project & manual model selection when switching Captain sessions
  useEffect(() => {
    if (prevCaptainSessionIdRef.current !== captainSession.id) {
      prevCaptainSessionIdRef.current = captainSession.id;
      setSelectedProjectId(captainSession.project_id ?? "");
      hasManualModelSelectionRef.current = false;
    }
  }, [captainSession.id, captainSession.project_id]);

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
    if (isWorkspaceCaptain) {
      setSelectedProjectId(prefill.projectId ?? "");
    }
    onPrefillConsumed?.();
  }, [prefill, isWorkspaceCaptain, onPrefillConsumed]);

  // Focus topic textarea when opening the New Plan starter view
  useEffect(() => {
    if (!showNewPlanView) return;
    const id = window.requestAnimationFrame(() => {
      topicInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(id);
  }, [showNewPlanView]);

  // Escape-to-close (respecting active voice recording, SearchableConfigSelect popovers, and already-handled events)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (voiceState.phase === "recording") {
        e.preventDefault();
        e.stopPropagation();
        voiceInputRef.current?.discard();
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
  }, [onClose, voiceState.phase]);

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

  const resolvedAgentId =
    defaultAgentId ??
    captainSession.agent_connection_id ??
    resolvedTargetProject?.default_agent_connection_id ??
    null;

  const propModelOption = useMemo(
    () => findModelConfigOption(configOptions),
    [configOptions],
  );

  // Fallback probe when Captain configOptions don't already include a model option
  useEffect(() => {
    if (propModelOption || !resolvedAgentId) {
      setProbedConfigOptions([]);
      return;
    }
    let cancelled = false;
    void probeAgentConfigOptions(
      resolvedAgentId,
      resolvedTargetProject?.working_dir || undefined,
    )
      .then((opts) => {
        if (!cancelled && Array.isArray(opts)) {
          setProbedConfigOptions(opts);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProbedConfigOptions([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [propModelOption, resolvedAgentId, resolvedTargetProject?.working_dir]);

  const modelOption = useMemo(
    () => propModelOption ?? findModelConfigOption(probedConfigOptions),
    [propModelOption, probedConfigOptions],
  );

  const modelChoices = useMemo<SelectChoice[]>(
    () =>
      (modelOption?.options ?? []).map((opt) => ({
        value: opt.value,
        name: opt.name,
        description: opt.description,
      })),
    [modelOption],
  );

  // Sync default selected model to Captain's current model unless user explicitly picked one
  useEffect(() => {
    if (!modelOption) return;
    if (
      !hasManualModelSelectionRef.current ||
      !modelOption.options.some((opt) => opt.value === selectedModelValue)
    ) {
      setSelectedModelValue(
        modelOption.currentValue || modelOption.options[0]?.value || "",
      );
    }
  }, [modelOption, selectedModelValue]);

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
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(e.dataTransfer)) return;
      e.preventDefault();
      setIsDraggingFiles(true);
    },
    [],
  );

  const handleStarterDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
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
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        setIsDraggingFiles(false);
      }
    },
    [],
  );

  const handleStarterDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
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

  const canStartPlanning =
    (topic.trim().length > 0 || attachments.length > 0) && !creating;

  const handleStartPlanning = useCallback(async () => {
    const trimmedTopic = topic.trim();
    if ((!trimmedTopic && attachments.length === 0) || creating) return;
    setCreating(true);
    setDrawerError(null);
    try {
      const targetProjectId = resolvedTargetProjectId;
      const planTitle = derivePlanTitle(trimmedTopic, selectedMode);
      const created = await createSession(
        targetProjectId,
        planTitle,
        resolvedAgentId || undefined,
        undefined,
        "planning",
        captainSession.id,
      );
      if (modelOption && selectedModelValue) {
        try {
          await setSessionConfigOption(
            created.id,
            modelOption.id,
            selectedModelValue,
          );
        } catch {
          // Non-fatal: proceed with agent's default model if applying option fails
        }
      }
      const starterPrompt = buildPlanningStarterPrompt({
        topic: trimmedTopic,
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
    creating,
    resolvedTargetProjectId,
    resolvedAgentId,
    captainSession.id,
    modelOption,
    selectedModelValue,
    selectedMode,
    plans,
    onPlansChange,
  ]);

  const handleDeletePlan = useCallback(
    async (planId: string) => {
      if (deletingPlanId) return;
      setDeletingPlanId(planId);
      setDrawerError(null);
      try {
        await deleteSession(planId);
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
        className="relative z-10 w-full sm:w-[560px] lg:w-[640px] max-w-full h-full flex flex-col bg-card text-card-foreground border-l border-border shadow-2xl overflow-hidden"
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
                className="p-1.5 rounded-md hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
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
            className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-4"
          >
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

            {/* Topic / Initial Prompt — Rich Composer */}
            <div className="space-y-1.5">
              <label
                htmlFor="captain-plan-topic-input"
                className="text-xs font-medium text-foreground block"
              >
                {t("planDrawer.topicLabel")}
              </label>

              {voiceNotice && (
                <div
                  role="status"
                  className={cn(
                    "px-2.5 py-1.5 rounded-md border text-[11px] flex items-center justify-between gap-2",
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

              <div
                data-testid="captain-plan-composer"
                className={cn(
                  "rounded-xl border bg-card helix-glass-surface shadow-sm focus-within:ring-2 focus-within:ring-ring transition-colors",
                  isDraggingFiles
                    ? "border-primary ring-2 ring-primary/40 bg-primary/[0.03]"
                    : "border-input",
                )}
              >
                {showLiveTranscriptPreview && (
                  <LiveTranscriptPreview
                    committed={voiceState.committedText}
                    tentative={voiceState.tentativeText}
                    levels={voiceState.levels}
                    durationMs={voiceState.durationMs}
                    phase={
                      voiceState.phase === "transcribing"
                        ? "transcribing"
                        : "recording"
                    }
                    onCancel={() => voiceInputRef.current?.discard()}
                  />
                )}

                {attachments.length > 0 && (
                  <div
                    data-testid="captain-plan-attachments"
                    className="flex flex-wrap gap-1.5 px-3 pt-2.5"
                  >
                    {attachments.map((att, idx) => {
                      const isImg = isImageAttachment(att);
                      const label = att.name ?? (isImg ? "image" : "file");
                      const sizeText = formatFileSize(att.size);
                      return (
                        <div
                          key={`${label}-${idx}`}
                          data-testid="captain-plan-attachment-chip"
                          className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-border bg-muted/40 text-xs"
                        >
                          {isImg ? (
                            <AttachmentThumbnail
                              att={att}
                              alt={label}
                              className="h-5 w-5 rounded object-cover shrink-0"
                            />
                          ) : (
                            <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                          )}
                          <span className="max-w-[140px] truncate">{label}</span>
                          {sizeText && (
                            <span className="text-[10px] text-muted-foreground shrink-0">
                              {sizeText}
                            </span>
                          )}
                          <button
                            type="button"
                            aria-label={t("planDrawer.removeAttachmentAria", {
                              name: label,
                              defaultValue: `Remove ${label}`,
                            })}
                            onClick={() =>
                              setAttachments((prev) =>
                                prev.filter((_, i) => i !== idx),
                              )
                            }
                            className="text-muted-foreground hover:text-foreground cursor-pointer"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div
                  onClick={() => topicInputRef.current?.focus()}
                  className="flex items-start gap-2 px-3.5 pt-3 pb-2 cursor-text"
                >
                  <input
                    ref={fileInputRef}
                    data-testid="captain-plan-file-input"
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      if (e.target.files) {
                        void handleAttachFiles(e.target.files);
                        e.target.value = "";
                      }
                    }}
                  />
                  <textarea
                    ref={topicInputRef}
                    id="captain-plan-topic-input"
                    data-testid="captain-plan-topic-input"
                    rows={4}
                    spellCheck={true}
                    data-allow-native-context-menu="true"
                    value={topic}
                    onChange={(e) => {
                      const next = e.target.value;
                      setTopic(next);
                      setTopicCursor(e.target.selectionStart ?? next.length);
                    }}
                    onClick={(e) => {
                      setTopicCursor(
                        e.currentTarget.selectionStart ??
                          e.currentTarget.value.length,
                      );
                    }}
                    onKeyUp={(e) => {
                      setTopicCursor(
                        e.currentTarget.selectionStart ??
                          e.currentTarget.value.length,
                      );
                    }}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                        e.preventDefault();
                        void handleStartPlanning();
                      }
                    }}
                    onPaste={(e) => {
                      const files = extractClipboardFiles(e.clipboardData);
                      if (files.length > 0) {
                        e.preventDefault();
                        void handleAttachFiles(files);
                      }
                    }}
                    placeholder={t(
                      `planDrawer.modes.${selectedModeMeta.id}.placeholder`,
                      {
                        defaultValue: selectedModeMeta.placeholder,
                      },
                    )}
                    className="flex-1 min-w-0 bg-transparent text-sm sm:text-xs text-foreground placeholder:text-muted-foreground focus:outline-none resize-y min-h-[88px] max-h-[220px] leading-relaxed whitespace-pre-wrap break-words"
                  />
                  {topic.length > 0 && !creating && (
                    <button
                      type="button"
                      aria-label={t("planDrawer.clearDraftAria", {
                        defaultValue: "Clear message",
                      })}
                      title={t("planDrawer.clearDraftAria", {
                        defaultValue: "Clear message",
                      })}
                      onClick={(e) => {
                        e.stopPropagation();
                        setTopic("");
                        setTopicCursor(0);
                        topicInputRef.current?.focus();
                      }}
                      className="inline-flex items-center justify-center rounded-full shrink-0 text-muted-foreground hover:text-foreground hover:bg-accent/80 h-7 w-7 -mr-1 -my-0.5 transition-colors cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                {/* Focused Composer Toolbar (Attach · Model · Voice · Start Planning) */}
                <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 sm:px-3 pb-2.5 pt-1 text-[11px] sm:text-xs">
                  <div className="flex items-center gap-1 min-w-0">
                    <button
                      type="button"
                      data-testid="captain-plan-attach-btn"
                      aria-label={t("planDrawer.attachFiles", {
                        defaultValue: "Attach files or images",
                      })}
                      title={t("planDrawer.attachFiles", {
                        defaultValue: "Attach files or images",
                      })}
                      disabled={creating}
                      onClick={() => fileInputRef.current?.click()}
                      className="h-8 w-8 sm:h-7 sm:w-7 inline-flex items-center justify-center rounded-md hover:bg-accent text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    >
                      <Paperclip className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5 ml-auto">
                    {modelOption && modelChoices.length > 0 && (
                      <SearchableConfigSelect
                        id="captain-plan-model-select"
                        dataTestId="captain-plan-model-select"
                        ariaLabel={t("planDrawer.modelAria", {
                          defaultValue: "Select model",
                        })}
                        optionName={t("planDrawer.modelOptionName", {
                          defaultValue: modelOption.name || "Model",
                        })}
                        optionId={modelOption.id}
                        optionCategory={modelOption.category ?? "model"}
                        choices={modelChoices}
                        value={selectedModelValue}
                        onChange={(val) => {
                          hasManualModelSelectionRef.current = true;
                          setSelectedModelValue(val);
                        }}
                        placeholder={t("planDrawer.modelPlaceholder", {
                          defaultValue: "Model",
                        })}
                        variant="compact"
                        triggerClassName="w-auto max-w-[180px] h-7 px-2 rounded-md border-border/70 bg-muted/40 hover:bg-accent/70 text-[11px] font-medium text-foreground"
                        disabled={creating}
                      />
                    )}

                    {effectiveVoiceSupported && (
                      <VoiceInputButton
                        ref={voiceInputRef}
                        sessionId={captainSession.id}
                        disabled={creating}
                        liveStreaming={voiceLiveStreaming}
                        onTranscript={handleVoiceTranscript}
                        onNotice={handleVoiceNotice}
                        onVoiceStateChange={setVoiceState}
                        className="h-7 w-7 rounded-md"
                      />
                    )}

                    <button
                      type="button"
                      data-testid="captain-plan-start-btn"
                      disabled={!canStartPlanning}
                      onClick={() => void handleStartPlanning()}
                      className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-md bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
                    >
                      {creating ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {creating
                          ? t("planDrawer.starting")
                          : t("planDrawer.startPlanning")}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 px-0.5">
                <span className="text-[11px] text-muted-foreground">
                  {loading
                    ? t("planDrawer.loadingDrafts")
                    : t("planDrawer.ctrlEnterHint")}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <>
            {/* Compact Active Draft Context Strip */}
            <div className="shrink-0 flex items-center justify-between gap-2 px-4 py-1.5 border-b border-border/60 bg-muted/25 text-[11px] text-muted-foreground">
              <div className="flex items-center gap-1.5 min-w-0">
                <Compass className="h-3 w-3 text-primary shrink-0" />
                <span className="truncate font-medium text-foreground/90">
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
