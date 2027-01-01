import {
  type CSSProperties,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowRight,
  Bug,
  Check,
  ChevronDown,
  Copy,
  Folder,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  Settings2,
  Sparkles,
  Users,
  X,
  Zap,
} from "lucide-react";
import type {
  Project,
  TeamPreset,
  TeamRoleConfig,
  WorkflowSourceKind,
  WorkflowSummary,
} from "../../types";
import { cn } from "../../lib/utils";
import { useHistoryOverlay } from "../../hooks/useBrowserNavigationHistory";
import {
  filterWorkflowsForPicker,
  resolveWorkflowProjectName,
} from "../../utils/workflowComposer";
import {
  WorkflowActiveChip,
  type WorkflowActiveChipProps,
} from "../workflows/WorkflowActiveChip";

export { WorkflowActiveChip, type WorkflowActiveChipProps };

export function buildDefaultTeamRoles(
  defaultAgentId?: string | null,
): TeamRoleConfig[] {
  return [
    {
      role: "planner",
      label: "Planner",
      agentConnectionId: defaultAgentId ?? null,
      configOptions: {},
      instructions:
        "Decompose the goal into a clear DAG of tasks with dependencies, acceptance criteria, and role assignments.",
    },
    {
      role: "implementer",
      label: "Implementer",
      agentConnectionId: defaultAgentId ?? null,
      configOptions: {},
      instructions:
        "Implement the assigned task cleanly, following existing patterns and adding tests.",
    },
    {
      role: "tester",
      label: "Tester",
      agentConnectionId: defaultAgentId ?? null,
      configOptions: {},
      instructions:
        "Run tests, typechecks, and verification commands. Report needs_rework with concrete details if anything fails.",
    },
    {
      role: "reviewer",
      label: "Reviewer",
      agentConnectionId: defaultAgentId ?? null,
      configOptions: {},
      instructions:
        "Review changes for correctness, edge cases, and adherence to acceptance criteria.",
    },
  ];
}

export interface TeamworkDraftConfig {
  presetId: string | null;
  roles: TeamRoleConfig[];
  maxParallelWorkers: number;
  maxRetries: number;
  autoRunPlan: boolean;
  autoApproveWorkers: boolean;
  autoMergeWorktrees?: boolean;
  autoRoles?: boolean;
}

export interface TeamworkComposerControlProps {
  enabled: boolean;
  onToggleEnabled: (next: boolean) => void;
  config: TeamworkDraftConfig;
  presets: TeamPreset[];
  setupOpen?: boolean;
  onToggleSetup?: () => void;
  menuOpen?: boolean;
  onMenuOpenChange?: (open: boolean) => void;
  onSelectAuto?: () => void;
  onSelectPreset?: (preset: TeamPreset) => void;
  onEditPreset?: (preset: TeamPreset) => void;
  onDuplicatePreset?: (preset: TeamPreset) => void;
  onEditTeam?: () => void;
  onCreateNewTeam?: () => void;
  hasExistingRun?: boolean;
  disabled?: boolean;
  tooltipText?: string;
  // Wave 2B (#370): Unified Orchestration Picker props (all optional for backward compatibility)
  workflows?: WorkflowSummary[];
  /** Projects used to resolve repo workflow attribution badges and search. */
  projects?: Project[];
  selectedWorkflow?: WorkflowSummary | null;
  onSelectWorkflow?: (workflow: WorkflowSummary) => void;
  onClearWorkflow?: () => void;
  onBrowseWorkflowLibrary?: () => void;
  onCreateNewWorkflow?: () => void;
  isMobile?: boolean;
}

type OrchestrationTab = "workflows" | "auto" | "presets";

const SOURCE_GROUP_ORDER: WorkflowSourceKind[] = [
  "repo",
  "workspace",
  "builtin",
];

function countPresetRoles(preset: TeamPreset): number {
  try {
    const arr = JSON.parse(preset.roles_json);
    if (Array.isArray(arr)) {
      return arr.filter(
        (r: { enabled?: boolean }) => r && r.enabled !== false,
      ).length;
    }
  } catch {
    // ignore invalid JSON
  }
  return 0;
}

function getSourceBadgeClass(sourceKind: WorkflowSourceKind): string {
  switch (sourceKind) {
    case "repo":
      return "border-success/40 bg-success/12 text-success";
    case "workspace":
      return "border-agent/40 bg-agent/12 text-agent";
    case "builtin":
    default:
      return "border-loop/40 bg-loop/12 text-loop";
  }
}

function renderWorkflowIcon(workflow: WorkflowSummary) {
  const cat = (workflow.category || "").toLowerCase();
  const slug = workflow.slug.toLowerCase();
  if (cat.includes("review") || slug.includes("review")) {
    return (
      <RefreshCw
        className="h-3.5 w-3.5 shrink-0 text-loop"
        aria-hidden="true"
      />
    );
  }
  if (cat.includes("debug") || cat.includes("bug") || slug.includes("bug")) {
    return (
      <Bug
        className="h-3.5 w-3.5 shrink-0 text-info"
        aria-hidden="true"
      />
    );
  }
  if (cat.includes("release") || slug.includes("release")) {
    return (
      <Rocket
        className="h-3.5 w-3.5 shrink-0 text-warning"
        aria-hidden="true"
      />
    );
  }
  if (workflow.sourceKind === "builtin") {
    return (
      <Layers
        className="h-3.5 w-3.5 shrink-0 text-agent"
        aria-hidden="true"
      />
    );
  }
  return (
    <Zap
      className="h-3.5 w-3.5 shrink-0 text-success"
      aria-hidden="true"
    />
  );
}

function useIsMobileViewport(explicit?: boolean): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (explicit !== undefined) return explicit;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(max-width: 639px)").matches;
  });

  useEffect(() => {
    if (explicit !== undefined) {
      setMatches(explicit);
      return;
    }
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(max-width: 639px)");
    setMatches(mq.matches);
    const handler = (event: MediaQueryListEvent) => setMatches(event.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handler);
      return () => mq.removeEventListener("change", handler);
    }
    mq.addListener?.(handler);
    return () => mq.removeListener?.(handler);
  }, [explicit]);

  return explicit !== undefined ? explicit : matches;
}

