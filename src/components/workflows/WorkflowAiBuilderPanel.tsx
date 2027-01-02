import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronRight,
  Cpu,
  Info,
  Lightbulb,
  Loader2,
  RotateCcw,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  GeneratedWorkflowResult,
  PromptAttachment,
  SessionConfigOption,
  WorkflowAiAttachment,
  WorkflowAiConversationTurn,
  WorkflowAiOutcome,
  WorkflowAiProgressEvent,
  WorkflowAiQuestion,
  WorkflowDefinition,
  WorkflowFormat,
  WorkflowStepKind,
  WorkflowValidationDiagnostic,
} from "../../types";
import {
  generateWorkflowWithAi,
  onWorkflowAiProgress,
} from "../../api";
import { cn } from "../../lib/utils";
import {
  processFilesToAttachments,
  serializePromptAttachmentsForAi,
} from "../../utils/attachments";
import {
  extractDroppedFiles,
  hasDraggedFiles,
} from "../../utils/fileDrop";
import { findReasoningConfigOption } from "../../utils/workflowConfigOptions";
import {
  QuestionChoiceCard,
  type ParsedQuestion,
} from "../QuestionChoiceCard";
import SessionComposer from "../SessionComposer";
import type { UnifiedModelPickerProps } from "../UnifiedModelPicker";
import {
  findModelConfigOption,
  parseAgentDefaultConfigOptions,
} from "./workflowAgentBinding";
import {
  useWorkflowAgentCatalogs,
  type CatalogProbeRequest,
} from "./useWorkflowAgentCatalogs";

export interface WorkflowAiBuilderPanelProps {
  open: boolean;
  onCollapse: () => void;
  projectId?: string | null;
  /** Display name of the attached project, shown as a header chip when present. */
  projectName?: string | null;
  currentYaml: string;
  workflowFormat: WorkflowFormat;
  /** True when refining an existing or modified workflow draft rather than creating from scratch. */
  isRefineMode: boolean;
  agentConnections?: AgentConnection[];
  defaultAgentConnectionId?: string | null;
  /** Incrementing token that requests focus on the prompt textarea when opened. */
  focusToken?: number;
  /** Applies AI output to the editor without auto-saving and snapshots pre-generation YAML. */
  onApplyGenerated: (result: GeneratedWorkflowResult) => void;
  /** Whether a pre-generation snapshot exists for 1-click Undo / Revert. */
  canUndo: boolean;
  /** Restores the exact pre-generation YAML and editor state. */
  onUndo: () => void;
  /** Optional status notice shown right after Undo / Revert; clears pending draft state. */
  revertedNotice?: string | null;
  onDismissRevertedNotice?: () => void;
}

export interface WorkflowAiCollapsedBannerProps {
  lastResult: GeneratedWorkflowResult | null;
  canUndo: boolean;
  onUndo: () => void;
  onDismissLastResult: () => void;
  revertedNotice?: string | null;
  onDismissRevertedNotice?: () => void;
}

interface AiTurnContext {
  agentConnectionId: string | null;
  configOptions: Record<string, string>;
  attachments: WorkflowAiAttachment[];
}

interface AiChatTurn {
  id: string;
  prompt: string;
  status:
    | "pending"
    | "result"
    | "unsupported"
    | "invalid"
    | "error"
    | "questions";
  progress: WorkflowAiProgressEvent | null;
  result: GeneratedWorkflowResult | null;
  errorMessage: string | null;
  applied: boolean;
  questionsAnswered?: boolean;
  context: AiTurnContext;
}

interface DraftCounts {
  stages: number;
  steps: number;
  agent: number;
  check: number;
  human_gate: number;
  loop: number;
}

const EMPTY_AGENTS: AgentConnection[] = [];
const EMPTY_CONFIG_OPTIONS: SessionConfigOption[] = [];
const EMPTY_AI_ATTACHMENTS: WorkflowAiAttachment[] = [];
const FALLBACK_REPAIR_ATTEMPT_CAP = 3;
const MAX_HISTORY_TURNS = 8;
const EMPTY_SUGGESTIONS: string[] = [];

function resolveDefaultAiAgent(
  agents: AgentConnection[],
  defaultAgentConnectionId: string | null | undefined,
): AgentConnection | null {
  const id = (defaultAgentConnectionId ?? "").trim();
  if (!id) return null;
  return agents.find((agent) => agent.id === id) ?? null;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim()) return err.trim();
  return "Unknown error";
}

