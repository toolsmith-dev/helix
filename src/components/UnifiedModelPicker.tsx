import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowRightLeft,
  Bot,
  Check,
  Loader2,
  Plus,
  Search,
  Server,
  Star,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  RemoteAgentSummary,
  SessionConfigOption,
  Transport,
} from "../types";
import { cn } from "../lib/utils";
import { getCaptainAgentCompatibilityWarning } from "../utils/captainAgentCompatibility";
import AgentIcon from "./AgentIcon";
import SearchableConfigSelect from "./SearchableConfigSelect";

const FAVORITES_STORAGE_KEY = "helix:favorite-models";

function loadFavoriteModels(): string[] {
  try {
    const raw = window.localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function saveFavoriteModels(keys: string[]) {
  try {
    window.localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(keys));
  } catch {
    // ignore storage errors
  }
}

function isModelOption(opt: SessionConfigOption): boolean {
  const cat = (opt.category ?? "").toLowerCase();
  const id = opt.id.toLowerCase();
  const name = opt.name.toLowerCase();
  return (
    cat === "model" ||
    id === "model" ||
    id === "devin_version" ||
    name === "model"
  );
}

function isReasoningOption(opt: SessionConfigOption): boolean {
  const cat = (opt.category ?? "").toLowerCase();
  const id = opt.id.toLowerCase();
  const name = opt.name.toLowerCase();
  return (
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

export interface UnifiedModelPickerProps {
  agents: AgentConnection[];
  selectedAgentId: string;
  isConnectingAgent?: boolean;
  configOptions: SessionConfigOption[];
  disabled?: boolean;
  dimmed?: boolean;
  align?: "left" | "right";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectAgent: (agentId: string) => void;
  onChangeConfigOption: (configId: string, value: string) => void;
  onSwitchModelWithHandoff?: (
    configId: string,
    value: string,
    choiceName: string,
  ) => void;
  onManageAgents: () => void;
  // Remote worker mode (Issue #29)
  workerNodeName?: string | null;
  remoteAgents?: RemoteAgentSummary[];
  isLoadingRemoteAgents?: boolean;
  /** Optional collapsed telemetry summary appended to the trigger hover tooltip (Simple Mode). */
  telemetryTooltip?: string | null;
  /** True when the picker is rendered for a Captain Mode session. */
  isCaptainSession?: boolean;
  /** Optional formatted keyboard shortcut hint appended to the trigger tooltip. */
  shortcutHint?: string | null;
  /** Optional formatted effort cycling shortcut hint appended to the trigger tooltip. */
  effortShortcutHint?: string | null;
  /** Optional subtle role badge rendered inside the trigger button (e.g. "Captain" when a dispatch target override is active). */
  roleBadge?: string | null;
  /** When true, renders the 3-pane Agent/Model/Reasoning + Session Options body inline without a trigger button or floating dialog. */
  embedded?: boolean;
  /** Optional label for the empty/default agent entry in the left rail (defaults to "Local only" or "Worker default"). */
  emptyAgentLabel?: string;
  /** Optional description shown in the middle pane when no specific agent is selected. */
  emptyAgentDescription?: string;
  /** Optional label for the empty/inherited model row in the model list. */
  emptyModelLabel?: string | null;
  /** Hide the "Manage agents" footer action in the left rail. */
  hideManageAgents?: boolean;
  /** Hide the empty/local-only entry in the left rail (e.g. when a specific Cloud ACP agent must be selected). */
  hideEmptyAgentOption?: boolean;
  /** Render the popover in a document.body portal so overflow-hidden ancestors cannot clip it. */
  portalPopover?: boolean;
}

export default function UnifiedModelPicker({
  agents,
  selectedAgentId,
  isConnectingAgent = false,
  configOptions,
  disabled = false,
  dimmed = false,
  align = "left",
  open,
  onOpenChange,
  onSelectAgent,
  onChangeConfigOption,
  onSwitchModelWithHandoff,
  onManageAgents,
  workerNodeName = null,
  remoteAgents,
  isLoadingRemoteAgents = false,
  telemetryTooltip = null,
  isCaptainSession = false,
  shortcutHint = null,
  effortShortcutHint = null,
  roleBadge = null,
  embedded = false,
  emptyAgentLabel,
  emptyAgentDescription,
  emptyModelLabel = null,
  hideManageAgents = false,
  hideEmptyAgentOption = false,
  portalPopover = false,
}: UnifiedModelPickerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [search, setSearch] = useState("");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [favorites, setFavorites] = useState<string[]>(() =>
    loadFavoriteModels(),
  );
  const [desktopShiftX, setDesktopShiftX] = useState<number>(0);
  const [portalStyle, setPortalStyle] = useState<{
    left: number;
    top: number;
    width: number;
  } | null>(null);

  useLayoutEffect(() => {
    if (!portalPopover || embedded || !open) {
      setPortalStyle(null);
      return;
    }
    const updatePortalPosition = () => {
      const containerEl = containerRef.current;
      if (!containerEl || typeof window === "undefined") return;
      const triggerRect = containerEl.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const width = Math.min(640, Math.max(280, viewportWidth - 24));
      const left = Math.min(
        Math.max(triggerRect.left, 12),
        Math.max(12, viewportWidth - 12 - width),
      );
      const measuredHeight = Math.min(
        popoverRef.current?.offsetHeight || 380,
        viewportHeight - 24,
      );
      const aboveTop = triggerRect.top - 8 - measuredHeight;
      const top =
        aboveTop >= 12
          ? aboveTop
          : Math.min(
              triggerRect.bottom + 8,
              Math.max(12, viewportHeight - 12 - measuredHeight),
            );
      setPortalStyle({
        left: Math.round(left),
        top: Math.round(top),
        width: Math.round(width),
      });
    };
    updatePortalPosition();
    window.addEventListener("resize", updatePortalPosition);
    return () => {
      window.removeEventListener("resize", updatePortalPosition);
    };
  }, [open, portalPopover, embedded]);

  useLayoutEffect(() => {
    if (embedded || !open || portalPopover) {
      setDesktopShiftX(0);
      return;
    }
    const VIEWPORT_MARGIN = 12;
    const DEFAULT_DESKTOP_WIDTH = 640;

    const updateHorizontalClamp = () => {
      if (typeof window === "undefined") {
        setDesktopShiftX(0);
        return;
      }
      const isMobileViewport =
        (typeof window.matchMedia === "function" &&
          window.matchMedia("(max-width: 767px)").matches) ||
        window.innerWidth < 768;
      if (isMobileViewport) {
        setDesktopShiftX(0);
        return;
      }
      const containerEl = containerRef.current;
      if (!containerEl) return;

      const viewportWidth = window.innerWidth;
      const maxAvailableWidth = Math.max(0, viewportWidth - VIEWPORT_MARGIN * 2);
      const measuredWidth = popoverRef.current?.offsetWidth ?? 0;
      const popoverWidth = Math.min(
        measuredWidth > 0 ? measuredWidth : DEFAULT_DESKTOP_WIDTH,
        maxAvailableWidth,
      );
      const triggerRect = containerEl.getBoundingClientRect();
      const unclampedLeft =
        align === "right" ? triggerRect.right - popoverWidth : triggerRect.left;
      const maxLeft = Math.max(
        VIEWPORT_MARGIN,
        viewportWidth - VIEWPORT_MARGIN - popoverWidth,
      );
      const clampedLeft = Math.min(
        Math.max(unclampedLeft, VIEWPORT_MARGIN),
        maxLeft,
      );
      const nextShift = Math.round(clampedLeft - unclampedLeft);
      setDesktopShiftX((prev) => (prev === nextShift ? prev : nextShift));
    };

    updateHorizontalClamp();
    window.addEventListener("resize", updateHorizontalClamp);
    return () => {
      window.removeEventListener("resize", updateHorizontalClamp);
    };
  }, [open, align, embedded, portalPopover]);

  useEffect(() => {
    if (embedded) return;
    if (!open) {
      setSearch("");
      return;
    }
    const isMobileViewport =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 767px)").matches;
    if (!isMobileViewport) {
      searchInputRef.current?.focus();
    }
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest?.('[data-searchable-select-popover="true"]')
      ) {
        return;
      }
      const targetNode = e.target as Node | null;
      if (!targetNode) return;
      if (containerRef.current?.contains(targetNode)) return;
      if (popoverRef.current?.contains(targetNode)) return;
      onOpenChange(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onOpenChange]);

  const isRemoteWorkerMode = Boolean(workerNodeName);
  const effectiveAgents = useMemo<AgentConnection[]>(() => {
    if (!isRemoteWorkerMode) return agents;
    return (remoteAgents ?? []).map((ra) => ({
      id: ra.id,
      name: ra.name,
      transport: ra.transport as Transport,
      config: "{}",
      is_default: ra.isDefault,
      default_config_options: "{}",
      created_at: "",
    }));
  }, [isRemoteWorkerMode, agents, remoteAgents]);

  const activeAgent = useMemo(
    () => effectiveAgents.find((a) => a.id === selectedAgentId) ?? null,
    [effectiveAgents, selectedAgentId],
  );

  const activeCaptainWarning = useMemo(
    () =>
      isCaptainSession && activeAgent
        ? getCaptainAgentCompatibilityWarning(activeAgent)
        : null,
    [isCaptainSession, activeAgent],
  );

  const isBusy = isConnectingAgent || isLoadingRemoteAgents;

  const { modelOpt, reasoningOpt, otherOpts } = useMemo(() => {
    const model = configOptions.find(isModelOption) ?? null;
    const reasoning =
      configOptions.find((o) => o !== model && isReasoningOption(o)) ?? null;
    const others = configOptions.filter(
      (o) => o !== model && o !== reasoning,
    );
    return { modelOpt: model, reasoningOpt: reasoning, otherOpts: others };
  }, [configOptions]);

  const activeModelChoice = useMemo(
    () =>
      modelOpt?.options.find((c) => c.value === modelOpt.currentValue) ?? null,
    [modelOpt],
  );
  const activeReasoningChoice = useMemo(
    () =>
      reasoningOpt?.options.find(
        (c) => c.value === reasoningOpt.currentValue,
      ) ?? null,
    [reasoningOpt],
  );

  const emptyAgentFallbackLabel =
    emptyAgentLabel ?? (isRemoteWorkerMode ? "Worker default" : "Local only");

  const modelLabel =
    activeModelChoice?.name ||
    modelOpt?.currentValue ||
    emptyModelLabel ||
    activeAgent?.name ||
    emptyAgentFallbackLabel;
  const reasoningLabel =
    activeReasoningChoice?.name ?? reasoningOpt?.currentValue ?? null;

  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  const makeFavKey = (value: string) => `${selectedAgentId}::${value}`;

  const toggleFavorite = (value: string) => {
    const key = makeFavKey(value);
    const next = favoriteSet.has(key)
      ? favorites.filter((k) => k !== key)
      : [...favorites, key];
    setFavorites(next);
    saveFavoriteModels(next);
  };

  const filteredModels = useMemo(() => {
    if (!modelOpt) return [];
    const q = search.trim().toLowerCase();
    return modelOpt.options.filter((c) => {
      if (favoritesOnly && !favoriteSet.has(makeFavKey(c.value))) {
        return false;
      }
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.value.toLowerCase().includes(q) ||
        (c.description && c.description.toLowerCase().includes(q)) ||
        (c.group && c.group.toLowerCase().includes(q))
      );
    });
  }, [modelOpt, search, favoritesOnly, favoriteSet, selectedAgentId]);

  const triggerAriaLabel = modelOpt ? "Model" : "Select agent";

  const pickerBody = (
    <>
      {activeCaptainWarning && (
        <div
          role="status"
          data-testid="captain-agent-compatibility-warning"
          data-warning-code={activeCaptainWarning.code}
          className="px-3 py-2 border-b border-warning/30 bg-warning/10 text-xs text-warning flex items-start gap-2 shrink-0"
        >
          <AlertTriangle className="h-3.5 w-3.5 text-warning shrink-0 mt-0.5" />
          <div className="min-w-0 space-y-0.5">
            <div className="font-semibold text-[11px] flex items-center gap-1.5 flex-wrap">
              <span>{activeCaptainWarning.title}</span>
              <span className="inline-flex items-center rounded-full border border-warning/35 bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium">
                {activeCaptainWarning.badge}
              </span>
            </div>
            <p className="text-[11px] opacity-90 leading-snug">
              {activeCaptainWarning.message}
            </p>
          </div>
        </div>
      )}

      <div
        className={cn(
          "flex flex-col md:flex-row",
          embedded
            ? "shrink-0 md:h-[268px] md:overflow-hidden"
            : "flex-1 min-h-0 overflow-hidden md:flex-none md:h-[320px]",
        )}
      >
        {/* Left Rail (desktop) / Top Agent Pills (mobile): Favorites + ACP Agents + Manage */}
        <div
          data-testid="model-picker-agent-strip"
          className={cn(
            "w-full shrink-0 border-b md:border-b-0 md:border-r border-border/70 bg-muted/25 flex items-center md:items-stretch",
            "flex-nowrap overflow-x-auto overscroll-x-contain py-1.5 px-2 gap-1.5 [scrollbar-width:thin]",
            "sm:flex-wrap sm:overflow-x-visible sm:max-h-[104px] sm:overflow-y-auto sm:p-2",
            "md:max-h-none md:overflow-y-visible md:w-44 md:h-full md:flex-col md:flex-nowrap md:py-2 md:px-1.5 md:gap-1",
          )}
        >
          <button
            type="button"
            aria-label="Filter favorite models"
            aria-pressed={favoritesOnly}
            title="Starred models"
            onClick={() => setFavoritesOnly((v) => !v)}
            className={cn(
              "shrink-0 whitespace-nowrap w-auto md:w-full h-8 md:h-7 px-2.5 md:px-2 rounded-lg md:rounded-md flex items-center gap-1.5 text-xs transition-colors",
              favoritesOnly
                ? "bg-warning/15 text-warning font-medium ring-1 ring-warning/35 md:ring-0"
                : "bg-background/60 md:bg-transparent text-muted-foreground hover:text-foreground hover:bg-accent",
            )}
          >
            <Star
              className={cn(
                "h-3.5 w-3.5 md:h-3 md:w-3 shrink-0",
                favoritesOnly && "fill-current",
              )}
            />
            <span className="truncate">Starred</span>
          </button>

          <div className="hidden md:block h-px bg-border/60 my-0.5 mx-1 shrink-0" />

          <div className="contents md:flex md:flex-col md:flex-1 md:min-h-0 md:overflow-y-auto md:gap-0.5">
            {isRemoteWorkerMode && (
              <div className="hidden md:flex items-center gap-1.5 px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-info/90">
                <Server className="h-3 w-3 shrink-0" />
                <span className="truncate">{workerNodeName}</span>
              </div>
            )}
            {isRemoteWorkerMode && !hideEmptyAgentOption && (
              <button
                type="button"
                aria-label={emptyAgentFallbackLabel}
                title={`Use ${workerNodeName}'s default agent and model`}
                onClick={() => {
                  setFavoritesOnly(false);
                  onSelectAgent("");
                }}
                className={cn(
                  "relative whitespace-nowrap w-auto md:w-full h-8 md:h-7 px-2.5 md:px-2 rounded-lg md:rounded-md flex items-center gap-1.5 text-left text-xs transition-colors shrink-0",
                  !selectedAgentId
                    ? "bg-primary/15 text-foreground font-medium ring-1 ring-primary/40 md:bg-accent md:ring-0"
                    : "bg-background/60 md:bg-transparent text-muted-foreground hover:text-foreground hover:bg-accent/60",
                )}
              >
                {!selectedAgentId && (
                  <span className="hidden md:block absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-r bg-primary" />
                )}
                <Server className="h-3.5 w-3.5 md:h-3 md:w-3 shrink-0 text-info" />
                <span className="truncate">{emptyAgentFallbackLabel}</span>
              </button>
            )}
            {effectiveAgents.map((conn) => {
              const isActive = selectedAgentId === conn.id;
              const optionWarning = isCaptainSession
                ? getCaptainAgentCompatibilityWarning(conn)
                : null;
              return (
                <button
                  key={conn.id}
                  type="button"
                  aria-label={`Agent ${conn.name}`}
                  title={
                    optionWarning
                      ? `${conn.name} (${conn.transport}) — ${optionWarning.title}`
                      : `${conn.name} (${conn.transport})`
                  }
                  onClick={() => {
                    setFavoritesOnly(false);
                    onSelectAgent(conn.id);
                  }}
                  className={cn(
                    "relative whitespace-nowrap w-auto md:w-full h-8 md:h-7 px-2.5 md:px-2 rounded-lg md:rounded-md flex items-center gap-1.5 text-left text-xs transition-colors shrink-0",
                    isActive
                      ? "bg-primary/15 text-foreground font-medium ring-1 ring-primary/40 md:bg-accent md:ring-0"
                      : "bg-background/60 md:bg-transparent text-muted-foreground hover:text-foreground hover:bg-accent/60",
                  )}
                >
                  {isActive && (
                    <span className="hidden md:block absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-r bg-primary" />
                  )}
                  <AgentIcon agent={conn} className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate max-w-[140px] md:max-w-none flex-1">
                    {conn.name}
                  </span>
                  {optionWarning && (
                    <AlertTriangle
                      data-testid="captain-agent-option-warning"
                      aria-label={optionWarning.badge}
                      className="h-3 w-3 text-warning shrink-0"
                    />
                  )}
                </button>
              );
            })}
            {isRemoteWorkerMode &&
              isLoadingRemoteAgents &&
              effectiveAgents.length === 0 && (
                <div className="flex items-center gap-1.5 px-2 py-1.5 text-[11px] text-muted-foreground whitespace-nowrap shrink-0">
                  <Loader2 className="h-3 w-3 animate-spin shrink-0" />
                  <span className="truncate">Probing agents…</span>
                </div>
              )}
            {!isRemoteWorkerMode && !hideEmptyAgentOption && (
              <button
                type="button"
                aria-label={emptyAgentFallbackLabel}
                title={emptyAgentFallbackLabel}
                onClick={() => onSelectAgent("")}
                className={cn(
                  "relative whitespace-nowrap w-auto md:w-full h-8 md:h-7 px-2.5 md:px-2 rounded-lg md:rounded-md flex items-center gap-1.5 text-left text-xs transition-colors shrink-0",
                  !selectedAgentId
                    ? "bg-primary/15 text-foreground font-medium ring-1 ring-primary/40 md:bg-accent md:ring-0"
                    : "bg-background/60 md:bg-transparent text-muted-foreground hover:text-foreground hover:bg-accent/60",
                )}
              >
                {!selectedAgentId && (
                  <span className="hidden md:block absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-r bg-primary" />
                )}
                <Bot className="h-3.5 w-3.5 md:h-3 md:w-3 shrink-0 opacity-75" />
                <span className="truncate">{emptyAgentFallbackLabel}</span>
              </button>
            )}
          </div>

          {!isRemoteWorkerMode && !hideManageAgents && (
            <>
              <div className="hidden md:block h-px bg-border/60 my-0.5 mx-1 shrink-0" />

              <button
                type="button"
                aria-label="Manage agents"
                title="Manage ACP agents…"
                onClick={() => {
                  if (!embedded) onOpenChange(false);
                  onManageAgents();
                }}
                className="shrink-0 whitespace-nowrap w-auto md:w-full h-8 md:h-7 px-2.5 md:px-2 rounded-lg md:rounded-md flex items-center gap-1.5 text-xs bg-background/60 md:bg-transparent text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              >
                <Plus className="h-3.5 w-3.5 md:h-3 md:w-3 shrink-0" />
                <span className="truncate">Manage agents</span>
              </button>
            </>
          )}
        </div>

        {/* Middle Pane: Searchable Models */}
        <div
          data-testid="model-picker-models-pane"
          className={cn(
            "w-full flex flex-col min-w-0",
            embedded
              ? "shrink-0 min-h-[220px] md:shrink md:flex-1 md:min-h-0 md:h-full"
              : "flex-1 min-h-0",
          )}
        >
          <div className="p-1.5 sm:p-2 border-b border-border/60 shrink-0">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 md:left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="text"
                aria-label="Search models"
                placeholder="Search models..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && modelOpt) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (filteredModels.length > 0) {
                      onChangeConfigOption(
                        modelOpt.id,
                        filteredModels[0].value,
                      );
                      if (!embedded) onOpenChange(false);
                    }
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    onOpenChange(false);
                  }
                }}
                className="w-full h-9 md:h-7 pl-8 md:pl-7 pr-2 rounded-md border border-border bg-background text-base md:text-xs placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
              />
            </div>
          </div>

          <div
            data-testid="model-picker-models-list"
            className={cn(
              "overflow-y-auto p-1.5 space-y-0.5",
              embedded
                ? "min-h-[168px] max-h-[260px] md:flex-1 md:min-h-0 md:max-h-none"
                : "flex-1 min-h-0",
            )}
          >
            {selectedAgentId && isBusy ? (
              <div className="flex items-center gap-2 px-2.5 py-4 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Loading models for {activeAgent?.name ?? "agent"}…</span>
              </div>
            ) : modelOpt && modelOpt.options.length > 0 ? (
              <>
                {emptyModelLabel && (
                  <button
                    type="button"
                    data-testid="model-picker-inherit-model"
                    onClick={() => {
                      onChangeConfigOption(modelOpt.id, "");
                      if (!embedded && !reasoningOpt) onOpenChange(false);
                    }}
                    className={cn(
                      "w-full flex items-center justify-between gap-2 px-2.5 md:px-2 py-2 md:py-1.5 rounded-md text-left text-sm md:text-xs transition-colors",
                      !modelOpt.currentValue
                        ? "bg-primary/15 text-foreground font-medium"
                        : "text-muted-foreground hover:bg-accent/80 hover:text-foreground",
                    )}
                  >
                    <span className="truncate">{emptyModelLabel}</span>
                    {!modelOpt.currentValue && (
                      <Check className="h-4 w-4 md:h-3.5 md:w-3.5 text-primary shrink-0" />
                    )}
                  </button>
                )}
                {filteredModels.length === 0 ? (
                  <div className="px-2.5 py-4 text-xs text-muted-foreground">
                    {favoritesOnly
                      ? "No starred models yet."
                      : "No matching models."}
                  </div>
                ) : (
              filteredModels.map((choice, idx) => {
                const prevGroup =
                  idx > 0 ? filteredModels[idx - 1]?.group : undefined;
                const showGroupHeader =
                  Boolean(choice.group) && choice.group !== prevGroup;
                const isSelected = modelOpt.currentValue === choice.value;
                const isFav = favoriteSet.has(makeFavKey(choice.value));

                return (
                  <div key={choice.value}>
                    {showGroupHeader && (
                      <div
                        className={cn(
                          "px-2 pt-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80",
                          idx > 0 && "mt-1 border-t border-border/50 pt-2",
                        )}
                      >
                        {choice.group}
                      </div>
                    )}
                    <div className="group/row flex items-center gap-1 rounded-md hover:bg-accent/80 pr-1">
                      <button
                        type="button"
                        title={
                          onSwitchModelWithHandoff && !isSelected
                            ? "Click to switch immediately, or Shift+click to switch with context handoff…"
                            : undefined
                        }
                        onClick={(e) => {
                          if (
                            e.shiftKey &&
                            !isSelected &&
                            onSwitchModelWithHandoff
                          ) {
                            onSwitchModelWithHandoff(
                              modelOpt.id,
                              choice.value,
                              choice.name,
                            );
                            if (!embedded) onOpenChange(false);
                            return;
                          }
                          onChangeConfigOption(modelOpt.id, choice.value);
                          if (!embedded && !reasoningOpt) {
                            onOpenChange(false);
                          }
                        }}
                        className="flex-1 min-w-0 flex items-center justify-between gap-2 px-2.5 md:px-2 py-2 md:py-1.5 text-left text-sm md:text-xs"
                      >
                        <div className="min-w-0">
                          <div className="truncate font-medium">
                            {choice.name}
                          </div>
                          {choice.description && (
                            <div className="text-[11px] md:text-[10px] text-muted-foreground truncate">
                              {choice.description}
                            </div>
                          )}
                        </div>
                        {isSelected && (
                          <Check className="h-4 w-4 md:h-3.5 md:w-3.5 text-primary shrink-0" />
                        )}
                      </button>
                      {onSwitchModelWithHandoff && !isSelected && (
                        <button
                          type="button"
                          aria-label={`Switch to ${choice.name} with handoff`}
                          title="Switch with handoff… (Shift+click)"
                          onClick={(e) => {
                            e.stopPropagation();
                            onSwitchModelWithHandoff(
                              modelOpt.id,
                              choice.value,
                              choice.name,
                            );
                            if (!embedded) onOpenChange(false);
                          }}
                          className="h-9 w-9 md:h-auto md:w-auto md:p-1 flex items-center justify-center rounded text-muted-foreground opacity-75 md:opacity-0 md:group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-foreground hover:bg-accent transition-opacity shrink-0"
                        >
                          <ArrowRightLeft className="h-3.5 w-3.5 md:h-3 md:w-3" />
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`${isFav ? "Unstar" : "Star"} ${choice.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleFavorite(choice.value);
                        }}
                        className={cn(
                          "h-9 w-9 md:h-auto md:w-auto md:p-1 flex items-center justify-center rounded transition-opacity shrink-0",
                          isFav
                            ? "text-warning opacity-100"
                            : "text-muted-foreground opacity-75 md:opacity-0 md:group-hover/row:opacity-100 hover:text-foreground",
                        )}
                      >
                        <Star
                          className={cn(
                            "h-3.5 w-3.5 md:h-3 md:w-3",
                            isFav && "fill-current",
                          )}
                        />
                      </button>
                    </div>
                  </div>
                );
              })
                )}
              </>
            ) : !selectedAgentId ? (
              <div className="px-2.5 py-4 text-xs text-muted-foreground">
                {emptyAgentDescription ??
                  (isRemoteWorkerMode
                    ? `Using ${workerNodeName}'s default agent and model. Select a remote agent on the left to choose a specific model.`
                    : "Local-only mode: select an ACP agent to choose a model.")}
              </div>
            ) : (
              <div className="px-2.5 py-4 text-xs text-muted-foreground">
                {activeAgent?.name ?? "This agent"} has no selectable models.
              </div>
            )}
          </div>
        </div>

        {/* Right Pane: Reasoning / Thinking Level */}
        {reasoningOpt && reasoningOpt.options.length > 0 && (
          <div className="w-full md:w-44 md:h-full md:overflow-hidden border-t md:border-t-0 md:border-l border-border/70 flex flex-col min-w-0 shrink-0">
            <div className="px-3 py-1.5 md:py-2 border-b border-border/60 flex items-center justify-between gap-1.5 shrink-0">
              <span className="text-xs font-medium text-foreground truncate">
                {reasoningOpt.name}
              </span>
              {activeModelChoice && (
                <span className="text-[10px] text-muted-foreground truncate">
                  {activeModelChoice.name}
                </span>
              )}
            </div>
            <div className="flex flex-row flex-wrap md:flex-col gap-1.5 md:gap-0 md:space-y-0.5 p-2 md:p-1.5 md:flex-1 md:min-h-0 md:overflow-y-auto">
              {reasoningOpt.options.map((choice) => {
                const isSelected = reasoningOpt.currentValue === choice.value;
                return (
                  <button
                    key={choice.value}
                    type="button"
                    onClick={() => {
                      onChangeConfigOption(reasoningOpt.id, choice.value);
                      if (!embedded) onOpenChange(false);
                    }}
                    className={cn(
                      "w-auto md:w-full min-h-9 md:min-h-0 flex items-center justify-between gap-2 px-3 md:px-2.5 py-1.5 rounded-lg md:rounded-md text-left text-xs transition-colors",
                      isSelected
                        ? "bg-primary/15 text-foreground font-medium ring-1 ring-primary/40 md:bg-accent md:ring-0"
                        : "bg-background/60 md:bg-transparent text-muted-foreground hover:text-foreground hover:bg-accent/70",
                    )}
                  >
                    <span className="truncate">{choice.name}</span>
                    {isSelected && (
                      <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Footer: Active agent & extra config options (e.g. Mode, Devin Cloud options) */}
      {otherOpts.length >= 2 ? (
        <div
          className={cn(
            "border-t border-border/70 bg-muted/20 px-3 space-y-2 shrink-0",
            embedded
              ? "py-2"
              : "pt-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom))] md:py-2.5",
          )}
        >
          <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
            <span className="font-medium uppercase tracking-wider">
              Session Options
            </span>
            <span className="inline-flex min-w-0 items-center gap-1 opacity-80">
              {activeAgent && (
                <AgentIcon
                  agent={activeAgent}
                  className="h-3 w-3 md:h-3.5 md:w-3.5"
                />
              )}
              <span className="truncate">
                {isRemoteWorkerMode
                  ? `${activeAgent ? `${activeAgent.name} (${activeAgent.transport})` : emptyAgentFallbackLabel} · ${workerNodeName}`
                  : activeAgent
                    ? `${activeAgent.name} (${activeAgent.transport})`
                    : emptyAgentFallbackLabel}
              </span>
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-2.5 gap-y-2">
            {otherOpts.map((opt) => {
              const useSearchableDropdown =
                opt.options.length > 4 ||
                opt.id === "org_id" ||
                opt.id === "repos" ||
                opt.id === "playbook_id" ||
                opt.id === "snapshot_id" ||
                opt.id === "max_acu_limit";
              return (
                <div key={opt.id} className="space-y-1 min-w-0">
                  <div className="text-[10px] font-medium text-muted-foreground truncate">
                    {opt.name}
                  </div>
                  {useSearchableDropdown ? (
                    <SearchableConfigSelect
                      ariaLabel={opt.name}
                      optionName={opt.name}
                      optionId={opt.id}
                      optionCategory={opt.category}
                      choices={opt.options}
                      value={opt.currentValue}
                      emptyOptionLabel={
                        opt.options.some((c) => c.value === "")
                          ? undefined
                          : "Default"
                      }
                      placeholder="Default"
                      alwaysShowSearch={true}
                      stopPropagation={true}
                      variant="compact"
                      triggerClassName="w-full h-7 text-[11px]"
                      onChange={(val) => onChangeConfigOption(opt.id, val)}
                    />
                  ) : (
                    <div
                      className="grid h-7 w-full items-center rounded border border-input bg-background p-0.5 gap-0.5"
                      style={{
                        gridTemplateColumns: `repeat(${Math.max(opt.options.length, 1)}, minmax(0, 1fr))`,
                      }}
                      role="group"
                      aria-label={opt.name}
                    >
                      {opt.options.map((choice) => {
                        const active = opt.currentValue === choice.value;
                        return (
                          <button
                            key={choice.value}
                            type="button"
                            onClick={() =>
                              onChangeConfigOption(opt.id, choice.value)
                            }
                            className={cn(
                              "h-full px-1.5 rounded-sm text-[11px] truncate transition-colors",
                              active
                                ? "bg-accent text-foreground font-medium"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                            title={choice.name}
                          >
                            {choice.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div
          className={cn(
            "border-t border-border/70 bg-muted/20 px-3 md:px-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0",
            embedded
              ? "py-1.5"
              : "pt-2 pb-[calc(0.5rem+env(safe-area-inset-bottom))] md:py-1.5",
          )}
        >
          <span className="inline-flex min-w-0 items-center gap-1 text-muted-foreground">
            {activeAgent && (
              <AgentIcon
                agent={activeAgent}
                className="h-3 w-3 md:h-3.5 md:w-3.5"
              />
            )}
            <span className="truncate">
              {isRemoteWorkerMode
                ? `${activeAgent ? `${activeAgent.name} (${activeAgent.transport})` : emptyAgentFallbackLabel} · ${workerNodeName}`
                : activeAgent
                  ? `${activeAgent.name} (${activeAgent.transport})`
                  : emptyAgentFallbackLabel}
            </span>
          </span>
          {otherOpts.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 max-w-full">
              {otherOpts.map((opt) => {
                const useSearchableDropdown =
                  opt.options.length > 4 ||
                  opt.id === "org_id" ||
                  opt.id === "repos" ||
                  opt.id === "playbook_id" ||
                  opt.id === "snapshot_id" ||
                  opt.id === "max_acu_limit";
                return useSearchableDropdown ? (
                  <div
                    key={opt.id}
                    className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-background/70 px-1.5 py-0.5 text-[10px] text-muted-foreground max-w-[220px]"
                  >
                    <span className="shrink-0">{opt.name}:</span>
                    <SearchableConfigSelect
                      ariaLabel={opt.name}
                      optionName={opt.name}
                      optionId={opt.id}
                      optionCategory={opt.category}
                      choices={opt.options}
                      value={opt.currentValue}
                      emptyOptionLabel={
                        opt.options.some((c) => c.value === "")
                          ? undefined
                          : "Default"
                      }
                      placeholder="Default"
                      alwaysShowSearch={true}
                      stopPropagation={true}
                      variant="pill"
                      triggerClassName="text-[10px] max-w-[140px]"
                      onChange={(val) => onChangeConfigOption(opt.id, val)}
                    />
                  </div>
                ) : (
                  <div
                    key={opt.id}
                    className="inline-flex items-center rounded-md border border-border/70 bg-background/70 p-0.5"
                    role="group"
                    aria-label={opt.name}
                  >
                    {opt.options.map((choice) => {
                      const active = opt.currentValue === choice.value;
                      return (
                        <button
                          key={choice.value}
                          type="button"
                          onClick={() =>
                            onChangeConfigOption(opt.id, choice.value)
                          }
                          className={cn(
                            "px-2.5 py-1 md:px-1.5 md:py-0.5 rounded text-xs md:text-[10px] transition-colors",
                            active
                              ? "bg-accent text-foreground font-medium"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {choice.name}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );

  if (embedded) {
    return (
      <div
        data-testid="unified-model-picker-embedded"
        className="flex flex-col shrink-0"
      >
        {pickerBody}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={cn(
        "relative min-w-0 max-w-full",
        dimmed && "opacity-65 hover:opacity-100 transition-opacity",
      )}
    >
      <button
        type="button"
        aria-label={triggerAriaLabel}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
        className="inline-flex items-center gap-1.5 h-7 px-1.5 sm:px-2 rounded-lg hover:bg-accent/70 text-[11.5px] sm:text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50 max-w-full sm:max-w-[360px] min-w-0"
        data-testid="unified-model-picker-trigger"
        data-telemetry-tooltip={telemetryTooltip || undefined}
        title={(() => {
          const base = isRemoteWorkerMode
            ? activeAgent
              ? `${activeAgent.name} on ${workerNodeName} — ${modelLabel}${reasoningLabel ? ` (${reasoningLabel})` : ""}`
              : `${workerNodeName} — Worker default`
            : activeAgent
              ? `${activeAgent.name} — ${modelLabel}${reasoningLabel ? ` (${reasoningLabel})` : ""}`
              : (emptyModelLabel ?? "Local only");
          const withRole = roleBadge ? `${roleBadge}: ${base}` : base;
          const withWarning = activeCaptainWarning
            ? `${withRole}\n⚠ ${activeCaptainWarning.title}`
            : withRole;
          const withTelemetry = telemetryTooltip
            ? `${withWarning}\n${telemetryTooltip}`
            : withWarning;
          const hints = [
            shortcutHint ? `${shortcutHint}` : null,
            reasoningLabel && effortShortcutHint ? `${effortShortcutHint}` : null,
          ].filter(Boolean);
          return hints.length > 0
            ? `${withTelemetry} (${hints.join(" · ")})`
            : withTelemetry;
        })()}
      >
        {roleBadge && (
          <span
            data-testid="captain-brain-role-tag"
            className="hidden sm:inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide bg-primary/12 text-primary border border-primary/25 shrink-0 leading-none"
          >
            {roleBadge}
          </span>
        )}
        <span className="h-3.5 w-3.5 flex items-center justify-center shrink-0">
          {isBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
          ) : isRemoteWorkerMode && !activeAgent ? (
            <Server className="h-3.5 w-3.5 text-info" />
          ) : (
            <AgentIcon agent={activeAgent} className="h-3.5 w-3.5" />
          )}
        </span>
        <span className="font-medium text-foreground truncate min-w-0">
          {isBusy
            ? isLoadingRemoteAgents
              ? "Probing…"
              : "Connecting…"
            : modelLabel}
        </span>
        {!isBusy && activeCaptainWarning && (
          <AlertTriangle
            data-testid="captain-agent-warning-indicator"
            aria-label={activeCaptainWarning.title}
            className="h-3.5 w-3.5 text-warning shrink-0"
          />
        )}
        {!isBusy && reasoningLabel && (
          <span className="text-muted-foreground font-normal shrink-0">
            {reasoningLabel}
          </span>
        )}
      </button>

      {open && (
        <>
          {!portalPopover && (
            <div
              aria-hidden="true"
              data-testid="model-picker-backdrop"
              onClick={() => onOpenChange(false)}
              className="fixed inset-0 z-50 bg-black/50 md:hidden"
            />
          )}
          {portalPopover && (
            <>
              <div
                aria-hidden="true"
                data-testid="model-picker-backdrop"
                onClick={() => onOpenChange(false)}
                className="fixed inset-0 z-[69] bg-black/45"
              />
              {createPortal(
                <div
                  ref={popoverRef}
                  role="dialog"
                  aria-label="Agent and model selector"
                  style={
                    portalStyle
                      ? {
                          left: `${portalStyle.left}px`,
                          top: `${portalStyle.top}px`,
                          width: `${portalStyle.width}px`,
                        }
                      : {
                          left: "0px",
                          top: "0px",
                          width: "640px",
                          visibility: "hidden",
                        }
                  }
                  className="fixed z-[70] max-h-[min(560px,calc(100dvh-3rem))] rounded-xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden flex flex-col"
                >
                  <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/70 bg-muted/30 shrink-0">
                    <span className="text-xs font-semibold text-foreground">
                      Select Agent &amp; Model
                    </span>
                    <button
                      type="button"
                      aria-label="Close model selector"
                      onClick={() => onOpenChange(false)}
                      className="h-7 w-7 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  {pickerBody}
                </div>,
                document.body,
              )}
            </>
          )}
          {!portalPopover && (
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Agent and model selector"
            style={
              desktopShiftX !== 0
                ? { transform: `translateX(${desktopShiftX}px)` }
                : undefined
            }
            className={cn(
              "fixed inset-x-2 bottom-2 z-[51] max-h-[82dvh] rounded-2xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden flex flex-col",
              "md:absolute md:inset-x-auto md:bottom-full md:mb-2 md:z-50 md:rounded-xl md:w-[640px] md:max-w-[calc(100vw-24px)] md:max-h-[min(560px,calc(100dvh-6rem))]",
              align === "right" ? "md:right-0" : "md:left-0",
            )}
          >
            <div className="md:hidden flex items-center justify-between gap-2 px-3 py-2 border-b border-border/70 bg-muted/30 shrink-0">
              <span className="text-xs font-semibold text-foreground">
                Select Agent &amp; Model
              </span>
              <button
                type="button"
                aria-label="Close model selector"
                onClick={() => onOpenChange(false)}
                className="h-8 w-8 inline-flex items-center justify-center rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {pickerBody}
          </div>
          )}
        </>
      )}
    </div>
  );
}
