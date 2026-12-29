import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  Copy,
  Pencil,
  Plus,
  Settings2,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import type { TeamPreset, TeamRoleConfig } from "../../types";
import { cn } from "../../lib/utils";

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

interface TeamworkComposerControlProps {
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
}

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
        "inline-flex items-center h-6 rounded-lg border border-violet-500/40 bg-violet-500/12 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300 text-[11px] font-semibold max-w-full min-w-0 overflow-hidden transition-colors",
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
        className="inline-flex items-center gap-1.5 h-full pl-2 pr-1.5 min-w-0 max-w-full hover:bg-violet-500/15 dark:hover:bg-violet-500/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500/50"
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
        className="inline-flex items-center justify-center h-full w-[22px] border-l border-violet-500/25 text-current opacity-80 hover:opacity-100 hover:bg-violet-500/20 transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500/50"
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
}: TeamworkComposerControlProps) {
  const { t } = useTranslation("teamwork");
  const resolvedTooltipText = tooltipText ?? t("composer.defaultTooltip");
  const [showTooltip, setShowTooltip] = useState(false);
  const [internalMenuOpen, setInternalMenuOpen] = useState(false);

  const isMenuOpen = menuOpen !== undefined ? menuOpen : internalMenuOpen;
  const setMenuOpen = (next: boolean) => {
    if (onMenuOpenChange) {
      onMenuOpenChange(next);
    } else {
      setInternalMenuOpen(next);
    }
  };

  useEffect(() => {
    setShowTooltip(false);
    if (!enabled) {
      setMenuOpen(false);
    }
  }, [enabled, setupOpen]);

  const activePreset = presets.find((p) => p.id === config.presetId) ?? null;
  const isAutoRoles = Boolean(config.autoRoles) && !activePreset;

  return (
    <div
      className="relative inline-flex items-center shrink-0"
      onMouseEnter={() => setShowTooltip(true)}
      onMouseLeave={() => setShowTooltip(false)}
    >
      <button
        type="button"
        role="switch"
        data-testid="teamwork-composer-trigger"
        data-active={enabled ? "true" : "false"}
        aria-checked={enabled}
        aria-label={t("composer.enableAria")}
        aria-disabled={disabled}
        disabled={disabled}
        title={resolvedTooltipText}
        onFocus={() => setShowTooltip(true)}
        onBlur={() => setShowTooltip(false)}
        onClick={() => {
          if (disabled) return;
          setShowTooltip(false);
          if (enabled) {
            setMenuOpen(false);
            onToggleEnabled(false);
          } else {
            onToggleEnabled(true);
          }
        }}
        className={cn(
          "relative h-7 w-7 inline-flex items-center justify-center rounded-lg border transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50",
          enabled
            ? "border-violet-500/40 bg-violet-500/15 text-violet-600 dark:text-violet-300 hover:bg-violet-500/20"
            : "border-transparent text-muted-foreground hover:text-foreground hover:bg-accent",
          disabled &&
            "opacity-45 cursor-not-allowed hover:bg-transparent hover:text-muted-foreground",
        )}
      >
        <Users className="h-3.5 w-3.5 shrink-0" />
        {enabled && (
          <span
            data-testid="teamwork-active-dot"
            aria-hidden="true"
            className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-violet-500 dark:bg-violet-400 ring-[1.5px] ring-card pointer-events-none"
          />
        )}
      </button>

      {enabled && isMenuOpen && (
        <div
          role="menu"
          aria-label={t("composer.menuAria")}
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
                  <Sparkles className="h-3.5 w-3.5 text-violet-500 dark:text-violet-400 shrink-0" />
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
                      className="flex-1 min-w-0 flex items-center justify-between gap-2 px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-violet-500/50 rounded-md"
                    >
                      <span className="min-w-0 flex items-center gap-1.5">
                        <span className="truncate">{preset.name}</span>
                        {isBuiltIn && (
                          <span className="px-1 py-0.2 rounded bg-sky-500/15 text-sky-600 dark:text-sky-300 text-[9px] font-medium shrink-0">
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
                        className="shrink-0 mr-1 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50"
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
                          className="shrink-0 mr-1 p-1 rounded text-muted-foreground hover:text-foreground hover:bg-background/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/50"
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
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left hover:bg-accent transition-colors text-foreground"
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
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left hover:bg-accent transition-colors text-primary font-medium"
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