function createRequestId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `wf-ai-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function resolveOutcome(result: GeneratedWorkflowResult): WorkflowAiOutcome {
  if (
    result.outcome === "unsupported" ||
    result.outcome === "invalid" ||
    result.outcome === "generated" ||
    result.outcome === "needsInput"
  ) {
    return result.outcome;
  }
  return result.valid ? "generated" : "invalid";
}

function resolveQuestions(result: GeneratedWorkflowResult): WorkflowAiQuestion[] {
  if (!Array.isArray(result.questions)) return [];
  return result.questions.filter(
    (question): question is WorkflowAiQuestion =>
      Boolean(question) &&
      typeof question.question === "string" &&
      question.question.trim().length > 0,
  );
}

function mapQuestionsToParsed(
  questions: WorkflowAiQuestion[],
): ParsedQuestion[] {
  return questions.map((question) => {
    const options = (Array.isArray(question.options) ? question.options : [])
      .map((option) => {
        if (!option || typeof option.label !== "string") return "";
        const label = option.label.trim();
        const description =
          typeof option.description === "string"
            ? option.description.trim()
            : "";
        if (!label) return "";
        return description ? `${label} — ${description}` : label;
      })
      .filter((option) => option.length > 0);
    const header =
      typeof question.header === "string" ? question.header.trim() : "";
    return {
      ...(header ? { header } : {}),
      question: question.question,
      options,
      isMultiSelect: Boolean(question.multiSelect),
    };
  });
}

function buildClarificationFollowUpPrompt(
  questions: ParsedQuestion[],
  answer: string,
): string {
  if (questions.length === 1) {
    return `Answers to your clarifying question:\n${questions[0].question.trim()}: ${answer}`;
  }
  return `Answers to your clarifying questions:\n${answer}`;
}

function formatQuestionsForHistory(questions: WorkflowAiQuestion[]): string {
  return questions
    .map((question, index) => `${index + 1}. ${question.question.trim()}`)
    .join("\n");
}

function resolveSuggestions(result: GeneratedWorkflowResult): string[] {
  return Array.isArray(result.suggestions)
    ? result.suggestions.filter(
        (item): item is string =>
          typeof item === "string" && item.trim().length > 0,
      )
    : EMPTY_SUGGESTIONS;
}

function resolveDiagnostics(
  result: GeneratedWorkflowResult,
): WorkflowValidationDiagnostic[] {
  return Array.isArray(result.diagnostics) ? result.diagnostics : [];
}

function resolveStackSignals(result: GeneratedWorkflowResult): string[] {
  return Array.isArray(result.stackSignals) ? result.stackSignals : [];
}

function computeDraftCounts(
  definition: WorkflowDefinition | null | undefined,
): DraftCounts | null {
  if (!definition || !Array.isArray(definition.stages)) return null;
  const counts: DraftCounts = {
    stages: definition.stages.length,
    steps: 0,
    agent: 0,
    check: 0,
    human_gate: 0,
    loop: 0,
  };
  for (const stage of definition.stages) {
    const steps = Array.isArray(stage.steps) ? stage.steps : [];
    for (const step of steps) {
      counts.steps += 1;
      switch (step.kind) {
        case "agent":
          counts.agent += 1;
          break;
        case "check":
          counts.check += 1;
          break;
        case "human_gate":
          counts.human_gate += 1;
          break;
        case "loop":
          counts.loop += 1;
          break;
        default:
          break;
      }
    }
  }
  return counts;
}

export function WorkflowAiBuilderPanel({
  open,
  onCollapse,
  projectId = null,
  projectName = null,
  currentYaml,
  workflowFormat,
  isRefineMode,
  agentConnections = EMPTY_AGENTS,
  defaultAgentConnectionId = null,
  focusToken = 0,
  onApplyGenerated,
  canUndo,
  onUndo,
  revertedNotice = null,
  onDismissRevertedNotice,
}: WorkflowAiBuilderPanelProps) {
  const { t } = useTranslation("workflows");

  const [prompt, setPrompt] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState<string>(() => {
    if (
      defaultAgentConnectionId &&
      agentConnections.some((a) => a.id === defaultAgentConnectionId)
    ) {
      return defaultAgentConnectionId;
    }
    return "";
  });
  const [selectedConfigOptions, setSelectedConfigOptions] = useState<
    Record<string, string>
  >(() => {
    const initialAgent = resolveDefaultAiAgent(
      agentConnections,
      defaultAgentConnectionId,
    );
    return initialAgent ? parseAgentDefaultConfigOptions(initialAgent) : {};
  });
  const [attachments, setAttachments] = useState<PromptAttachment[]>([]);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(
    null,
  );
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [turns, setTurns] = useState<AiChatTurn[]>([]);
  const [pendingDraft, setPendingDraft] = useState<string | null>(null);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [clarifyFirst, setClarifyFirst] = useState(true);
  const [showKeyboardHints, setShowKeyboardHints] = useState(true);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composerMenuRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const promptRef = useRef("");
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const requestSeqRef = useRef(0);
  const threadScrollRef = useRef<HTMLDivElement | null>(null);
  const [showThreadScrollCue, setShowThreadScrollCue] = useState(false);

  useEffect(() => {
    const el = threadScrollRef.current;
    if (!el) return;
    const update = () => {
      setShowThreadScrollCue(
        el.scrollHeight - el.scrollTop - el.clientHeight > 4,
      );
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    resizeObserver?.observe(el);
    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(update)
        : null;
    mutationObserver?.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("scroll", update);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, []);
  const activeTurnIdRef = useRef<string | null>(null);
  const activeRequestIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const previousRevertedNoticeRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      activeTurnIdRef.current = null;
      activeRequestIdRef.current = null;
    };
  }, []);

  // Desktop-only shortcut hints: hide them on narrow or touch-first viewports.
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia(
      "(min-width: 640px) and (hover: hover) and (pointer: fine)",
    );
    const update = () => setShowKeyboardHints(media.matches);
    update();
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", update);
      return () => media.removeEventListener("change", update);
    }
    return undefined;
  }, []);

  // Sync default agent selection if available connections change.
  useEffect(() => {
    if (selectedAgentId && agentConnections.some((a) => a.id === selectedAgentId)) {
      return;
    }
    if (
      defaultAgentConnectionId &&
      agentConnections.some((a) => a.id === defaultAgentConnectionId)
    ) {
      setSelectedAgentId(defaultAgentConnectionId);
      const defaultAgent = resolveDefaultAiAgent(
        agentConnections,
        defaultAgentConnectionId,
      );
      setSelectedConfigOptions(
        defaultAgent ? parseAgentDefaultConfigOptions(defaultAgent) : {},
      );
      return;
    }
    setSelectedAgentId("");
  }, [agentConnections, defaultAgentConnectionId, selectedAgentId]);

  // Focus prompt textarea whenever explicitly requested and panel is open.
  useEffect(() => {
    if (!open || focusToken <= 0) return;
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, focusToken]);

  // Subscribe to backend generation/repair progress events for the active request.
  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | null = null;
    void onWorkflowAiProgress((event) => {
      if (!mountedRef.current) return;
      const activeRequestId = activeRequestIdRef.current;
      const activeTurnId = activeTurnIdRef.current;
      if (!activeRequestId || !activeTurnId) return;
      if (event.requestId && event.requestId !== activeRequestId) return;
      setTurns((prev) =>
        prev.map((turn) =>
          turn.id === activeTurnId && turn.status === "pending"
            ? { ...turn, progress: event }
            : turn,
        ),
      );
    })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {
        // Progress events are best-effort; fall back to the local generating state.
      });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // After Undo/Revert, clear stale unapplied draft state so follow-ups target editor YAML.
  useEffect(() => {
    if (revertedNotice && revertedNotice !== previousRevertedNoticeRef.current) {
      setPendingDraft(null);
      setTurns((prev) =>
        prev.map((turn) => (turn.applied ? { ...turn, applied: false } : turn)),
      );
    }
    previousRevertedNoticeRef.current = revertedNotice;
  }, [revertedNotice]);

  useEffect(() => {
    threadEndRef.current?.scrollIntoView({ block: "end" });
  }, [turns]);

  useEffect(() => {
    promptRef.current = prompt;
  }, [prompt]);

  const starterChips = useMemo(
    () => [
      {
        key: "ci-gate",
        label: t("editor.aiBuilder.starters.ciGateLabel"),
        prompt: t("editor.aiBuilder.starters.ciGatePrompt"),
      },
      {
        key: "parallel-pr",
        label: t("editor.aiBuilder.starters.parallelPrLabel"),
        prompt: t("editor.aiBuilder.starters.parallelPrPrompt"),
      },
      {
        key: "bugfix-verify",
        label: t("editor.aiBuilder.starters.bugfixVerifyLabel"),
        prompt: t("editor.aiBuilder.starters.bugfixVerifyPrompt"),
      },
    ],
    [t],
  );

  const isGenerating = turns.some((turn) => turn.status === "pending");
  const hasTurns = turns.length > 0;
  const effectiveRefineMode = isRefineMode || pendingDraft !== null;

  const effectiveAgentId =
    selectedAgentId.trim() || defaultAgentConnectionId?.trim() || null;
  const probeRequests = useMemo<CatalogProbeRequest[]>(
    () => (effectiveAgentId ? [{ agentConnectionId: effectiveAgentId }] : []),
    [effectiveAgentId],
  );
  const { getProbe } = useWorkflowAgentCatalogs({
    enabled: open,
    requests: probeRequests,
    defaultAgentConnectionId,
  });
  const aiProbe = getProbe(probeRequests[0] ?? null);
  const probeOptions =
    aiProbe.status === "ready" ? aiProbe.options : EMPTY_CONFIG_OPTIONS;
  const probeModelOption = useMemo(
    () => findModelConfigOption(probeOptions),
    [probeOptions],
  );
  const probeReasoningOption = useMemo(
    () => findReasoningConfigOption(probeOptions, probeModelOption),
    [probeOptions, probeModelOption],
  );
  const pickerConfigOptions = useMemo<SessionConfigOption[]>(() => {
    if (probeOptions.length === 0) return [];
    return probeOptions.map((option) => {
      const override = selectedConfigOptions[option.id];
      return override !== undefined
        ? { ...option, currentValue: override }
        : option;
    });
  }, [probeOptions, selectedConfigOptions]);

  const buildAiConfigOptions = useCallback((): Record<string, string> => {
    const result: Record<string, string> = {};
    const agent = effectiveAgentId
      ? (agentConnections.find((candidate) => candidate.id === effectiveAgentId) ??
        null)
      : null;
    const defaults = parseAgentDefaultConfigOptions(agent);
    for (const [key, value] of Object.entries(defaults)) {
      const trimmedKey = key.trim();
      const trimmedValue = value.trim();
      if (trimmedKey && trimmedValue) result[trimmedKey] = trimmedValue;
    }
    for (const [key, value] of Object.entries(selectedConfigOptions)) {
      const trimmedKey = key.trim();
      const trimmedValue = (value ?? "").trim();
      if (trimmedKey && trimmedValue) result[trimmedKey] = trimmedValue;
    }
    if (probeModelOption && result[probeModelOption.id] === undefined) {
      const current = probeModelOption.currentValue?.trim();
      if (current) result[probeModelOption.id] = current;
    }
    if (probeReasoningOption && result[probeReasoningOption.id] === undefined) {
      const current = probeReasoningOption.currentValue?.trim();
      if (current) result[probeReasoningOption.id] = current;
    }
    return result;
  }, [
    agentConnections,
    effectiveAgentId,
    probeModelOption,
    probeReasoningOption,
    selectedConfigOptions,
  ]);

  const handleSelectAgent = useCallback(
    (agentId: string) => {
      setSelectedAgentId(agentId);
      const targetId =
        agentId.trim() || defaultAgentConnectionId?.trim() || "";
      const agent = targetId
        ? (agentConnections.find((candidate) => candidate.id === targetId) ??
          null)
        : null;
      setSelectedConfigOptions(
        agent ? parseAgentDefaultConfigOptions(agent) : {},
      );
    },
    [agentConnections, defaultAgentConnectionId],
  );

  const modelPickerProps: UnifiedModelPickerProps = {
    agents: agentConnections,
    selectedAgentId,
    isConnectingAgent: aiProbe.status === "loading",
    configOptions: pickerConfigOptions,
    disabled: isGenerating,
    align: "left",
    open: pickerOpen,
    onOpenChange: setPickerOpen,
    onSelectAgent: handleSelectAgent,
    onChangeConfigOption: (configId, value) => {
      setSelectedConfigOptions((prev) => {
        const next = { ...prev };
        if (value.trim()) next[configId] = value;
        else delete next[configId];
        return next;
      });
    },
    onManageAgents: () => {},
    hideManageAgents: true,
    emptyAgentLabel: t("editor.aiBuilder.agentDefault"),
  };

  const handleComposerDragEnter = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setIsDraggingFiles(true);
    },
    [],
  );
  const handleComposerDragOver = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    [],
  );
  const handleComposerDragLeave = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setIsDraggingFiles(false);
    },
    [],
  );

  const handleAttachFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      const result = await processFilesToAttachments(list, undefined, {
        inlineOnly: true,
      });
      if (!mountedRef.current) return;
      if (result.loaded.length > 0) {
        setAttachments((prev) => [...prev, ...result.loaded]);
      }
      const notices: string[] = [];
      if (result.oversizedNames.length > 0) {
        notices.push(
          t("editor.aiBuilder.attachmentsTooLarge", {
            names: result.oversizedNames.join(", "),
          }),
        );
      }
      if (result.failedNames.length > 0) {
        notices.push(
          t("editor.aiBuilder.attachmentsReadFailed", {
            names: result.failedNames.join(", "),
          }),
        );
      }
      setAttachmentNotice(notices.length > 0 ? notices.join(" ") : null);
    },
    [t],
  );

  const handleComposerDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!hasDraggedFiles(event.dataTransfer)) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setIsDraggingFiles(false);
      const { files } = extractDroppedFiles(event.dataTransfer);
      if (files.length > 0) {
        void handleAttachFiles(files);
      }
    },
    [handleAttachFiles],
  );

  const buildConversationHistory = useCallback(
    (previousTurns: AiChatTurn[]): WorkflowAiConversationTurn[] => {
      const history: WorkflowAiConversationTurn[] = [];
      for (const turn of previousTurns) {
        history.push({ role: "user", content: turn.prompt });
        if (!turn.result) continue;
        if (turn.status === "result") {
          const text = turn.result.summary?.trim();
          if (text) history.push({ role: "assistant", content: text });
        } else if (turn.status === "invalid" || turn.status === "unsupported") {
          const text = (
            turn.result.assistantMessage ||
            turn.result.summary ||
            ""
          ).trim();
          if (text) history.push({ role: "assistant", content: text });
        } else if (turn.status === "questions") {
          const questions = resolveQuestions(turn.result);
          const text =
            questions.length > 0
              ? formatQuestionsForHistory(questions)
              : (turn.result.summary?.trim() || "");
          if (text) history.push({ role: "assistant", content: text });
        }
      }
      return history.slice(-MAX_HISTORY_TURNS);
    },
    [],
  );

  const startTurn = useCallback(
    (
      turnId: string,
      trimmedPrompt: string,
      baseTurns: AiChatTurn[],
      options: {
        existingTurn: boolean;
        clearPromptOnSuccess: boolean;
        forceDraft?: boolean;
        context: AiTurnContext;
      },
    ) => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      const requestId = createRequestId();
      activeTurnIdRef.current = turnId;
      activeRequestIdRef.current = requestId;

      const history = buildConversationHistory(baseTurns);
      const refineSource =
        pendingDraft ??
        (isRefineMode && currentYaml.trim() ? currentYaml : null);
      const sanitizedConfigOptions: Record<string, string> = {};
      for (const [key, value] of Object.entries(
        options.context.configOptions ?? {},
      )) {
        const trimmedKey = key.trim();
        const trimmedValue = (value ?? "").trim();
        if (trimmedKey && trimmedValue) {
          sanitizedConfigOptions[trimmedKey] = trimmedValue;
        }
      }
      const turnAttachments =
        options.context.attachments ?? EMPTY_AI_ATTACHMENTS;
      const initialProgress: WorkflowAiProgressEvent = {
        requestId,
        phase: "generating",
        attempt: 0,
        maxRepairAttempts: FALLBACK_REPAIR_ATTEMPT_CAP,
      };

      setPromptError(null);
      onDismissRevertedNotice?.();
      setTurns((prev) => {
        if (options.existingTurn) {
          return prev.map((turn) =>
            turn.id === turnId
              ? {
                  ...turn,
                  status: "pending",
                  progress: initialProgress,
                  result: null,
                  errorMessage: null,
                  applied: false,
                  context: options.context,
                }
              : turn,
          );
        }
        return [
          ...prev,
          {
            id: turnId,
            prompt: trimmedPrompt,
            status: "pending",
            progress: initialProgress,
            result: null,
            errorMessage: null,
            applied: false,
            context: options.context,
          },
        ];
      });

      void (async () => {
        try {
          const result = await generateWorkflowWithAi({
            projectId: projectId ?? null,
            prompt: trimmedPrompt,
            currentYaml: refineSource,
            format: workflowFormat,
            agentConnectionId: options.context.agentConnectionId,
            ...(Object.keys(sanitizedConfigOptions).length > 0
              ? { configOptions: sanitizedConfigOptions }
              : {}),
            attachments: turnAttachments,
            requestId,
            clarifyFirst: options.forceDraft ? false : clarifyFirst,
            ...(history.length > 0 ? { history } : {}),
          });

          if (!mountedRef.current || seq !== requestSeqRef.current) {
            return;
          }
          const outcome = resolveOutcome(result);
          const questionCount = resolveQuestions(result).length;
          const nextStatus: AiChatTurn["status"] =
            outcome === "unsupported"
              ? "unsupported"
              : outcome === "invalid"
                ? "invalid"
                : outcome === "needsInput"
                  ? questionCount > 0
                    ? "questions"
                    : "invalid"
                  : "result";
          if (nextStatus === "result") {
            setPendingDraft(
              result.rawContent.trim() ? result.rawContent : null,
            );
          }
          setTurns((prev) =>
            prev.map((turn) =>
              turn.id === turnId
                ? {
                    ...turn,
                    status: nextStatus,
                    result,
                    progress: null,
                  }
                : turn,
            ),
          );
          // Exhausted drafts keep the prompt editable so the user can either edit it
          // or click Retry generation (a fresh backend call with a fresh repair budget).
          if (
            nextStatus !== "invalid" &&
            (options.clearPromptOnSuccess ||
              promptRef.current.trim() === trimmedPrompt)
          ) {
            setPrompt("");
            setAttachments([]);
            setAttachmentNotice(null);
          }
        } catch (err) {
          if (!mountedRef.current || seq !== requestSeqRef.current) {
            return;
          }
          setTurns((prev) =>
            prev.map((turn) =>
              turn.id === turnId
                ? {
                    ...turn,
                    status: "error",
                    errorMessage: formatErrorMessage(err),
                    progress: null,
                  }
                : turn,
            ),
          );
        } finally {
          if (mountedRef.current && seq === requestSeqRef.current) {
            activeTurnIdRef.current = null;
            activeRequestIdRef.current = null;
          }
        }
      })();
    },
    [
      buildConversationHistory,
      clarifyFirst,
      currentYaml,
      isRefineMode,
      onDismissRevertedNotice,
      pendingDraft,
      projectId,
      workflowFormat,
    ],
  );

  const submitPrompt = useCallback(
    (rawPrompt: string) => {
      const trimmedPrompt = rawPrompt.trim();
      if (!trimmedPrompt && attachments.length === 0) {
        setPromptError(t("editor.aiBuilder.emptyPromptError"));
        textareaRef.current?.focus();
        return;
      }
      if (isGenerating) return;
      const context: AiTurnContext = {
        agentConnectionId: effectiveAgentId,
        configOptions: buildAiConfigOptions(),
        attachments: serializePromptAttachmentsForAi(attachments),
      };
      const turnId = `ai-turn-${requestSeqRef.current + 1}-${Date.now()}`;
      startTurn(turnId, trimmedPrompt, turns, {
        existingTurn: false,
        clearPromptOnSuccess: true,
        context,
      });
    },
    [
      attachments,
      buildAiConfigOptions,
      effectiveAgentId,
      isGenerating,
      startTurn,
      t,
      turns,
    ],
  );

  const handleComposerKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key !== "Enter" || event.shiftKey) return;
      if (event.nativeEvent?.isComposing) return;
      event.preventDefault();
      void submitPrompt(prompt);
    },
    [prompt, submitPrompt],
  );

  const handleComposerClearInput = useCallback(() => {
    setPrompt("");
    setPromptError(null);
  }, []);

  const handleRetry = useCallback(
    (turn: AiChatTurn) => {
      if (isGenerating) return;
      startTurn(
        turn.id,
        turn.prompt,
        turns.filter((existing) => existing.id !== turn.id),
        {
          existingTurn: true,
          clearPromptOnSuccess: false,
          context: turn.context,
        },
      );
    },
    [isGenerating, startTurn, turns],
  );

  const cancelPendingTurn = useCallback(() => {
    requestSeqRef.current += 1;
    activeTurnIdRef.current = null;
    activeRequestIdRef.current = null;
    setTurns((prev) => prev.filter((turn) => turn.status !== "pending"));
  }, []);

  const handleCancel = useCallback(() => {
    cancelPendingTurn();
  }, [cancelPendingTurn]);

  const handleQuestionAnswers = useCallback(
    (turn: AiChatTurn, rawAnswer: string) => {
      if (isGenerating) return;
      const answer = rawAnswer.trim();
      if (!answer) return;
      const questions = mapQuestionsToParsed(
        turn.result ? resolveQuestions(turn.result) : [],
      );
      const followUpPrompt = buildClarificationFollowUpPrompt(
        questions,
        answer,
      );
      const turnId = `ai-turn-${requestSeqRef.current + 1}-${Date.now()}`;
      setTurns((prev) =>
        prev.map((existing) =>
          existing.id === turn.id
            ? { ...existing, questionsAnswered: true }
            : existing,
        ),
      );
      startTurn(turnId, followUpPrompt, turns, {
        existingTurn: false,
        clearPromptOnSuccess: false,
        forceDraft: true,
        context: turn.context,
      });
    },
    [isGenerating, startTurn, turns],
  );

  const handleClear = useCallback(() => {
    requestSeqRef.current += 1;
    activeTurnIdRef.current = null;
    activeRequestIdRef.current = null;
    setTurns([]);
    setPrompt("");
    setAttachments([]);
    setAttachmentNotice(null);
    setPendingDraft(null);
    setPromptError(null);
    setPickerOpen(false);
  }, []);

  const handleCollapse = useCallback(() => {
    cancelPendingTurn();
    onCollapse();
  }, [cancelPendingTurn, onCollapse]);

  const handlePanelKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[data-searchable-select-popover="true"]')) {
        return;
      }
      if (pickerOpen) {
        event.preventDefault();
        event.stopPropagation();
        setPickerOpen(false);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      handleCollapse();
    },
    [handleCollapse, pickerOpen],
  );

  const handleApply = useCallback(
    (turnId: string, result: GeneratedWorkflowResult) => {
      onApplyGenerated(result);
      setPendingDraft(null);
      setTurns((prev) =>
        prev.map((turn) => ({
          ...turn,
          applied: turn.id === turnId,
        })),
      );
    },
    [onApplyGenerated],
  );

  const handleUndo = useCallback(() => {
    onUndo();
    setPendingDraft(null);
    setTurns((prev) =>
      prev.map((turn) => (turn.applied ? { ...turn, applied: false } : turn)),
    );
  }, [onUndo]);

  const handleSuggestionClick = useCallback((suggestion: string) => {
    setPrompt(suggestion);
    setPromptError(null);
    textareaRef.current?.focus();
  }, []);

  const kindLabel = useCallback(
    (kind: WorkflowStepKind): string => {
      switch (kind) {
        case "agent":
          return t("editor.stepKinds.agent");
        case "check":
          return t("editor.stepKinds.check");
        case "human_gate":
          return t("editor.stepKinds.human_gate");
        case "loop":
          return t("editor.stepKinds.loop");
      }
    },
    [t],
  );

  const formatDiagnosticText = useCallback(
    (diagnostic: WorkflowValidationDiagnostic): string => {
      const location = diagnostic.path?.trim();
      const lineLabel =
        typeof diagnostic.line === "number"
          ? t("editor.validation.lineNumber", { line: diagnostic.line })
          : null;
      const prefix = [location, lineLabel].filter(Boolean).join(" · ");
      return prefix ? `${prefix}: ${diagnostic.message}` : diagnostic.message;
    },
    [t],
  );

  const renderDraftCard = (
    turn: AiChatTurn,
    result: GeneratedWorkflowResult,
  ) => {
    const diagnostics = resolveDiagnostics(result);
    const warnings = diagnostics.filter((d) => d.severity === "warning");
    const signals = resolveStackSignals(result);
    const definition = result.definition ?? null;
    const counts = computeDraftCounts(definition);
    const name = definition?.name?.trim() || t("editor.aiBuilder.resultTitle");
    const canApply = result.rawContent.trim().length > 0;
    const applyDisabled = turn.applied || isGenerating || !canApply;
    const applyLabel = turn.applied
      ? t("editor.aiBuilder.appliedState")
      : isRefineMode
        ? t("editor.aiBuilder.applyChanges")
        : t("editor.aiBuilder.insertWorkflow");
    const kindCounts: Array<{ kind: WorkflowStepKind; count: number }> = counts
      ? [
          { kind: "agent" as const, count: counts.agent },
          { kind: "check" as const, count: counts.check },
          { kind: "human_gate" as const, count: counts.human_gate },
          { kind: "loop" as const, count: counts.loop },
        ].filter((entry) => entry.count > 0)
      : [];

    return (
      <div
        data-testid="workflow-ai-result-card"
        className="min-w-0 overflow-hidden rounded-xl border border-loop/35 bg-card text-foreground"
      >
        <div className="flex flex-wrap items-center gap-1.5 border-b border-loop/25 bg-loop/10 px-3 py-2 min-w-0">
          <CheckCircle2
            className="h-3.5 w-3.5 shrink-0 text-success"
            aria-hidden="true"
          />
          <span
            data-testid="workflow-ai-result-name"
            className="text-xs font-bold text-foreground min-w-0 break-words"
          >
            {name}
          </span>
          <span className="inline-flex items-center h-5 px-1.5 rounded-full border border-success/40 bg-background/70 text-[10px] font-semibold text-success whitespace-nowrap">
            {t("editor.aiBuilder.resultValidBadge")}
          </span>
          {result.repairAttempts > 0 && (
            <span
              data-testid="workflow-ai-repair-badge"
              className="inline-flex items-center gap-1 h-5 px-1.5 rounded-full border border-loop/35 bg-loop/10 text-loop text-[10px] font-semibold whitespace-nowrap"
            >
              <Wrench className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
              <span>
                {t("editor.aiBuilder.repairedBadge", {
                  count: result.repairAttempts,
                })}
              </span>
            </span>
          )}
          <span className="inline-flex items-center h-5 px-1.5 rounded-full border border-border bg-muted/60 text-muted-foreground text-[10px] font-semibold whitespace-nowrap">
            {t("editor.aiBuilder.notSavedBadge")}
          </span>
        </div>

        <div className="space-y-2 px-3 py-2.5 min-w-0">
          <p
            data-testid="workflow-ai-result-summary"
            className="text-xs leading-relaxed text-foreground/90 break-words"
          >
            {result.summary?.trim() || t("editor.aiBuilder.resultTitle")}
          </p>

          {counts && (
            <div
              data-testid="workflow-ai-result-stats"
              className="flex flex-wrap items-center gap-1 min-w-0"
            >
              <span className="inline-flex items-center h-5 px-2 rounded-full border border-primary/35 bg-primary/10 text-primary text-[10.5px] font-semibold whitespace-nowrap">
                {t("editor.aiBuilder.stagesCount", { count: counts.stages })}
              </span>
              <span className="inline-flex items-center h-5 px-2 rounded-full border border-primary/35 bg-primary/10 text-primary text-[10.5px] font-semibold whitespace-nowrap">
                {t("editor.aiBuilder.stepsCount", { count: counts.steps })}
              </span>
              {kindCounts.map((entry) => (
                <span
                  key={entry.kind}
                  className="inline-flex items-center h-5 px-2 rounded-full border border-border bg-background text-[10.5px] font-medium text-foreground/85 whitespace-nowrap"
                >
                  {kindLabel(entry.kind)} · {entry.count}
                </span>
              ))}
            </div>
          )}

          {definition && definition.stages.length > 0 && (
            <ol
              aria-label={t("editor.aiBuilder.stageListAria")}
              className="overflow-hidden rounded-lg border border-border bg-background/60 divide-y divide-border"
            >
              {definition.stages.map((stage, index) => (
                <li
                  key={stage.id || `${index}`}
                  className="flex items-center gap-2 px-2.5 py-1.5 min-w-0"
                >
                  <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-loop/30 bg-loop/10 text-[10px] font-bold text-loop">
                    {index + 1}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground">
                    {stage.name || stage.id}
                  </span>
                  <span className="shrink-0 text-[10px] text-muted-foreground whitespace-nowrap">
                    {t("editor.aiBuilder.stepsCount", {
                      count: Array.isArray(stage.steps) ? stage.steps.length : 0,
                    })}
                  </span>
                </li>
              ))}
            </ol>
          )}

          {warnings.length > 0 && (
            <div
              data-testid="workflow-ai-result-warnings"
              className="space-y-1 min-w-0"
            >
              <div className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-warning">
                <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>
                  {t("editor.aiBuilder.warningsHeading")} · {warnings.length}
                </span>
              </div>
              <ul className="space-y-1">
                {warnings.map((diagnostic, index) => (
                  <li
                    key={`${diagnostic.code}-${index}`}
                    className="flex items-start gap-1.5 text-[11px] leading-snug text-warning min-w-0"
                  >
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-warning" />
                    <span className="min-w-0 break-words">
                      {formatDiagnosticText(diagnostic)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {signals.length > 0 && (
            <div
              data-testid="workflow-ai-stack-signals"
              className="flex flex-wrap items-center gap-1 min-w-0"
            >
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-muted-foreground">
                <Cpu className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t("editor.aiBuilder.detectedStackLabel")}</span>
              </span>
              {signals.map((signal) => (
                <span
                  key={signal}
                  className="inline-flex items-center h-5 px-2 rounded-full border border-border bg-background text-[10px] font-mono font-medium text-foreground/85 max-w-full truncate"
                >
                  {signal}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border bg-muted/30 px-3 py-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            {turn.applied && canUndo && (
              <button
                type="button"
                data-testid="workflow-ai-undo-btn"
                aria-label={t("editor.aiBuilder.undoRevertAria")}
                onClick={handleUndo}
                className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-border bg-background hover:bg-accent text-[11px] font-semibold text-foreground transition-colors cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t("editor.aiBuilder.undoRevert")}</span>
              </button>
            )}
          </div>
          <button
            type="button"
            data-testid="workflow-ai-apply-btn"
            aria-label={t("editor.aiBuilder.applyAria")}
            disabled={applyDisabled}
            onClick={() => handleApply(turn.id, result)}
            className={cn(
              "inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap min-w-0",
              turn.applied
                ? "border border-success/40 bg-success/10 text-success cursor-default"
                : "bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed",
            )}
          >
            {turn.applied ? (
              <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            )}
            <span className="min-w-0 truncate">{applyLabel}</span>
          </button>
        </div>
      </div>
    );
  };

  const renderExhaustedCard = (turn: AiChatTurn, result: GeneratedWorkflowResult) => (
    <div
      data-testid="workflow-ai-exhausted-card"
      className="min-w-0 overflow-hidden rounded-xl border border-warning/45 bg-warning/10 text-foreground"
    >
      <div className="flex flex-wrap items-center gap-1.5 border-b border-warning/30 px-3 py-2 min-w-0">
        <AlertCircle
          className="h-3.5 w-3.5 shrink-0 text-warning"
          aria-hidden="true"
        />
        <span
          data-testid="workflow-ai-exhausted-title"
          className="text-xs font-bold text-foreground min-w-0 break-words"
        >
          {t("editor.aiBuilder.exhaustedTitle")}
        </span>
        <span className="inline-flex items-center h-5 px-1.5 rounded-full border border-warning/40 bg-background/70 text-[10px] font-semibold text-warning whitespace-nowrap">
          {t("editor.aiBuilder.exhaustedBadge")}
        </span>
      </div>
      <div className="space-y-1.5 px-3 py-2.5 min-w-0">
        <p
          data-testid="workflow-ai-exhausted-message"
          className="text-xs leading-relaxed text-foreground/90 break-words"
        >
          {result.assistantMessage?.trim() ||
            t("editor.aiBuilder.invalidFallbackMessage")}
        </p>
        <p className="text-[11px] leading-relaxed text-muted-foreground break-words">
          {t("editor.aiBuilder.exhaustedHint")}
        </p>
      </div>
      <div className="flex items-center justify-end gap-1.5 border-t border-warning/25 bg-background/40 px-3 py-2 min-w-0">
        <button
          type="button"
          data-testid="workflow-ai-retry-generation-btn"
          aria-label={t("editor.aiBuilder.retryGenerationAria")}
          disabled={isGenerating}
          onClick={() => handleRetry(turn)}
          className="inline-flex items-center justify-center gap-1.5 h-8 px-3.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold shadow-sm transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
        >
          <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{t("editor.aiBuilder.retryGenerationAction")}</span>
        </button>
      </div>
    </div>
  );

  const renderTurn = (turn: AiChatTurn) => {
    const parsedQuestions =
      turn.status === "questions" && turn.result
        ? mapQuestionsToParsed(resolveQuestions(turn.result))
        : [];
    const progress =
      turn.progress ??
      ({
        requestId: null,
        phase: "generating",
        attempt: 0,
        maxRepairAttempts: FALLBACK_REPAIR_ATTEMPT_CAP,
      } as WorkflowAiProgressEvent);
    const progressLabel =
      progress.phase === "repairing"
        ? t("editor.aiBuilder.repairingProgress", {
            attempt: progress.attempt,
            max: progress.maxRepairAttempts,
          })
        : t("editor.aiBuilder.generating");
    const repairPips =
      progress.phase === "repairing"
        ? Math.max(progress.maxRepairAttempts, 1)
        : 0;

    return (
      <div key={turn.id} className="space-y-2 min-w-0">
        <div className="flex justify-end min-w-0">
          <div
            data-testid="workflow-ai-user-message"
            aria-label={t("editor.aiBuilder.userMessageAria")}
            className="max-w-[92%] whitespace-pre-wrap break-words rounded-xl rounded-br-sm border border-primary/25 bg-primary/10 px-3 py-2 text-xs text-foreground min-w-0"
          >
            {turn.prompt}
          </div>
        </div>

        <div className="flex items-start gap-2 min-w-0">
          <div
            aria-hidden="true"
            title={t("editor.aiBuilder.assistantLabel")}
            className="mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-loop/30 bg-loop/10 text-loop"
          >
            <Sparkles className="h-3.5 w-3.5" />
          </div>

          <div className="flex-1 min-w-0 space-y-1.5">
            {turn.status === "pending" && (
              <div
                data-testid="workflow-ai-assistant-message"
                className="rounded-xl border border-loop/30 bg-loop/10 px-3 py-2 text-xs text-foreground min-w-0"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <Loader2
                    className="h-3.5 w-3.5 shrink-0 animate-spin text-loop"
                    aria-hidden="true"
                  />
                  <span
                    data-testid="workflow-ai-progress"
                    role="status"
                    aria-live="polite"
                    className="min-w-0 break-words font-medium text-foreground"
                  >
                    {progressLabel}
                  </span>
                </div>
                {repairPips > 0 && (
                  <div
                    className="mt-1.5 flex items-center gap-1"
                    aria-hidden="true"
                  >
                    {Array.from({ length: repairPips }).map((_, index) => (
                      <span
                        key={index}
                        className={cn(
                          "h-1 flex-1 rounded-full transition-colors",
                          index < progress.attempt ? "bg-loop" : "bg-border",
                        )}
                      />
                    ))}
                  </div>
                )}
                <div className="mt-1 text-[10.5px] text-muted-foreground">
                  {t("editor.aiBuilder.progressValidating")}
                </div>
              </div>
            )}

            {turn.status === "unsupported" && turn.result && (
              <div
                data-testid="workflow-ai-assistant-message"
                className="rounded-xl border border-info/35 bg-info/10 px-3 py-2.5 text-xs text-foreground min-w-0"
              >
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                  <Info
                    className="h-3.5 w-3.5 shrink-0 text-info"
                    aria-hidden="true"
                  />
                  <span>{t("editor.aiBuilder.unsupportedTitle")}</span>
                </div>
                <p
                  data-testid="workflow-ai-unsupported-message"
                  className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground/90"
                >
                  {turn.result.assistantMessage?.trim() ||
                    turn.result.summary?.trim() ||
                    t("editor.aiBuilder.unsupportedFallbackMessage")}
                </p>
                {resolveSuggestions(turn.result).length > 0 && (
                  <div className="mt-2 space-y-1">
                    <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                      {t("editor.aiBuilder.suggestionsTitle")}
                    </div>
                    <div className="flex flex-col gap-1">
                      {resolveSuggestions(turn.result).map(
                        (suggestion, index) => (
                          <button
                            key={`${suggestion}-${index}`}
                            type="button"
                            data-testid={`workflow-ai-suggestion-${index}`}
                            onClick={() => handleSuggestionClick(suggestion)}
                            className="flex w-full items-start gap-1.5 rounded-md border border-border bg-background px-2 py-1.5 text-left text-[11px] leading-snug text-foreground transition-colors hover:border-info/45 hover:bg-info/10 cursor-pointer min-w-0"
                          >
                            <Lightbulb
                              className="mt-0.5 h-3 w-3 shrink-0 text-info"
                              aria-hidden="true"
                            />
                            <span className="min-w-0 break-words">
                              {suggestion}
                            </span>
                          </button>
                        ),
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {turn.status === "error" && (
              <div
                data-testid="workflow-ai-assistant-message"
                role="alert"
                className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger min-w-0"
              >
                <div className="flex items-start gap-1.5 min-w-0">
                  <AlertCircle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span
                    data-testid="workflow-ai-error"
                    className="min-w-0 break-words"
                  >
                    {t("editor.aiBuilder.errorPrefix", {
                      error: turn.errorMessage || "Unknown error",
                    })}
                  </span>
                </div>
                <div className="mt-1.5">
                  <button
                    type="button"
                    data-testid="workflow-ai-retry-btn"
                    disabled={isGenerating}
                    onClick={() => handleRetry(turn)}
                    className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md border border-danger/40 bg-background/80 hover:bg-background text-[11px] font-semibold text-danger transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    <RotateCcw
                      className="h-3 w-3 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{t("editor.aiBuilder.retryAction")}</span>
                  </button>
                </div>
              </div>
            )}

            {turn.status === "questions" && turn.result && (
              <div
                data-testid="workflow-ai-assistant-message"
                className="min-w-0 space-y-2"
              >
                <div className="rounded-xl border border-loop/30 bg-loop/10 px-3 py-2 text-xs text-foreground min-w-0">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-foreground">
                    <Sparkles
                      className="h-3.5 w-3.5 shrink-0 text-loop"
                      aria-hidden="true"
                    />
                    <span>{t("editor.aiBuilder.questionsTitle")}</span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                    {t("editor.aiBuilder.questionsSubtitle")}
                  </p>
                </div>
                <div data-testid="workflow-ai-questions-card" className="min-w-0">
                  <QuestionChoiceCard
                    questions={parsedQuestions}
                    disabled={isGenerating || Boolean(turn.questionsAnswered)}
                    onSubmit={(answer) => handleQuestionAnswers(turn, answer)}
                  />
                </div>
              </div>
            )}

            {turn.status === "result" && turn.result && (
              <div
                data-testid="workflow-ai-assistant-message"
                className="min-w-0"
              >
                {renderDraftCard(turn, turn.result)}
              </div>
            )}

            {turn.status === "invalid" && turn.result && (
              <div
                data-testid="workflow-ai-assistant-message"
                className="min-w-0"
              >
                {renderExhaustedCard(turn, turn.result)}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  const placeholder = hasTurns
    ? t("editor.aiBuilder.followUpPlaceholder")
    : isRefineMode
      ? t("editor.aiBuilder.placeholderRefine")
      : t("editor.aiBuilder.placeholderGenerate");

  return (
    <aside
      data-testid="workflow-ai-builder-panel"
      data-open={open ? "true" : "false"}
      aria-label={t("editor.aiBuilder.panelAria")}
      aria-hidden={open ? undefined : true}
      hidden={!open}
      onKeyDown={handlePanelKeyDown}
      className={cn(
        "absolute inset-y-0 right-0 z-30 w-full flex-col border-l border-border bg-card text-foreground shadow-2xl min-h-0 min-w-0 sm:w-[390px] lg:static lg:z-auto lg:w-[360px] lg:shadow-none xl:w-[390px]",
        open ? "flex" : "hidden",
      )}
    >
      <header className="shrink-0 space-y-2 border-b border-border bg-card px-3 py-2.5">
        <div className="flex items-start justify-between gap-2 min-w-0">
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-loop/30 bg-loop/10 text-loop">
              <Sparkles className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  data-testid="workflow-ai-title"
                  className="min-w-0 break-words text-xs font-bold leading-snug text-foreground"
                >
                  {t("editor.aiBuilder.title")}
                </span>
                <button
                  type="button"
                  data-testid="workflow-ai-captain-tip"
                  aria-label={t("editor.aiBuilder.captainTipAria")}
                  aria-describedby="workflow-ai-captain-tip-desc"
                  title={t("editor.aiBuilder.captainTip")}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Info className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <span id="workflow-ai-captain-tip-desc" className="sr-only">
                  {t("editor.aiBuilder.captainTip")}
                </span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 min-w-0">
                <span
                  data-testid="workflow-ai-mode-badge"
                  className={cn(
                    "inline-flex items-center h-5 px-2 rounded-full border text-[10px] font-semibold whitespace-nowrap shrink-0",
                    isRefineMode
                      ? "border-primary/40 bg-primary/10 text-primary"
                      : "border-loop/40 bg-loop/10 text-loop",
                  )}
                >
                  {isRefineMode
                    ? t("editor.aiBuilder.modeRefine")
                    : t("editor.aiBuilder.modeGenerate")}
                </span>
                {projectName?.trim() && (
                  <span
                    data-testid="workflow-ai-project-chip"
                    title={t("editor.aiBuilder.projectChipTitle", {
                      name: projectName.trim(),
                    })}
                    className="inline-flex h-5 max-w-full min-w-0 items-center overflow-hidden rounded-full border border-border bg-muted/50 px-2 text-[10px] font-semibold text-foreground/85 whitespace-nowrap"
                  >
                    <span className="truncate">
                      {t("editor.aiBuilder.projectChip", {
                        name: projectName.trim(),
                      })}
                    </span>
                  </span>
                )}
              </div>
              <div className="mt-1 text-[10.5px] leading-snug text-muted-foreground">
                {t("editor.aiBuilder.subtitle")}
              </div>
            </div>
          </div>

          <button
            type="button"
            data-testid="workflow-ai-collapse-btn"
            aria-label={t("editor.aiBuilder.collapseAria")}
            title={t("editor.aiBuilder.collapseAria")}
            onClick={handleCollapse}
            className="inline-flex h-7 w-7 shrink-0 self-start items-center justify-center rounded-md border border-border bg-background hover:bg-accent text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          >
            <X
              className="h-3.5 w-3.5 sm:hidden"
              aria-hidden="true"
            />
            <ChevronRight
              className="hidden h-3.5 w-3.5 sm:block"
              aria-hidden="true"
            />
          </button>
        </div>

        <div className="flex items-center justify-end gap-1.5 min-w-0">
          <button
            type="button"
            data-testid="workflow-ai-clear-btn"
            aria-label={t("editor.aiBuilder.clearAria")}
            title={t("editor.aiBuilder.clearAria")}
            disabled={turns.length === 0}
            onClick={handleClear}
            className="inline-flex items-center gap-1 h-7 px-2 shrink-0 rounded-md border border-border bg-background hover:bg-accent text-[11px] font-semibold text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t("editor.aiBuilder.clearAction")}</span>
          </button>
        </div>
      </header>

      {revertedNotice && (
        <div
          role="status"
          data-testid="workflow-ai-reverted-banner"
          className="flex shrink-0 min-w-0 items-center justify-between gap-2 border-b border-border bg-muted/50 px-3 py-1.5 text-[11px] text-foreground"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 break-words">
            <RotateCcw
              className="h-3 w-3 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <span>{revertedNotice}</span>
          </span>
          {onDismissRevertedNotice && (
            <button
              type="button"
              aria-label={t("editor.aiBuilder.dismissResultAria")}
              onClick={onDismissRevertedNotice}
              className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <span aria-hidden="true" className="text-sm leading-none">
                ×
              </span>
            </button>
          )}
        </div>
      )}

      <div className="relative min-h-0 flex-1 flex flex-col">
      <div
        ref={threadScrollRef}
        data-testid="workflow-ai-chat-thread"
        role="log"
        aria-label={t("editor.aiBuilder.threadAria")}
        aria-live="polite"
        aria-busy={isGenerating}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-3 space-y-3"
      >
        {!hasTurns ? (
          <div
            data-testid="workflow-ai-empty-state"
            className="flex flex-col items-center gap-2 px-1 pt-2 pb-3 text-center"
          >
            <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-loop/30 bg-loop/10 text-loop">
              <Sparkles className="h-5 w-5" aria-hidden="true" />
            </span>
            <div className="space-y-1">
              <p className="text-xs font-bold text-foreground">
                {isRefineMode
                  ? t("editor.aiBuilder.emptyTitleRefine")
                  : t("editor.aiBuilder.emptyTitleGenerate")}
              </p>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                {isRefineMode
                  ? t("editor.aiBuilder.emptyBodyRefine")
                  : t("editor.aiBuilder.emptyBodyGenerate")}
              </p>
            </div>
            <div className="w-full space-y-1 text-left">
              <div className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
                {t("editor.aiBuilder.starterHeading")}
              </div>
              {starterChips.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  data-testid={`workflow-ai-starter-${chip.key}`}
                  disabled={isGenerating}
                  onClick={() => {
                    setPrompt(chip.prompt);
                    setPromptError(null);
                    textareaRef.current?.focus();
                  }}
                  className="flex w-full items-start gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-left transition-colors hover:border-loop/40 hover:bg-loop/10 cursor-pointer disabled:opacity-50 min-w-0"
                >
                  <Sparkles
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-loop"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[11px] font-semibold text-foreground">
                      {chip.label}
                    </span>
                    <span className="mt-0.5 line-clamp-2 text-[10.5px] leading-snug text-muted-foreground">
                      {chip.prompt}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          turns.map(renderTurn)
        )}
        <div ref={threadEndRef} aria-hidden="true" className="h-px w-full" />
      </div>
      {showThreadScrollCue && (
        <div
          aria-hidden="true"
          data-testid="workflow-ai-thread-scroll-fade"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-6 helix-scroll-fade-bottom"
        />
      )}
      </div>

      <div className="shrink-0 space-y-1.5 border-t border-border bg-background/70 px-3 py-2.5">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <button
            type="button"
            role="switch"
            aria-checked={clarifyFirst}
            aria-label={t("editor.aiBuilder.clarifyLabel")}
            title={t("editor.aiBuilder.clarifyTooltip")}
            data-testid="workflow-ai-clarify-toggle"
            disabled={isGenerating}
            onClick={() => setClarifyFirst((prev) => !prev)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md text-[11px] font-medium text-foreground transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span
              aria-hidden="true"
              className={cn(
                "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors",
                clarifyFirst
                  ? "border-loop/50 bg-loop/30"
                  : "border-border bg-muted",
              )}
            >
              <span
                className={cn(
                  "inline-block h-3 w-3 rounded-full bg-background shadow-sm transition-transform",
                  clarifyFirst
                    ? "translate-x-[13px] border border-loop/50"
                    : "translate-x-[1px] border border-border",
                )}
              />
            </span>
            <span>{t("editor.aiBuilder.clarifyLabel")}</span>
          </button>
          <span
            data-testid="workflow-ai-clarify-hint"
            title={
              clarifyFirst
                ? t("editor.aiBuilder.clarifyHintOn")
                : t("editor.aiBuilder.clarifyHintOff")
            }
            className="min-w-0 truncate text-[10px] text-muted-foreground"
          >
            {clarifyFirst
              ? t("editor.aiBuilder.clarifyHintOn")
              : t("editor.aiBuilder.clarifyHintOff")}
          </span>
        </div>
        <div
          data-testid="workflow-ai-composer-dropzone"
          onDragEnter={handleComposerDragEnter}
          onDragOver={handleComposerDragOver}
          onDragLeave={handleComposerDragLeave}
          onDrop={handleComposerDrop}
          className={cn(
            "relative min-w-0 rounded-xl transition-all",
            isDraggingFiles && "ring-2 ring-primary/40 rounded-xl",
          )}
        >
          <SessionComposer
            composerMenuRef={composerMenuRef}
            textareaRef={textareaRef}
            fileInputRef={fileInputRef}
            textareaId="workflow-ai-prompt"
            textareaAriaLabel={t("editor.aiBuilder.promptAria")}
            textareaTestId="workflow-ai-prompt-textarea"
            formTestId="workflow-ai-composer-form"
            fileInputTestId="workflow-ai-file-input"
            attachButtonTestId="workflow-ai-attach-btn"
            submitButtonTestId="workflow-ai-submit-btn"
            input={prompt}
            placeholder={placeholder}
            onInputChange={(next) => {
              setPrompt(next);
              if (promptError) setPromptError(null);
            }}
            onCursorChange={() => {}}
            onKeyDown={handleComposerKeyDown}
            onClearInput={handleComposerClearInput}
            onSubmit={() => void submitPrompt(prompt)}
            disabled={isGenerating}
            isSubmitting={isGenerating}
            canSubmit={
              Boolean(prompt.trim() || attachments.length > 0) &&
              !isGenerating
            }
            submitAriaLabel={
              effectiveRefineMode
                ? t("editor.aiBuilder.refineAction")
                : t("editor.aiBuilder.generateAction")
            }
            submitTitle={
              effectiveRefineMode
                ? t("editor.aiBuilder.refineAction")
                : t("editor.aiBuilder.generateAction")
            }
            hideMcp
            hideTeamwork
            attachments={attachments}
            supportsImages={false}
            onAttachFiles={(files) => {
              void handleAttachFiles(files);
            }}
            onRemoveAttachment={(index) =>
              setAttachments((prev) =>
                prev.filter((_, itemIndex) => itemIndex !== index),
              )
            }
            voiceSupported={false}
            modelPickerProps={modelPickerProps}
            isDraggingFiles={isDraggingFiles}
            submitSlot={
              isGenerating ? (
                <button
                  type="button"
                  data-testid="workflow-ai-cancel-btn"
                  onClick={handleCancel}
                  className="inline-flex h-8 shrink-0 items-center justify-center whitespace-nowrap rounded-lg border border-border bg-background px-3 text-xs font-semibold text-foreground transition-colors cursor-pointer hover:bg-accent"
                >
                  {t("editor.aiBuilder.cancelAction")}
                </button>
              ) : undefined
            }
          />
        </div>
        {promptError && (
          <p
            role="alert"
            data-testid="workflow-ai-empty-error"
            className="text-[11px] font-medium text-danger"
          >
            {promptError}
          </p>
        )}
        {attachmentNotice && (
          <p
            role="status"
            data-testid="workflow-ai-attachment-error"
            className="text-[11px] font-medium text-danger"
          >
            {attachmentNotice}
          </p>
        )}
        <p
          data-testid="workflow-ai-attachments-hint"
          className="text-[10px] leading-snug text-muted-foreground"
        >
          {t("editor.aiBuilder.attachmentsHint")}
        </p>
        {showKeyboardHints && (
          <div className="flex items-center justify-between gap-2 min-w-0">
            <span className="truncate text-[10.5px] text-muted-foreground">
              {t("editor.aiBuilder.composerHint")}
            </span>
          </div>
        )}
      </div>
    </aside>
  );
}

export function WorkflowAiCollapsedBanner({
  lastResult,
  canUndo,
  onUndo,
  onDismissLastResult,
  revertedNotice = null,
  onDismissRevertedNotice,
}: WorkflowAiCollapsedBannerProps) {
  const { t } = useTranslation("workflows");

  if (!lastResult && !revertedNotice) return null;

  const diagnostics = lastResult ? resolveDiagnostics(lastResult) : [];
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;
  const signals = lastResult ? resolveStackSignals(lastResult) : [];

  return (
    <div
      data-testid="workflow-ai-builder-collapsed-banner"
      className="shrink-0 min-w-0 border-b border-border bg-muted/30 px-3 py-2 sm:px-4"
    >
      {lastResult && (
        <div
          role="status"
          data-testid="workflow-ai-result-banner"
          className={cn(
            "flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs",
            lastResult.valid
              ? "border-success/35 bg-success/10 text-success"
              : "border-warning/40 bg-warning/10 text-warning",
          )}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {lastResult.valid ? (
                <CheckCircle2
                  className="h-3.5 w-3.5 shrink-0 text-success"
                  aria-hidden="true"
                />
              ) : (
                <AlertCircle
                  className="h-3.5 w-3.5 shrink-0 text-warning"
                  aria-hidden="true"
                />
              )}
              <span
                data-testid="workflow-ai-collapsed-summary"
                className="min-w-0 break-words font-medium"
              >
                {lastResult.summary?.trim() ||
                  (lastResult.valid
                    ? t("editor.aiBuilder.summaryTitle")
                    : t("editor.aiBuilder.summaryWithWarnings"))}
              </span>
              <span className="inline-flex h-5 items-center rounded-full border border-current/25 bg-background/50 px-1.5 text-[10px] font-semibold whitespace-nowrap">
                {t("editor.aiBuilder.notSavedBadge")}
              </span>
              {lastResult.repairAttempts > 0 && (
                <span
                  data-testid="workflow-ai-collapsed-repair-badge"
                  className="inline-flex h-5 items-center gap-1 rounded-full border border-loop/35 bg-loop/10 px-1.5 text-[10px] font-semibold text-loop whitespace-nowrap"
                >
                  <Wrench className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                  <span>
                    {t("editor.aiBuilder.repairedBadge", {
                      count: lastResult.repairAttempts,
                    })}
                  </span>
                </span>
              )}
              {warningCount > 0 && (
                <span className="inline-flex h-5 items-center rounded-full border border-warning/40 bg-background/50 px-1.5 text-[10px] font-semibold whitespace-nowrap">
                  {t("editor.validation.warningsBadge", { count: warningCount })}
                </span>
              )}
            </div>

            {signals.length > 0 && (
              <div
                data-testid="workflow-ai-collapsed-stack-signals"
                className="flex min-w-0 flex-wrap items-center gap-1"
              >
                <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold opacity-85">
                  <Cpu className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>{t("editor.aiBuilder.detectedStackLabel")}</span>
                </span>
                {signals.map((signal) => (
                  <span
                    key={signal}
                    className="inline-flex h-5 max-w-full items-center truncate rounded-full border border-border/80 bg-background/80 px-2 font-mono text-[10.5px] font-medium text-foreground"
                  >
                    {signal}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {canUndo && (
              <button
                type="button"
                data-testid="workflow-ai-collapsed-undo-btn"
                aria-label={t("editor.aiBuilder.undoRevertAria")}
                onClick={onUndo}
                className="inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-md border border-current/30 bg-background/85 px-2.5 text-[11px] font-semibold text-foreground transition-colors cursor-pointer hover:bg-background"
              >
                <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{t("editor.aiBuilder.undoRevert")}</span>
              </button>
            )}
            <button
              type="button"
              data-testid="workflow-ai-collapsed-dismiss-btn"
              aria-label={t("editor.aiBuilder.dismissResultAria")}
              onClick={onDismissLastResult}
              className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-75 transition-colors hover:bg-background/50 hover:opacity-100"
            >
              <span aria-hidden="true" className="text-sm leading-none">
                ×
              </span>
            </button>
          </div>
        </div>
      )}

      {revertedNotice && !lastResult && (
        <div
          role="status"
          data-testid="workflow-ai-collapsed-reverted-banner"
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/60 px-2.5 py-1.5 text-xs text-foreground"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 break-words">
            <RotateCcw
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <span>{revertedNotice}</span>
          </span>
          {onDismissRevertedNotice && (
            <button
              type="button"
              aria-label={t("editor.aiBuilder.dismissResultAria")}
              onClick={onDismissRevertedNotice}
              className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <span aria-hidden="true" className="text-sm leading-none">
                ×
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default WorkflowAiBuilderPanel;