export interface TeamworkActiveChipProps {
  config: TeamworkDraftConfig;
  presets: TeamPreset[];
  setupOpen?: boolean;
  menuOpen?: boolean;
  onConfigure: () => void;
  onDisable: () => void;
  disabled?: boolean;
}

export function TeamworkActiveChip({
  config,
  presets,
  setupOpen = false,
  menuOpen,
  onConfigure,
  onDisable,
  disabled = false,
}: TeamworkActiveChipProps) {
  const { t } = useTranslation("teamwork");
  const activePreset = presets.find((p) => p.id === config.presetId) ?? null;
  const isAutoRoles = Boolean(config.autoRoles) && !activePreset;
  const enabledRolesCount = config.roles.filter(
    (r) => r.enabled !== false,
  ).length;
  const detailLabel = activePreset
    ? activePreset.name
    : isAutoRoles
      ? t("composer.auto")
      : t("composer.rolesCount", { count: enabledRolesCount });

  return (
    <div
      data-testid="composer-teamwork-active-chip"
      data-teamwork-chip="true"
      className={cn(
        "inline-flex items-center h-6 rounded-lg border border-loop/40 bg-loop/12 text-loop text-[11px] font-semibold max-w-full min-w-0 overflow-hidden transition-colors",
        disabled && "opacity-50",
      )}
    >
      <button
        type="button"
        data-testid="composer-teamwork-chip-edit"
        aria-label={t("composer.configureAria")}
        aria-expanded={menuOpen !== undefined ? menuOpen : setupOpen}
        disabled={disabled}
        title={`${t("composer.label")} · ${detailLabel}`}
        onClick={(e) => {
          e.stopPropagation();
          onConfigure();
        }}
        className="inline-flex items-center gap-1.5 h-full pl-2 pr-1.5 min-w-0 max-w-full hover:bg-loop/15 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate min-w-0">
          <span className="font-semibold">{t("composer.label")}</span>
          <span className="font-normal opacity-80"> · {detailLabel}</span>
        </span>
      </button>
      <button
        type="button"
        data-testid="composer-teamwork-clear"
        aria-label={t("composer.disableAria")}
        title={t("composer.disableTitle")}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation();
          onDisable();
        }}
        className="inline-flex items-center justify-center h-full w-[22px] border-l border-loop/25 text-current opacity-80 hover:opacity-100 hover:bg-loop/20 transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <X className="h-2.5 w-2.5" />
      </button>
    </div>
  );
}

