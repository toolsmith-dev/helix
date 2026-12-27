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
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { Message, Project, Session } from "../../types";
import type {
  CaptainPlanPrefill,
  CaptainPlanPrefillMode,
} from "../../utils/plannerHandoff";
import { createSession, deleteSession } from "../../api";
import { cn } from "../../lib/utils";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";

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
  badge?: string;
  description: string;
  placeholder: string;
  titlePrefix: string;
}

export const PLANNING_STARTER_MODES: PlanningStarterModeMeta[] = [
  {
    id: "grill_me",
    label: "Grill Me",
    badge: "/grill-me",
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

export function buildPlanningStarterPrompt(opts: {
  mode: PlanningStarterMode;
  topic: string;
  projectName?: string | null;
}): string {
  const trimmedTopic = opts.topic.trim();
  const projectLine = opts.projectName
    ? `Target project: **${opts.projectName}**.\n\n`
    : "";

  switch (opts.mode) {
    case "grill_me":
      return [
        "/grill-me",
        "",
        `${projectLine}Let's run a relentless Q&A interview to stress-test this idea and resolve every decision before implementation.`,
        "",
        "Guidelines:",
        "- Stay strictly read-only — explore the codebase to ground your questions, but do NOT edit files or run destructive commands.",
        "- Ask focused, high-leverage questions one decision at a time (use structured questions/options where helpful) until every edge case, trade-off, and acceptance criterion is locked down.",
        "- Once all decisions are resolved, summarize the finalized implementation plan cleanly so I can hand it off to Captain.",
        "",
        `Topic:\n${trimmedTopic}`,
      ].join("\n");
    case "draft_spec":
      return [
        `${projectLine}Let's explore the codebase (read-only — do NOT edit files) and collaborate on a concrete implementation plan.`,
        "",
        "Please inspect the relevant files first, then propose a structured plan covering:",
        "1. Goals & scope",
        "2. Architecture & key files to change",
        "3. Edge cases & trade-offs",
        "4. Verification & test strategy",
        "",
        `Topic:\n${trimmedTopic}`,
      ].join("\n");
    case "freeform":
    default:
      return projectLine
        ? `${projectLine}(Read-only planning scratchpad — do not edit files.)\n\n${trimmedTopic}`
        : trimmedTopic;
  }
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

export interface PlanningSessionRenderProps {
  session: Session;
  projectName?: string;
  initialAutoSendPrompt: { token: string; text: string } | null;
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
  } | null>(null);

  const topicInputRef = useRef<HTMLTextAreaElement | null>(null);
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

  // Reset default project when switching Captain sessions
  useEffect(() => {
    if (prevCaptainSessionIdRef.current !== captainSession.id) {
      prevCaptainSessionIdRef.current = captainSession.id;
      setSelectedProjectId(captainSession.project_id ?? "");
    }
  }, [captainSession.id, captainSession.project_id]);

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

  // Escape-to-close (respecting SearchableConfigSelect popovers and already-handled events)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (e.defaultPrevented) return;
      if (document.querySelector('[data-searchable-select-popover="true"]')) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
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

  const handleStartPlanning = useCallback(async () => {
    const trimmedTopic = topic.trim();
    if (!trimmedTopic || creating) return;
    setCreating(true);
    setDrawerError(null);
    try {
      const targetProjectId = isWorkspaceCaptain
        ? selectedProjectId || null
        : (captainSession.project_id ?? null);
      const targetProject = targetProjectId
        ? projectById.get(targetProjectId)
        : null;
      const targetProjectName =
        targetProject?.name ??
        (targetProjectId && targetProjectId === captainSession.project_id
          ? currentProjectName ?? null
          : null);
      const resolvedAgentId =
        defaultAgentId ??
        captainSession.agent_connection_id ??
        targetProject?.default_agent_connection_id ??
        undefined;
      const planTitle = derivePlanTitle(trimmedTopic, selectedMode);
      const created = await createSession(
        targetProjectId,
        planTitle,
        resolvedAgentId || undefined,
        undefined,
        "planning",
        captainSession.id,
      );
      const starterPrompt = buildPlanningStarterPrompt({
        mode: selectedMode,
        topic: trimmedTopic,
        projectName: targetProjectName,
      });
      const nextPlans = [
        created,
        ...plans.filter((p) => p.id !== created.id),
      ];
      onPlansChange(nextPlans);
      setActivePlanId(created.id);
      setShowNewPlanView(false);
      setTopic("");
      setPendingAutoSend({
        sessionId: created.id,
        token: `${created.id}:${Date.now()}`,
        text: starterPrompt,
      });
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }, [
    topic,
    creating,
    isWorkspaceCaptain,
    selectedProjectId,
    captainSession.project_id,
    captainSession.agent_connection_id,
    captainSession.id,
    projectById,
    currentProjectName,
    defaultAgentId,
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
                        {mode.badge && (
                          <span className="px-1.5 py-0.5 rounded bg-muted font-mono text-[10px] text-muted-foreground">
                            {mode.badge}
                          </span>
                        )}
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

            {/* Topic / Initial Prompt */}
            <div className="space-y-1.5">
              <label
                htmlFor="captain-plan-topic-input"
                className="text-xs font-medium text-foreground block"
              >
                {t("planDrawer.topicLabel")}
              </label>
              <textarea
                ref={topicInputRef}
                id="captain-plan-topic-input"
                data-testid="captain-plan-topic-input"
                rows={4}
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void handleStartPlanning();
                  }
                }}
                placeholder={t(`planDrawer.modes.${selectedModeMeta.id}.placeholder`, {
                  defaultValue: selectedModeMeta.placeholder,
                })}
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring resize-y min-h-[96px]"
              />
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11px] text-muted-foreground">
                  {loading
                    ? t("planDrawer.loadingDrafts")
                    : t("planDrawer.ctrlEnterHint")}
                </span>
                <button
                  type="button"
                  data-testid="captain-plan-start-btn"
                  disabled={!topic.trim() || creating}
                  onClick={() => void handleStartPlanning()}
                  className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-md bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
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