export default function TeamworkComposerControl({
  enabled,
  onToggleEnabled,
  config,
  presets,
  setupOpen = false,
  onToggleSetup,
  menuOpen,
  onMenuOpenChange,
  onSelectAuto,
  onSelectPreset,
  onEditPreset,
  onDuplicatePreset,
  onEditTeam,
  onCreateNewTeam,
  disabled = false,
  tooltipText,
  workflows,
  projects,
  selectedWorkflow = null,
  onSelectWorkflow,
  onClearWorkflow,
  onBrowseWorkflowLibrary,
  onCreateNewWorkflow,
  isMobile,
}: TeamworkComposerControlProps) {
  const { t } = useTranslation("teamwork");
  const { t: tWf } = useTranslation("workflows");

  const hasUnifiedPicker = Boolean(
    (workflows && workflows.length > 0) || selectedWorkflow,
  );
  const resolvedTooltipText =
    tooltipText ??
    (hasUnifiedPicker ? tWf("picker.triggerTooltip") : t("composer.defaultTooltip"));

  const containerRef = useRef<HTMLDivElement | null>(null);
  const instanceId = useId();
  const [showTooltip, setShowTooltip] = useState(false);
  const [internalMenuOpen, setInternalMenuOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<OrchestrationTab>("workflows");
  const [searchQuery, setSearchQuery] = useState("");
  const [showScrollCue, setShowScrollCue] = useState(false);
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const effectiveIsMobile = useIsMobileViewport(isMobile);

  const isMenuOpen = menuOpen !== undefined ? menuOpen : internalMenuOpen;
  const setMenuOpen = (next: boolean) => {
    if (onMenuOpenChange) {
      onMenuOpenChange(next);
    } else {
      setInternalMenuOpen(next);
    }
  };

  useHistoryOverlay(
    `orchestration-picker:${instanceId}`,
    hasUnifiedPicker && effectiveIsMobile && isMenuOpen,
    () => setMenuOpen(false),
  );

  const activePreset = presets.find((p) => p.id === config.presetId) ?? null;
  const isAutoRoles = Boolean(config.autoRoles) && !activePreset;
  const isWorkflowActive = Boolean(selectedWorkflow);
  const isTeamworkActive = enabled && !isWorkflowActive;
  const isAutoTeamActive = isTeamworkActive && isAutoRoles;

  // Preserve legacy auto-close on disable only when not using the unified orchestration picker
  useEffect(() => {
    setShowTooltip(false);
    if (!hasUnifiedPicker && !enabled) {
      setMenuOpen(false);
    }
  }, [enabled, setupOpen, hasUnifiedPicker]);

  // Reset tab & search query cleanly whenever the unified picker opens or closes
  useEffect(() => {
    if (isMenuOpen) {
      if (hasUnifiedPicker) {
        if (selectedWorkflow) {
          setActiveTab("workflows");
        } else if (enabled && activePreset) {
          setActiveTab("presets");
        } else if (enabled) {
          setActiveTab("auto");
        } else {
          setActiveTab("workflows");
        }
      }
    } else {
      setSearchQuery("");
    }
  }, [isMenuOpen, hasUnifiedPicker, selectedWorkflow, enabled, activePreset]);

  const [desktopPopoverStyle, setDesktopPopoverStyle] =
    useState<CSSProperties | undefined>(undefined);

  // Anchor the desktop unified popover cleanly above the composer <form> so it
  // never obscures the active modifier chips, parameter bar, or textarea.
  useLayoutEffect(() => {
    if (!hasUnifiedPicker || effectiveIsMobile || !isMenuOpen) {
      setDesktopPopoverStyle(undefined);
      return;
    }

    const updatePosition = () => {
      const container = containerRef.current;
      const composerForm = container?.closest("form");
      if (!container || !composerForm) {
        setDesktopPopoverStyle(undefined);
        return;
      }
      const containerRect = container.getBoundingClientRect();
      const formRect = composerForm.getBoundingClientRect();
      if (containerRect.height === 0 || formRect.height === 0) {
        setDesktopPopoverStyle(undefined);
        return;
      }
      const extraBottom = Math.max(
        0,
        Math.round(containerRect.top - formRect.top),
      );
      const viewportWidth = window.innerWidth || 1280;
      const desiredWidth = Math.min(480, Math.max(280, viewportWidth - 32));
      const clampedViewportLeft = Math.max(
        16,
        Math.min(formRect.left, viewportWidth - desiredWidth - 16),
      );
      const leftOffset = Math.round(clampedViewportLeft - containerRect.left);
      const availableAbove = Math.round(formRect.top - 16);
      const maxHeight = Math.max(220, Math.min(560, availableAbove));
      setDesktopPopoverStyle({
        bottom: `calc(100% + ${extraBottom + 8}px)`,
        left: `${leftOffset}px`,
        maxHeight: `${maxHeight}px`,
      });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    const composerForm = containerRef.current?.closest("form");
    let observer: ResizeObserver | null = null;
    if (composerForm && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updatePosition);
      observer.observe(composerForm);
    }
    return () => {
      window.removeEventListener("resize", updatePosition);
      observer?.disconnect();
    };
  }, [hasUnifiedPicker, effectiveIsMobile, isMenuOpen]);

  useEffect(() => {
    if (!isMenuOpen) {
      setShowScrollCue(false);
      return;
    }
    const el = bodyScrollRef.current;
    if (!el) return;
    const update = () => {
      setShowScrollCue(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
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
    isMenuOpen,
    activeTab,
    searchQuery,
    workflows,
    presets,
    effectiveIsMobile,
  ]);

  // Click-outside & Escape close handling
  useEffect(() => {
    if (!isMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest?.('[data-orchestration-popover="true"]') ||
        target?.closest?.('[data-workflow-chip="true"]') ||
        target?.closest?.('[data-teamwork-chip="true"]') ||
        target?.closest?.('[data-searchable-select-popover="true"]')
      ) {
        return;
      }
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector('[data-searchable-select-popover="true"]')) {
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [isMenuOpen]);

  const workflowList = workflows ?? [];
  const filteredWorkflows = useMemo(
    () => filterWorkflowsForPicker(workflowList, searchQuery, projects),
    [workflowList, searchQuery, projects],
  );

  const groupedWorkflows = useMemo(() => {
    const groups: Array<{
      sourceKind: WorkflowSourceKind;
      items: WorkflowSummary[];
    }> = [];
    for (const sourceKind of SOURCE_GROUP_ORDER) {
      const items = filteredWorkflows.filter(
        (wf) => wf.sourceKind === sourceKind,
      );
      if (items.length > 0) {
        groups.push({ sourceKind, items });
      }
    }
    return groups;
  }, [filteredWorkflows]);

  const formatWorkflowMeta = (wf: WorkflowSummary): string => {
    const parts: string[] = [
      tWf("picker.meta.steps", { count: wf.stepCount }),
    ];
    if (wf.gateCount > 0) {
      parts.push(tWf("picker.meta.approvals", { count: wf.gateCount }));
    }
    const inputCount = wf.inputs ? Object.keys(wf.inputs).length : 0;
    if (inputCount > 0) {
      parts.push(tWf("picker.meta.inputs", { count: inputCount }));
    }
    return parts.join(" · ");
  };

  const handleEnableAutoTeam = (closeAfter: boolean) => {
    if (selectedWorkflow) {
      onClearWorkflow?.();
    }
    if (!enabled) {
      onToggleEnabled(true);
    }
    onSelectAuto?.();
    if (closeAfter) {
      setMenuOpen(false);
    }
  };

  const handleToggleFooterAutoTeam = () => {
    if (isAutoTeamActive) {
      onToggleEnabled(false);
    } else {
      handleEnableAutoTeam(false);
    }
  };

  const handleSelectWorkflowItem = (wf: WorkflowSummary) => {
    onSelectWorkflow?.(wf);
    setMenuOpen(false);
  };

  const handleSelectPresetItem = (preset: TeamPreset) => {
    if (selectedWorkflow) {
      onClearWorkflow?.();
    }
    if (!enabled) {
      onToggleEnabled(true);
    }
    onSelectPreset?.(preset);
    setMenuOpen(false);
  };

  const renderPresetsList = () => (
    <div role="menu" aria-label={t("composer.menuAria")} className="space-y-1">
      {presets.length === 0 ? (
        <div className="px-2.5 py-2 text-[11.5px] text-muted-foreground rounded-lg bg-muted/30 border border-border/50">
          {t("composer.noCustomTeams")}
        </div>
      ) : (
        <div className="max-h-56 overflow-y-auto space-y-1 pr-0.5">
          {presets.map((preset) => {
            const isSelected = isTeamworkActive && config.presetId === preset.id;
            const roleCount = countPresetRoles(preset);
            const isBuiltIn = Boolean(
              preset.is_default ||
                preset.id.toLowerCase().startsWith("builtin:"),
            );
            return (
              <div
                key={preset.id}
                className={cn(
                  "group flex items-center gap-1 rounded-xl border transition-colors",
                  isSelected
                    ? "bg-loop/12 border-loop/45 text-foreground font-medium"
                    : "border-border/60 bg-muted/20 hover:bg-accent/70 hover:border-border text-foreground",
                )}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => handleSelectPresetItem(preset)}
                  className="flex-1 min-w-0 flex items-center justify-between gap-2 px-2.5 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring rounded-xl cursor-pointer"
                >
                  <span className="min-w-0 flex flex-col gap-0.5">
                    <span className="min-w-0 flex items-center gap-1.5">
                      <span className="truncate text-[12px] font-semibold">
                        {preset.name}
                      </span>
                      {isBuiltIn && (
                        <span className="px-1.5 py-0.5 rounded-full border border-info/35 bg-info/12 text-info text-[9.5px] font-semibold shrink-0 leading-none">
                          {t("composer.builtIn")}
                        </span>
                      )}
                      {preset.is_default && (
                        <span
                          data-testid={`team-preset-default-badge-${preset.id}`}
                          className="px-1.5 py-0.5 rounded-full border border-success/35 bg-success/12 text-success text-[9.5px] font-semibold shrink-0 leading-none"
                        >
                          {tWf("picker.presets.defaultBadge")}
                        </span>
                      )}
                    </span>
                    {preset.description && (
                      <span className="text-[10.5px] font-normal leading-snug text-muted-foreground whitespace-normal break-words line-clamp-2">
                        {preset.description}
                      </span>
                    )}
                  </span>
                  <span className="inline-flex items-center gap-1.5 shrink-0">
                    {!isSelected && (
                      <span className="text-[10px] font-semibold text-primary/80 whitespace-nowrap">
                        {tWf("picker.presets.selectCue")}
                      </span>
                    )}
                    {roleCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded-full border border-loop/30 bg-loop/10 text-loop text-[10px] font-medium">
                        {t("composer.rolesCount", { count: roleCount })}
                      </span>
                    )}
                    {isSelected && (
                      <span className="h-[18px] w-[18px] rounded-full bg-loop text-loop-foreground inline-flex items-center justify-center shrink-0">
                        <Check className="h-2.5 w-2.5 stroke-[3]" />
                      </span>
                    )}
                  </span>
                </button>
                {isBuiltIn && (onDuplicatePreset || onEditPreset) ? (
                  <button
                    type="button"
                    aria-label={t("composer.duplicateAria", {
                      name: preset.name,
                    })}
                    title={t("composer.duplicateTitle", {
                      name: preset.name,
                    })}
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuOpen(false);
                      if (onDuplicatePreset) onDuplicatePreset(preset);
                      else onEditPreset?.(preset);
                    }}
                    className="shrink-0 mr-1.5 p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Copy className="h-3 w-3" />
                  </button>
                ) : (
                  onEditPreset && (
                    <button
                      type="button"
                      aria-label={t("composer.editAria", {
                        name: preset.name,
                      })}
                      title={t("composer.editTitle", {
                        name: preset.name,
                      })}
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuOpen(false);
                        onEditPreset(preset);
                      }}
                      className="shrink-0 mr-1.5 p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  )
                )}
              </div>
            );
          })}
        </div>
      )}

      {(onEditTeam || onCreateNewTeam || onToggleSetup) && (
        <div className="pt-1.5 mt-1.5 border-t border-border/60 space-y-0.5">
          {(onEditTeam || onToggleSetup) && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                if (onEditTeam) {
                  onEditTeam();
                } else {
                  onToggleSetup?.();
                }
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-xs hover:bg-accent transition-colors text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Settings2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span>{t("composer.editTeamAndGuardrails")}</span>
            </button>
          )}
          {(onCreateNewTeam || onToggleSetup) && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                if (onCreateNewTeam) {
                  onCreateNewTeam();
                } else {
                  onToggleSetup?.();
                }
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-xs hover:bg-accent transition-colors text-primary font-medium cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Plus className="h-3.5 w-3.5 shrink-0" />
              <span>{t("composer.createNewTeam")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );

  const renderUnifiedBody = () => (
    <div className="flex-1 min-h-0 flex flex-col">
      <div
        ref={bodyScrollRef}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-2.5 space-y-2"
      >
      {activeTab === "workflows" && (
        <div
          id="orchestration-panel-workflows"
          role="tabpanel"
          aria-labelledby="orchestration-tab-workflows"
          className="space-y-2"
        >
          {isAutoTeamActive && workflowList.length > 0 && (
            <div
              data-testid="orchestration-workflow-auto-note"
              className="rounded-lg border border-loop/30 bg-loop/10 px-2.5 py-1.5 text-[10.5px] leading-snug text-loop flex items-start gap-1.5"
            >
              <Sparkles
                className="h-3 w-3 mt-0.5 shrink-0"
                aria-hidden="true"
              />
              <span>{tWf("picker.workflowAutoTeamNote")}</span>
            </div>
          )}
          {workflowList.length > 0 && (
            <div className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground"
                aria-hidden="true"
              />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={tWf("picker.search.placeholder")}
                aria-label={tWf("picker.search.ariaLabel")}
                data-testid="orchestration-workflow-search"
                className="w-full h-7 pl-8 pr-7 rounded-lg border border-border/80 bg-muted/35 text-[11.5px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary/60 focus:ring-1 focus:ring-primary/30 transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label={tWf("picker.search.clearAria")}
                  data-testid="orchestration-workflow-search-clear"
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                  className="absolute right-1.5 h-5 w-5 inline-flex items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}

          {groupedWorkflows.length === 0 ? (
            <div
              data-testid="orchestration-workflows-empty"
              className="rounded-xl border border-dashed border-border/80 bg-muted/20 px-3 py-4 text-center space-y-2"
            >
              <div className="text-xs font-medium text-foreground">
                {searchQuery.trim()
                  ? tWf("picker.empty.noSearchMatches", {
                      query: searchQuery.trim(),
                    })
                  : tWf("picker.empty.noWorkflows")}
              </div>
              {!searchQuery.trim() && (
                <div className="text-[11px] text-muted-foreground">
                  {tWf("picker.empty.createHint")}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {searchQuery.trim() && (
                  <button
                    type="button"
                    data-testid="orchestration-empty-clear-search"
                    onClick={() => {
                      setSearchQuery("");
                      searchInputRef.current?.focus();
                    }}
                    className="inline-flex items-center h-7 px-2.5 rounded-lg border border-border bg-background hover:bg-accent text-[11px] font-semibold text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {tWf("picker.empty.clearSearch")}
                  </button>
                )}
                {onBrowseWorkflowLibrary && (
                  <button
                    type="button"
                    data-testid="orchestration-empty-browse-library"
                    onClick={() => {
                      setMenuOpen(false);
                      onBrowseWorkflowLibrary();
                    }}
                    className="inline-flex items-center h-7 px-2.5 rounded-lg border border-border bg-background hover:bg-accent text-[11px] font-semibold text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {tWf("picker.empty.browseLibrary")}
                  </button>
                )}
                {onCreateNewWorkflow && (
                  <button
                    type="button"
                    data-testid="orchestration-empty-new-workflow"
                    onClick={() => {
                      setMenuOpen(false);
                      onCreateNewWorkflow();
                    }}
                    className="inline-flex items-center h-7 px-2.5 rounded-lg border border-border bg-background hover:bg-accent text-[11px] font-semibold text-primary cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {tWf("picker.empty.newWorkflow")}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div
              role="menu"
              aria-label={tWf("picker.tabs.workflows")}
              className="space-y-2.5"
            >
              {groupedWorkflows.map(({ sourceKind, items }) => (
                <div key={sourceKind} className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    <span className="truncate">
                      {tWf(`picker.sections.${sourceKind}`)}
                    </span>
                    {sourceKind === "repo" && (
                      <code className="font-mono text-[10px] font-medium normal-case tracking-normal text-success shrink-0">
                        {tWf("picker.sections.repoPath")}
                      </code>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    {items.map((wf) => {
                      const isSelected =
                        selectedWorkflow?.workflowId === wf.workflowId;
                      const metaLine = formatWorkflowMeta(wf);
                      const projectName = resolveWorkflowProjectName(
                        wf,
                        projects,
                      );
                      return (
                        <button
                          key={wf.workflowId}
                          type="button"
                          role="menuitem"
                          data-testid={`workflow-option-${wf.slug}`}
                          data-workflow-id={wf.workflowId}
                          data-project-id={wf.projectId ?? ""}
                          data-selected={isSelected ? "true" : "false"}
                          onClick={() => handleSelectWorkflowItem(wf)}
                          className={cn(
                            "w-full text-left rounded-xl border px-2.5 py-2 flex items-start justify-between gap-2.5 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            isSelected
                              ? "bg-primary/12 border-primary/50 ring-1 ring-inset ring-primary/20"
                              : "border-border/65 bg-muted/25 hover:bg-accent/70 hover:border-border",
                            !wf.valid && "opacity-75",
                          )}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              {renderWorkflowIcon(wf)}
                              <span className="text-[12.5px] font-semibold text-foreground truncate min-w-0">
                                {wf.name}
                              </span>
                              <span
                                data-testid={`workflow-source-badge-${wf.sourceKind}`}
                                className={cn(
                                  "inline-flex items-center h-[18px] px-1.5 rounded-full border text-[10px] font-semibold leading-none shrink-0",
                                  getSourceBadgeClass(wf.sourceKind),
                                )}
                              >
                                {tWf(`picker.sources.${wf.sourceKind}`)}
                              </span>
                              {wf.sourceKind === "repo" && projectName && (
                                <span
                                  data-testid="workflow-project-badge"
                                  data-project-id={wf.projectId ?? ""}
                                  className="inline-flex items-center gap-1 h-[18px] px-1.5 rounded-full border border-border/80 bg-background/75 text-muted-foreground text-[10px] font-medium leading-none shrink-0"
                                >
                                  <Folder
                                    className="h-2.5 w-2.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span className="truncate max-w-[120px]">
                                    {projectName}
                                  </span>
                                </span>
                              )}
                              {!wf.valid && (
                                <span className="inline-flex items-center gap-0.5 h-[18px] px-1.5 rounded-full border border-danger/45 bg-danger/12 text-danger text-[10px] font-semibold leading-none shrink-0">
                                  <AlertTriangle className="h-2.5 w-2.5" />
                                  {tWf("picker.meta.invalidBadge")}
                                </span>
                              )}
                            </div>

                            {wf.description && (
                              <div
                                data-testid={`workflow-description-${wf.slug}`}
                                className="text-[11px] leading-snug text-muted-foreground truncate"
                              >
                                {wf.description}
                              </div>
                            )}
                            {effectiveIsMobile ? (
                              <div
                                data-testid={`workflow-meta-${wf.slug}`}
                                className="text-[10px] text-muted-foreground whitespace-nowrap"
                              >
                                {metaLine}
                              </div>
                            ) : null}
                          </div>

                          <div className="flex flex-col items-end justify-between gap-1 shrink-0 self-stretch">
                            {isSelected && (
                              <span
                                data-testid="workflow-selected-check"
                                aria-hidden="true"
                                className="h-[18px] w-[18px] rounded-full bg-success text-success-foreground inline-flex items-center justify-center shrink-0"
                              >
                                <Check className="h-2.5 w-2.5 stroke-[3]" />
                              </span>
                            )}
                            {!effectiveIsMobile && (
                              <span
                                data-testid={`workflow-meta-${wf.slug}`}
                                className="text-[10px] text-muted-foreground whitespace-nowrap mt-auto"
                              >
                                {metaLine}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === "auto" && (
        <div
          id="orchestration-panel-auto"
          role="tabpanel"
          aria-labelledby="orchestration-tab-auto"
          className="space-y-2"
        >
          <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            {tWf("picker.sections.autoTeam")}
          </div>
          <div
            role="menu"
            aria-label={tWf("picker.tabs.autoTeam")}
            className="rounded-xl border border-loop/35 bg-loop/10 p-3 space-y-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-loop min-w-0">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-loop" />
                <span className="truncate">{tWf("picker.autoPanel.title")}</span>
              </div>
              {isAutoTeamActive && (
                <span
                  data-testid="orchestration-auto-active-badge"
                  className="inline-flex items-center h-5 px-2 rounded-full border border-loop/40 bg-loop/18 text-loop text-[10px] font-semibold shrink-0"
                >
                  {tWf("picker.autoPanel.enabledBadge")}
                </span>
              )}
            </div>
            <p className="text-[11.5px] leading-relaxed text-muted-foreground">
              {tWf("picker.autoPanel.description")}
            </p>
            <div className="flex items-center gap-2 pt-0.5">
              <button
                type="button"
                role="menuitem"
                data-testid="orchestration-auto-action"
                onClick={() => {
                  if (isAutoTeamActive) {
                    onToggleEnabled(false);
                    setMenuOpen(false);
                  } else {
                    handleEnableAutoTeam(true);
                  }
                }}
                className={cn(
                  "flex-1 inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  isAutoTeamActive
                    ? "border border-loop/40 bg-background/80 text-loop hover:bg-loop/15"
                    : "bg-loop text-loop-foreground hover:bg-loop/90 shadow-sm",
                )}
              >
                <Sparkles className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {isAutoTeamActive
                    ? tWf("picker.autoPanel.disableButton")
                    : tWf("picker.autoPanel.enableButton")}
                </span>
              </button>
            </div>
          </div>

          {(onEditTeam || onToggleSetup) && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                if (onEditTeam) {
                  onEditTeam();
                } else {
                  onToggleSetup?.();
                }
              }}
              className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left text-xs hover:bg-accent transition-colors text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Settings2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span>{t("composer.editTeamAndGuardrails")}</span>
            </button>
          )}
        </div>
      )}

      {activeTab === "presets" && (
        <div
          id="orchestration-panel-presets"
          role="tabpanel"
          aria-labelledby="orchestration-tab-presets"
          className="space-y-2"
        >
          <div className="px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            {tWf("picker.sections.presets")}
          </div>
          {renderPresetsList()}
        </div>
      )}
      </div>
      {showScrollCue && (
        <div
          data-testid="orchestration-scroll-cue"
          className="shrink-0 flex items-center justify-center gap-1 py-1 border-t border-border/60 bg-muted/30 text-[10px] font-medium text-muted-foreground"
        >
          <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{tWf("picker.scrollMore")}</span>
        </div>
      )}
    </div>
  );

  const renderUnifiedFooter = () => (
    <div className="px-3 py-2 bg-muted/40 border-t border-border flex items-center justify-between gap-2 text-[11.5px] shrink-0">
      <button
        type="button"
        role="switch"
        aria-checked={isAutoTeamActive}
        aria-label={tWf("picker.footer.autoTeamToggleAria")}
        data-testid="orchestration-footer-auto-toggle"
        onClick={handleToggleFooterAutoTeam}
        className="inline-flex items-center gap-2 rounded-md py-1 pr-1 text-foreground/90 hover:text-foreground font-medium cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
      >
        <span
          aria-hidden="true"
          data-testid="orchestration-footer-auto-toggle-track"
          className={cn(
            "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors",
            isAutoTeamActive
              ? "bg-primary border-primary"
              : "bg-muted border-border",
          )}
        >
          <span
            data-testid="orchestration-footer-auto-toggle-thumb"
            className={cn(
              "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
              isAutoTeamActive ? "translate-x-4" : "translate-x-0.5",
            )}
          />
        </span>
        <span className="whitespace-nowrap">
          {tWf("picker.footer.autoTeamToggle")}
        </span>
      </button>

      {(onBrowseWorkflowLibrary || onCreateNewWorkflow) && (
        <div className="inline-flex items-center gap-2.5 shrink-0 min-w-0">
          {onBrowseWorkflowLibrary && (
            <button
              type="button"
              data-testid="orchestration-browse-library"
              onClick={() => {
                setMenuOpen(false);
                onBrowseWorkflowLibrary();
              }}
              className="inline-flex items-center gap-1 font-semibold text-primary hover:text-primary/80 hover:underline cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
            >
              <span>{tWf("picker.footer.browseLibrary")}</span>
              <ArrowRight className="h-3 w-3 shrink-0" aria-hidden="true" />
            </button>
          )}
          {onCreateNewWorkflow && (
            <button
              type="button"
              data-testid="orchestration-new-workflow"
              onClick={() => {
                setMenuOpen(false);
                onCreateNewWorkflow();
              }}
              className="inline-flex items-center gap-0.5 font-semibold text-primary hover:text-primary/80 hover:underline cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
            >
              <span>{tWf("picker.footer.newWorkflow")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );

  const renderUnifiedTabs = (compact: boolean) => (
    <div
      role="tablist"
      aria-label={tWf("picker.tabs.ariaLabel")}
      className={cn(
        "p-0.5 gap-0.5 rounded-lg bg-muted/50 border border-border min-w-0",
        compact ? "grid grid-cols-3 w-full" : "inline-flex items-center",
      )}
    >
      <button
        id="orchestration-tab-workflows"
        type="button"
        role="tab"
        aria-selected={activeTab === "workflows"}
        aria-controls="orchestration-panel-workflows"
        data-testid="orchestration-tab-workflows"
        onClick={() => setActiveTab("workflows")}
        className={cn(
          "inline-flex items-center justify-center gap-1 rounded-md font-semibold transition-colors cursor-pointer min-w-0 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          compact ? "px-2 py-1 text-[11px]" : "px-2.5 py-1 text-[11.5px]",
          activeTab === "workflows"
            ? "bg-primary/12 text-primary ring-1 ring-inset ring-primary/40"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate">{tWf("picker.tabs.workflows")}</span>
      </button>

      <button
        id="orchestration-tab-auto"
        type="button"
        role="tab"
        aria-selected={activeTab === "auto"}
        aria-controls="orchestration-panel-auto"
        data-testid="orchestration-tab-auto"
        onClick={() => setActiveTab("auto")}
        className={cn(
          "inline-flex items-center justify-center gap-1 rounded-md font-semibold transition-colors cursor-pointer min-w-0 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          compact ? "px-2 py-1 text-[11px]" : "px-2.5 py-1 text-[11.5px]",
          activeTab === "auto"
            ? "bg-primary/12 text-primary ring-1 ring-inset ring-primary/40"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate">
          {compact ? tWf("picker.tabs.autoShort") : tWf("picker.tabs.autoTeam")}
        </span>
      </button>

      <button
        id="orchestration-tab-presets"
        type="button"
        role="tab"
        aria-selected={activeTab === "presets"}
        aria-controls="orchestration-panel-presets"
        data-testid="orchestration-tab-presets"
        onClick={() => setActiveTab("presets")}
        className={cn(
          "inline-flex items-center justify-center gap-1 rounded-md font-semibold transition-colors cursor-pointer min-w-0 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          compact ? "px-2 py-1 text-[11px]" : "px-2.5 py-1 text-[11.5px]",
          activeTab === "presets"
            ? "bg-primary/12 text-primary ring-1 ring-inset ring-primary/40"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate">{tWf("picker.tabs.presets")}</span>
      </button>
    </div>
  );

  const renderUnifiedPopover = () => {
    if (!hasUnifiedPicker || !isMenuOpen) return null;

    if (effectiveIsMobile && typeof document !== "undefined") {
      return createPortal(
        <div
          data-testid="orchestration-mobile-backdrop"
          data-orchestration-popover="true"
          onClick={() => setMenuOpen(false)}
          className="fixed inset-0 z-[60] bg-black/55 backdrop-blur-[1px] flex items-end justify-center"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={tWf("picker.popoverAria")}
            data-testid="orchestration-mobile-sheet"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-full rounded-t-2xl border-t border-x border-border bg-card text-card-foreground shadow-2xl max-h-[80dvh] flex flex-col overflow-hidden"
          >
            <div
              aria-hidden="true"
              className="w-9 h-1 rounded-full bg-muted-foreground/30 mx-auto mt-2 mb-1 shrink-0"
            />
            <div className="px-3 pt-1 pb-2.5 border-b border-border bg-muted/35 space-y-2 shrink-0">
              <div className="flex items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1.5 text-xs font-bold text-foreground min-w-0">
                  <Zap
                    className="h-3.5 w-3.5 shrink-0 text-primary"
                    aria-hidden="true"
                  />
                  <span className="truncate">{tWf("picker.mobileTitle")}</span>
                </div>
                <button
                  type="button"
                  data-testid="orchestration-mobile-close"
                  aria-label={tWf("picker.closeAria")}
                  onClick={() => setMenuOpen(false)}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              {renderUnifiedTabs(true)}
            </div>

            {renderUnifiedBody()}
            {renderUnifiedFooter()}
          </div>
        </div>,
        document.body,
      );
    }

    return (
      <div
        role="dialog"
        aria-label={tWf("picker.popoverAria")}
        data-testid="orchestration-popover"
        data-orchestration-popover="true"
        style={desktopPopoverStyle}
        className={cn(
          "absolute w-[480px] max-w-[calc(100vw-2rem)] rounded-2xl border border-border bg-card text-card-foreground shadow-2xl z-50 overflow-hidden flex flex-col",
          !desktopPopoverStyle &&
            "bottom-full left-0 mb-2 max-h-[min(560px,calc(100dvh-6rem))]",
        )}
      >
        <div className="px-3 py-2.5 bg-muted/40 border-b border-border flex items-center justify-between gap-2 shrink-0">
          {renderUnifiedTabs(false)}
          <span
            data-testid="orchestration-wf-shortcut"
            className="font-mono text-[10.5px] font-medium text-muted-foreground px-1.5 py-0.5 rounded-md bg-background/80 border border-border shrink-0"
          >
            {tWf("picker.shortcutHint")}
          </span>
        </div>

        {renderUnifiedBody()}
        {renderUnifiedFooter()}
      </div>
    );
  };

  return (
    <div
      ref={containerRef}
      className="relative inline-flex items-center shrink-0"
      onMouseEnter={() => setShowTooltip(true)}
      onMouseLeave={() => setShowTooltip(false)}
    >
      <button
        type="button"
        role={hasUnifiedPicker ? undefined : "switch"}
        data-testid="teamwork-composer-trigger"
        data-active={isWorkflowActive || enabled ? "true" : "false"}
        data-orchestration-mode={
          isWorkflowActive ? "workflow" : enabled ? "teamwork" : "none"
        }
        aria-checked={hasUnifiedPicker ? undefined : enabled}
        aria-haspopup={hasUnifiedPicker ? "dialog" : undefined}
        aria-expanded={hasUnifiedPicker ? isMenuOpen : undefined}
        aria-label={
          hasUnifiedPicker ? tWf("picker.triggerAria") : t("composer.enableAria")
        }
        aria-disabled={disabled}
        disabled={disabled}
        onFocus={() => setShowTooltip(true)}
        onBlur={() => setShowTooltip(false)}
        onClick={() => {
          if (disabled) return;
          setShowTooltip(false);
          if (hasUnifiedPicker) {
            setMenuOpen(!isMenuOpen);
            return;
          }
          if (enabled) {
            setMenuOpen(false);
            onToggleEnabled(false);
          } else {
            onToggleEnabled(true);
          }
        }}
        className={cn(
          "relative h-7 w-7 inline-flex items-center justify-center rounded-lg border transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2",
          isWorkflowActive
            ? "border-primary/45 bg-primary/12 text-primary hover:bg-primary/20 focus-visible:ring-ring"
            : enabled
              ? "border-loop/40 bg-loop/15 text-loop hover:bg-loop/20 focus-visible:ring-ring"
              : "border-transparent text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring",
          disabled &&
            "opacity-45 cursor-not-allowed hover:bg-transparent hover:text-muted-foreground",
        )}
      >
        {isWorkflowActive || (hasUnifiedPicker && !enabled) ? (
          <Zap className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <Users className="h-3.5 w-3.5 shrink-0" />
        )}
        {isWorkflowActive ? (
          <span
            data-testid="workflow-active-dot"
            aria-hidden="true"
            className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-success ring-[1.5px] ring-card pointer-events-none"
          />
        ) : (
          enabled && (
            <span
              data-testid="teamwork-active-dot"
              aria-hidden="true"
              className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-loop ring-[1.5px] ring-card pointer-events-none"
            />
          )
        )}
      </button>

      {/* Unified 3-tab Orchestration Popover / Mobile Sheet */}
      {renderUnifiedPopover()}

      {/* Legacy Team Preset Menu (when workflows are omitted/empty) */}
      {!hasUnifiedPicker && enabled && isMenuOpen && (
        <div
          role="menu"
          aria-label={t("composer.menuAria")}
          data-orchestration-popover="true"
          className="absolute bottom-full left-0 mb-2 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card text-card-foreground shadow-xl z-50 p-1.5 space-y-1 text-xs"
        >
          {onSelectAuto && (
            <>
              <div className="px-2 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t("composer.builtIn")}
              </div>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  onSelectAuto();
                  setMenuOpen(false);
                }}
                className={cn(
                  "w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-md text-left transition-colors",
                  isAutoRoles
                    ? "bg-accent text-foreground font-medium"
                    : "hover:bg-accent/70 text-foreground",
                )}
              >
                <span className="min-w-0 flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-loop shrink-0" />
                  <span className="flex flex-col min-w-0">
                    <span className="truncate">{t("composer.auto")}</span>
                    <span className="text-[10px] font-normal text-muted-foreground truncate">
                      {t("composer.autoSubtitle")}
                    </span>
                  </span>
                </span>
                {isAutoRoles && (
                  <Check className="h-3 w-3 text-primary shrink-0" />
                )}
              </button>
              <div className="h-px bg-border/60 my-1" />
            </>
          )}
          <div className="px-2 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
            {t("composer.customTeams")}
          </div>
          {presets.length === 0 ? (
            <div className="px-2 py-1.5 text-[11px] text-muted-foreground">
              {t("composer.noCustomTeams")}
            </div>
          ) : (
            <div className="max-h-48 overflow-y-auto space-y-0.5">
              {presets.map((preset) => {
                const isSelected = config.presetId === preset.id;
                const roleCount = countPresetRoles(preset);
                const isBuiltIn = Boolean(
                  preset.is_default ||
                    preset.id.toLowerCase().startsWith("builtin:"),
                );
                return (
                  <div
                    key={preset.id}
                    className={cn(
                      "group flex items-center gap-1 rounded-md transition-colors",
                      isSelected
                        ? "bg-accent text-foreground font-medium"
                        : "hover:bg-accent/70 text-foreground",
                    )}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onSelectPreset?.(preset);
                        setMenuOpen(false);
                      }}
                      className="flex-1 min-w-0 flex items-center justify-between gap-2 px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring rounded-md"
                    >
                      <span className="min-w-0 flex items-center gap-1.5">
                        <span className="truncate">{preset.name}</span>
                        {isBuiltIn && (
                          <span className="px-1.5 py-0.5 rounded-full border border-info/35 bg-info/12 text-info text-[9.5px] font-semibold leading-none shrink-0">
                            {t("composer.builtIn")}
                          </span>
                        )}
                      </span>
                      <span className="inline-flex items-center gap-1.5 shrink-0">
                        {roleCount > 0 && (
                          <span className="text-[10px] text-muted-foreground">
                            {t("composer.rolesCount", { count: roleCount })}
                          </span>
                        )}
                        {isSelected && (
                          <Check className="h-3 w-3 text-primary" />
                        )}
                      </span>
                    </button>
                    {isBuiltIn && (onDuplicatePreset || onEditPreset) ? (
                      <button
                        type="button"
                        aria-label={t("composer.duplicateAria", {
                          name: preset.name,
                        })}
                        title={t("composer.duplicateTitle", {
                          name: preset.name,
                        })}
                        onClick={(e) => {
                          e.stopPropagation();
                          setMenuOpen(false);
                          if (onDuplicatePreset) onDuplicatePreset(preset);
                          else onEditPreset?.(preset);
                        }}
                        className="shrink-0 mr-1 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <Copy className="h-3 w-3" />
                      </button>
                    ) : (
                      onEditPreset && (
                        <button
                          type="button"
                          aria-label={t("composer.editAria", {
                            name: preset.name,
                          })}
                          title={t("composer.editTitle", {
                            name: preset.name,
                          })}
                          onClick={(e) => {
                            e.stopPropagation();
                            setMenuOpen(false);
                            onEditPreset(preset);
                          }}
                          className="shrink-0 mr-1 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                      )
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {(onEditTeam || onCreateNewTeam || onToggleSetup) && (
            <>
              <div className="h-px bg-border/60 my-1" />

              {(onEditTeam || onToggleSetup) && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    if (onEditTeam) {
                      onEditTeam();
                    } else {
                      onToggleSetup?.();
                    }
                  }}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left hover:bg-accent transition-colors text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Settings2 className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <span>{t("composer.editTeamAndGuardrails")}</span>
                </button>
              )}

              {(onCreateNewTeam || onToggleSetup) && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    if (onCreateNewTeam) {
                      onCreateNewTeam();
                    } else {
                      onToggleSetup?.();
                    }
                  }}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left hover:bg-accent transition-colors text-primary font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Plus className="h-3.5 w-3.5 shrink-0" />
                  <span>{t("composer.createNewTeam")}</span>
                </button>
              )}
            </>
          )}
        </div>
      )}

      {showTooltip && !isMenuOpen && (
        <div
          role="tooltip"
          className="absolute bottom-full right-0 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 mb-2 w-64 max-w-[min(16rem,calc(100vw-2rem))] rounded-lg bg-popover text-popover-foreground px-3 py-2 text-[11px] leading-relaxed shadow-xl border border-border z-50 pointer-events-none"
        >
          {resolvedTooltipText}
        </div>
      )}
    </div>
  );
}
