import {
  type CSSProperties,
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ChevronRight,
  Info,
  Loader2,
  Pencil,
  SlidersHorizontal,
  Users,
  X,
  Zap,
} from "lucide-react";
import type {
  TeamPreset,
  WorkflowBindingPreview,
  WorkflowBindingReportEntry,
  WorkflowBindingWarning,
  WorkflowInputSpec,
  WorkflowSummary,
} from "../../types";
import {
  formatWorkflowInputLabel,
  getSecondaryWorkflowInputs,
  validateWorkflowInputs,
} from "../../utils/workflowComposer";
import { cn } from "../../lib/utils";
import { useHistoryOverlay } from "../../hooks/useBrowserNavigationHistory";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";

export interface WorkflowLaunchBarHandle {
  focusFirstMissing: () => boolean;
  openMobileSheet: () => void;
}

export interface WorkflowLaunchBarPreflight {
  preview: WorkflowBindingPreview;
  confirmedFallback: boolean;
  onConfirmedFallbackChange: (checked: boolean) => void;
  onConfirm: () => void;
  onCancel: () => void;
  isLaunching?: boolean;
  onOpenAgentSettings?: () => void;
  onEditWorkflow?: () => void;
}

export interface WorkflowPrimaryInputBinding {
  label: string;
  value: string;
  placeholder?: string;
  required?: boolean;
  missing?: boolean;
  testId?: string;
  onChange: (value: string) => void;
}

export interface WorkflowLaunchBarProps {
  workflow: WorkflowSummary;
  values: Record<string, unknown>;
  onChangeValue: (key: string, value: unknown) => void;
  missingKeys?: string[];
  showValidationErrors?: boolean;
  presets?: TeamPreset[];
  presetOverrideId?: string | null;
  onChangePresetOverride?: (presetId: string | null) => void;
  /** Binding preflight returned by `preview_workflow_run` for the pending launch. */
  preflight?: WorkflowLaunchBarPreflight | null;
  /** Binding for the main composer textarea so the mobile parameters sheet can edit it inline. */
  primaryInput?: WorkflowPrimaryInputBinding | null;
  /** Presets discovered as unavailable during a preview, keyed by preset id. */
  presetUnavailableReasons?: Readonly<Record<string, string>>;
  /** Inline validation alert mirrored into the mobile parameters sheet header. */
  validationMessage?: string | null;
  isMobile?: boolean;
  disabled?: boolean;
}

const ROLE_ACRONYMS: Record<string, string> = {
  ux: "UX",
  ui: "UI",
  api: "API",
  ci: "CI",
  qa: "QA",
  pr: "PR",
};

function formatHumanRole(raw: string): string {
  const formatted = formatWorkflowInputLabel(raw.replace(/_/g, " "));
  return formatted.replace(/\b[A-Za-z]{2,3}\b/g, (word) => {
    const acronym = ROLE_ACRONYMS[word.toLowerCase()];
    return acronym ?? word;
  });
}

function humanizeActorRole(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const roleInParens = /\(role:\s*([^)]+)\)/i.exec(trimmed);
  if (roleInParens?.[1]) {
    return formatHumanRole(roleInParens[1]);
  }
  if (/^stages?\[/i.test(trimmed)) return "";
  const rolePath = /^roles?\.([^.]+)/i.exec(trimmed);
  if (rolePath?.[1]) {
    return formatHumanRole(rolePath[1]);
  }
  if (/[:./\[\]]/.test(trimmed)) {
    const tail = trimmed.split(/[:./\[\]]/).filter(Boolean).pop() ?? trimmed;
    return formatHumanRole(tail);
  }
  return formatHumanRole(trimmed);
}

const AGENT_REF_WARNING_CODES: Record<string, true> = {
  UNKNOWN_AGENT_KIND: true,
  AGENT_NOT_FOUND: true,
  PINNED_AGENT_ID_NOT_FOUND: true,
  AGENT_KIND_NAME_MISMATCH: true,
  AGENT_AMBIGUOUS: true,
  AMBIGUOUS_AGENT_KIND: true,
};

const MODEL_FALLBACK_WARNING_CODES: Record<string, true> = {
  MODEL_FALLBACK: true,
  UNKNOWN_MODEL: true,
  AMBIGUOUS_MODEL: true,
  MODEL_OPTION_UNAVAILABLE: true,
};

const MODEL_UNVERIFIED_CODE = "MODEL_UNVERIFIED";

function requestedBindingRef(raw?: string | null): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "default") return null;
  return trimmed;
}

function agentBindingRefDiffers(entry: WorkflowBindingReportEntry): boolean {
  const ref = requestedBindingRef(entry.agent.ref);
  if (!ref || entry.agent.refKind === "default") return false;
  if (entry.agent.refKind === "id") {
    return Boolean(entry.agent.resolvedId) && ref !== entry.agent.resolvedId;
  }
  if (entry.agent.refKind === "name") {
    return (
      Boolean(entry.agent.resolvedName) &&
      ref.toLowerCase() !== (entry.agent.resolvedName ?? "").trim().toLowerCase()
    );
  }
  if (entry.agent.refKind === "kind") {
    return (
      Boolean(entry.agent.resolvedKind) &&
      ref.toLowerCase() !== (entry.agent.resolvedKind ?? "").trim().toLowerCase()
    );
  }
  const resolved = [
    entry.agent.resolvedName,
    entry.agent.resolvedKind,
    entry.agent.resolvedId,
  ].filter((value): value is string => Boolean(value));
  return resolved.length > 0 && !resolved.includes(ref);
}

function modelBindingRefDiffers(entry: WorkflowBindingReportEntry): boolean {
  const ref = requestedBindingRef(entry.model.ref);
  if (!ref) return false;
  const resolvedValue = entry.model.resolvedValue;
  const displayName = entry.model.displayName;
  if (!resolvedValue && !displayName) return false;
  return ref !== resolvedValue && ref !== displayName;
}

type PreflightSourceKey =
  | "launchBar.preflight.sourceWorkflowRole"
  | "launchBar.preflight.sourceTeamPreset"
  | "launchBar.preflight.sourceReviewLoop"
  | "launchBar.preflight.sourceStep"
  | "launchBar.preflight.sourceLaunchSelection"
  | "launchBar.preflight.sourceWorkflowDefault"
  | "launchBar.preflight.sourceSessionDefault"
  | "launchBar.preflight.sourceProjectDefault"
  | "launchBar.preflight.sourceAgentDefault"
  | "launchBar.preflight.sourceGlobalDefault"
  | "launchBar.preflight.sourceRemoteTask";

function bindingSourceKey(raw?: string | null): PreflightSourceKey | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("workflowRole:")) {
    return "launchBar.preflight.sourceWorkflowRole";
  }
  if (trimmed.startsWith("presetRole:")) {
    return "launchBar.preflight.sourceTeamPreset";
  }
  switch (trimmed) {
    case "loopSpec":
      return "launchBar.preflight.sourceReviewLoop";
    case "step":
      return "launchBar.preflight.sourceStep";
    case "runDefaults":
      return "launchBar.preflight.sourceLaunchSelection";
    case "teamDefaults":
      return "launchBar.preflight.sourceWorkflowDefault";
    case "runtimeDefaults":
      return "launchBar.preflight.sourceSessionDefault";
    case "projectDefaults":
    case "projectDefault":
      return "launchBar.preflight.sourceProjectDefault";
    case "agentDefaults":
      return "launchBar.preflight.sourceAgentDefault";
    case "globalDefault":
      return "launchBar.preflight.sourceGlobalDefault";
    case "remoteTaskSpec":
      return "launchBar.preflight.sourceRemoteTask";
    case "team.preset":
      return "launchBar.preflight.sourceTeamPreset";
    default:
      return null;
  }
}

function warningIdentity(warning: WorkflowBindingWarning): string {
  return [
    warning.code ?? "",
    warning.layer ?? "",
    warning.reference ?? "",
    warning.reason ?? "",
  ].join("\u001f");
}

function extractBlockedAgentRef(
  errors: NonNullable<WorkflowBindingPreview["errors"]>,
): string | null {
  for (const error of errors) {
    const message = error.message ?? "";
    const match =
      /kind\s+['"]([^'"]+)['"]/i.exec(message) ??
      /\b(?:agent|preset)\s+['"]([^'"]+)['"]/i.exec(message);
    if (match?.[1]) return match[1];
  }
  return null;
}

interface ActorSummaryItem {
  entry: WorkflowBindingReportEntry;
  entryIndex: number;
  roleLabel: string;
  text: string;
}

function ActorBindingInfoButton({
  entry,
  entryIndex,
  roleLabel,
}: {
  entry: WorkflowBindingReportEntry;
  entryIndex: number;
  roleLabel: string;
}) {
  const { t } = useTranslation("workflows");
  const tooltipId = useId();
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pointerInTooltip, setPointerInTooltip] = useState(false);
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    width: number;
  } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const open = pinned || hovered || focused || pointerInTooltip;

  const clearHideTimer = () => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };

  const scheduleHideAfterHover = () => {
    clearHideTimer();
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      setHovered(false);
      setPointerInTooltip(false);
    }, 120);
  };

  const close = () => {
    clearHideTimer();
    setPinned(false);
    setHovered(false);
    setFocused(false);
    setPointerInTooltip(false);
  };

  useEffect(
    () => () => {
      clearHideTimer();
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (buttonRef.current?.contains(target)) return;
      if (tooltipRef.current?.contains(target)) return;
      close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [pinned]);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    const updatePosition = () => {
      const button = buttonRef.current;
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const margin = 8;
      const viewportWidth =
        window.innerWidth || document.documentElement.clientWidth || 1024;
      const viewportHeight =
        window.innerHeight || document.documentElement.clientHeight || 768;
      const width = Math.min(340, Math.max(200, viewportWidth - margin * 2));
      let left = rect.left;
      if (left + width > viewportWidth - margin) {
        left = viewportWidth - margin - width;
      }
      if (left < margin) left = margin;
      const tooltipHeight = tooltipRef.current?.offsetHeight ?? 0;
      let top = rect.bottom + 6;
      if (tooltipHeight > 0 && top + tooltipHeight > viewportHeight - margin) {
        const above = rect.top - 6 - tooltipHeight;
        top =
          above >= margin
            ? above
            : Math.max(margin, viewportHeight - margin - tooltipHeight);
      }
      setPosition({ top, left, width });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, entryIndex]);

  const formatSource = (raw?: string | null): string => {
    const trimmed = (raw ?? "").trim();
    if (!trimmed) return t("launchBar.preflight.sourceFallback");
    const key = bindingSourceKey(trimmed);
    return key ? `${t(key)} (${trimmed})` : trimmed;
  };

  const entryWarnings = entry.warnings ?? [];
  const layers = Array.from(
    new Set(
      [
        ...entryWarnings.map((warning) => (warning.layer ?? "").trim()),
        ...(entry.agent.source?.includes(":")
          ? [entry.agent.source.trim()]
          : []),
        ...(entry.model.source?.includes(":")
          ? [entry.model.source.trim()]
          : []),
      ].filter(Boolean),
    ),
  );
  const requestedAgentRef = (entry.agent.ref ?? "").trim();
  const requestedAgentKind = (entry.agent.refKind ?? "").trim();
  const requestedAgentText = requestedAgentRef
    ? requestedAgentKind && requestedAgentKind !== "default"
      ? `${requestedAgentRef} (${requestedAgentKind})`
      : requestedAgentRef
    : t("launchBar.preflight.notSpecified");
  const requestedModelText =
    (entry.model.ref ?? "").trim() || t("launchBar.preflight.notSpecified");
  const resolvedAgentPrimary =
    entry.agent.resolvedName ||
    entry.agent.resolvedKind ||
    t("launchBar.preflight.agentUnresolved");
  const resolvedAgentText = [
    resolvedAgentPrimary,
    entry.agent.resolvedKind &&
    entry.agent.resolvedKind !== resolvedAgentPrimary
      ? entry.agent.resolvedKind
      : null,
    entry.agent.resolvedId &&
    entry.agent.resolvedId !== resolvedAgentPrimary
      ? entry.agent.resolvedId
      : null,
    entry.agent.pinned ? t("launchBar.preflight.pinnedLabel") : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const resolvedModelPrimary =
    entry.model.displayName ||
    entry.model.resolvedValue ||
    t("launchBar.preflight.modelDefault");
  const resolvedModelText = [
    resolvedModelPrimary,
    entry.model.resolvedValue &&
    entry.model.resolvedValue !== resolvedModelPrimary
      ? entry.model.resolvedValue
      : null,
    entry.model.status || null,
  ]
    .filter(Boolean)
    .join(" · ");
  const agentSourceRaw = (entry.agent.source ?? "").trim();
  const modelSourceRaw = (entry.model.source ?? "").trim();
  const sourceText = [
    `${t("launchBar.preflight.agentLabel")}: ${formatSource(agentSourceRaw)}`,
    modelSourceRaw && modelSourceRaw !== agentSourceRaw
      ? `${t("launchBar.preflight.modelLabel")}: ${formatSource(modelSourceRaw)}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <span className="inline-flex items-center shrink-0">
      <button
        ref={buttonRef}
        type="button"
        data-testid={`workflow-preflight-actor-${entryIndex}-info-btn`}
        aria-label={
          open
            ? t("launchBar.preflight.hideDetailsAria", { role: roleLabel })
            : t("launchBar.preflight.showDetailsAria", { role: roleLabel })
        }
        aria-expanded={open}
        aria-controls={tooltipId}
        aria-describedby={open ? tooltipId : undefined}
        onMouseEnter={() => {
          clearHideTimer();
          setHovered(true);
        }}
        onMouseLeave={scheduleHideAfterHover}
        onFocus={() => {
          clearHideTimer();
          setFocused(true);
        }}
        onBlur={() => setFocused(false)}
        onClick={() => {
          clearHideTimer();
          if (pinned) {
            close();
          } else {
            setPinned(true);
          }
        }}
        className="inline-flex items-center justify-center h-4 w-4 rounded text-muted-foreground hover:text-foreground hover:bg-accent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Info className="h-3 w-3" aria-hidden="true" />
      </button>
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            data-testid={`workflow-preflight-actor-${entryIndex}-tooltip`}
            onMouseEnter={() => {
              clearHideTimer();
              setPointerInTooltip(true);
            }}
            onMouseLeave={scheduleHideAfterHover}
            style={{
              position: "fixed",
              top: position?.top ?? 0,
              left: position?.left ?? 0,
              width: position?.width ?? 340,
              visibility: position ? "visible" : "hidden",
            }}
            className="z-[120] max-h-[min(60vh,360px)] overflow-y-auto rounded-lg border border-border bg-popover p-2.5 text-[10.5px] leading-snug text-popover-foreground shadow-lg break-words"
          >
            <div className="font-semibold text-foreground">{roleLabel}</div>
            <div className="mt-1 space-y-0.5 text-muted-foreground">
              <div data-testid={`workflow-preflight-actor-${entryIndex}-requested-agent`}>
                {t("launchBar.preflight.tooltipRequestedAgent")}:{" "}
                <span className="text-foreground">{requestedAgentText}</span>
              </div>
              <div data-testid={`workflow-preflight-actor-${entryIndex}-requested-model`}>
                {t("launchBar.preflight.tooltipRequestedModel")}:{" "}
                <span className="text-foreground">{requestedModelText}</span>
              </div>
              {layers.length > 0 && (
                <div data-testid={`workflow-preflight-actor-${entryIndex}-layers`}>
                  {t("launchBar.preflight.tooltipLayers")}:{" "}
                  <span className="text-foreground">{layers.join(", ")}</span>
                </div>
              )}
            </div>
            {entryWarnings.length > 0 && (
              <div className="mt-1.5 space-y-1">
                <div className="text-[10px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
                  {t("launchBar.preflight.tooltipWarnings")}
                </div>
                {entryWarnings.map((warning, warnIdx) => (
                  <div
                    key={`${warning.code}-${warning.layer}-${warnIdx}`}
                    data-testid={`workflow-preflight-actor-${entryIndex}-warning-${warnIdx}`}
                    className="rounded border border-warning/35 bg-warning/10 px-1.5 py-1 text-warning"
                  >
                    <div className="font-semibold">
                      {warning.code} · {warning.layer} · {warning.reference}
                    </div>
                    <div className="mt-0.5 text-foreground">
                      {warning.reason}
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="mt-1.5 space-y-0.5 text-muted-foreground">
              <div data-testid={`workflow-preflight-actor-${entryIndex}-resolved-agent`}>
                {t("launchBar.preflight.tooltipResolvedAgent")}:{" "}
                <span className="text-foreground">{resolvedAgentText}</span>
              </div>
              <div data-testid={`workflow-preflight-actor-${entryIndex}-resolved-model`}>
                {t("launchBar.preflight.tooltipResolvedModel")}:{" "}
                <span className="text-foreground">{resolvedModelText}</span>
              </div>
              <div data-testid={`workflow-preflight-actor-${entryIndex}-source`}>
                {t("launchBar.preflight.sourceLabel")}:{" "}
                <span className="text-foreground">{sourceText}</span>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </span>
  );
}

function formatPillDisplayValue(label: string, rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  if (
    label &&
    trimmed.toLowerCase().startsWith(`${label.toLowerCase()} `)
  ) {
    return trimmed.slice(label.length + 1);
  }
  return rawValue;
}

/** Renders the `preview_workflow_run` summary: a calm human overview with technical details behind disclosure. */
export function WorkflowLaunchPreflightPanel({
  preflight,
  disabled = false,
  isMobile = false,
}: {
  preflight: WorkflowLaunchBarPreflight;
  disabled?: boolean;
  isMobile?: boolean;
}) {
  const { t } = useTranslation("workflows");
  const [showTechnical, setShowTechnical] = useState(false);
  const preview = preflight.preview;
  const errors = preview.errors ?? [];
  const report = preview.bindingReport ?? [];
  const warnings = preview.bindingWarnings ?? [];
  const requiresConfirmation = Boolean(preview.requiresFallbackConfirmation);
  const hardBlocked = errors.length > 0 && !requiresConfirmation;
  const policy = preview.policy === "fallback" ? "fallback" : "strict";
  const launchDisabled =
    disabled ||
    Boolean(preflight.isLaunching) ||
    (requiresConfirmation && !preflight.confirmedFallback);

  const layerLabelFor = (raw?: string | null): string => {
    const trimmed = (raw ?? "").trim();
    const key = bindingSourceKey(trimmed);
    return key ? t(key) : trimmed;
  };

  const warningTitle = (warning: WorkflowBindingWarning): string | undefined => {
    const parts = [warning.layer?.trim(), warning.reason?.trim()].filter(Boolean);
    return parts.length > 0 ? parts.join(": ") : undefined;
  };

  const warningText = (
    warning: WorkflowBindingWarning,
    resolvedAgentLabel?: string,
  ): string => {
    const fallbackReference = t("launchBar.preflight.warningFallbackReference");
    const reference =
      (warning.reference ?? "").trim() || fallbackReference;
    const agent = resolvedAgentLabel || t("launchBar.preflight.thisAgent");
    const layer = layerLabelFor(warning.layer) || fallbackReference;
    switch (warning.code) {
      case "UNKNOWN_AGENT_KIND":
      case "AGENT_NOT_FOUND":
        return t("launchBar.preflight.warningAgentNotInstalled", {
          reference,
        });
      case "PINNED_AGENT_ID_NOT_FOUND":
        return t("launchBar.preflight.warningPinnedAgentNotFound", {
          reference,
        });
      case "AGENT_KIND_NAME_MISMATCH":
        return t("launchBar.preflight.warningAgentKindNameMismatch", {
          reference,
        });
      case "AGENT_AMBIGUOUS":
      case "AMBIGUOUS_AGENT_KIND":
        return t("launchBar.preflight.warningAgentAmbiguous", { reference });
      case "MODEL_FALLBACK":
      case "UNKNOWN_MODEL":
        return t("launchBar.preflight.warningModelUnavailable", {
          reference,
          agent,
        });
      case "AMBIGUOUS_MODEL":
        return t("launchBar.preflight.warningModelAmbiguous", {
          reference,
          agent,
        });
      case "MODEL_OPTION_UNAVAILABLE":
        return t("launchBar.preflight.warningModelOptionUnavailable", {
          reference,
          agent,
        });
      case "MODEL_UNVERIFIED":
        return t("launchBar.preflight.warningModelUnverified", {
          reference,
          agent,
        });
      case "MODEL_APPLY_FAILED":
        return t("launchBar.preflight.warningModelApplyFailed", {
          reference,
          agent,
        });
      case "AGENT_CATALOG_UNAVAILABLE":
        return t("launchBar.preflight.warningAgentCatalogUnavailable", {
          reference,
          agent,
        });
      case "UNRESOLVED_TEAM_PRESET":
        return t("launchBar.preflight.warningTeamPresetUnavailable", {
          reference,
        });
      case "TARGET_NODE_FALLBACK_LOCAL":
        return t("launchBar.preflight.warningTargetNodeFallbackLocal", {
          reference,
        });
      case "BINDING_WOULD_FALLBACK":
        return t("launchBar.preflight.warningBindingWouldFallback", {
          reference,
        });
      case "NO_LOCAL_AGENT":
        return t("launchBar.preflight.warningNoLocalAgent");
      case "UNRESOLVED_DEFAULT_AGENT":
        return t("launchBar.preflight.warningUnresolvedDefaultAgent", {
          reference,
        });
      case "NON_PORTABLE_AGENT_ID":
        return t("launchBar.preflight.warningNonPortableAgentId", {
          reference,
        });
      case "NON_PORTABLE_TARGET_NODE":
        return t("launchBar.preflight.warningNonPortableTargetNode", {
          reference,
        });
      case "NON_PORTABLE_TEAM_PRESET":
        return t("launchBar.preflight.warningNonPortableTeamPreset", {
          reference,
        });
      default:
        return t("launchBar.preflight.warningGeneric", { reference, layer });
    }
  };

  const buildActorSummary = (
    entry: WorkflowBindingReportEntry,
    entryIndex: number,
  ): ActorSummaryItem | null => {
    const entryWarnings = entry.warnings ?? [];
    const hasAgentWarning = entryWarnings.some((warning) =>
      Boolean(AGENT_REF_WARNING_CODES[warning.code]),
    );
    const hasModelFallbackWarning = entryWarnings.some((warning) =>
      Boolean(MODEL_FALLBACK_WARNING_CODES[warning.code]),
    );
    const hasModelUnverified = entryWarnings.some(
      (warning) => warning.code === MODEL_UNVERIFIED_CODE,
    );
    const hasModelWarning = hasModelFallbackWarning || hasModelUnverified;
    if (
      entryWarnings.length === 0 &&
      !agentBindingRefDiffers(entry) &&
      !modelBindingRefDiffers(entry)
    ) {
      return null;
    }

    const roleLabel =
      humanizeActorRole(entry.actor) ||
      (entry.role ? humanizeActorRole(entry.role) : "") ||
      t("launchBar.preflight.actorFallback");
    const agentLabel =
      entry.agent.resolvedName ||
      entry.agent.resolvedKind ||
      t("launchBar.preflight.agentUnresolved");
    const modelLabel =
      entry.model.displayName ||
      entry.model.resolvedValue ||
      t("launchBar.preflight.modelDefault");
    const agentRef =
      hasAgentWarning && entry.agent.refKind !== "default"
        ? requestedBindingRef(entry.agent.ref)
        : null;
    const modelRef = hasModelWarning
      ? requestedBindingRef(entry.model.ref)
      : null;
    const fallbackModelRef = hasModelFallbackWarning ? modelRef : null;
    const requestedParts = [agentRef, fallbackModelRef].filter(
      (part): part is string => Boolean(part),
    );
    const requested =
      requestedParts.length === 2
        ? t("launchBar.preflight.requestedBoth", {
            first: requestedParts[0],
            second: requestedParts[1],
          })
        : (requestedParts[0] ?? "");
    const unverifiedRequested =
      hasModelUnverified && !hasModelFallbackWarning
        ? requestedBindingRef(entry.model.ref) || modelLabel
        : "";
    const text = requested
      ? t("launchBar.preflight.summaryActorNotFound", {
          role: roleLabel,
          requested,
          agent: agentLabel,
          model: modelLabel,
        })
      : unverifiedRequested
        ? t("launchBar.preflight.summaryActorUnverified", {
            role: roleLabel,
            requested: unverifiedRequested,
            agent: agentLabel,
            model: modelLabel,
          })
        : t("launchBar.preflight.summaryActorFallback", {
            role: roleLabel,
            agent: agentLabel,
            model: modelLabel,
          });
    return { entry, entryIndex, roleLabel, text };
  };

  const actorSummaries = report
    .map((entry, entryIndex) => buildActorSummary(entry, entryIndex))
    .filter((item): item is ActorSummaryItem => Boolean(item));

  const roleLabels = useMemo(() => {
    const seen = new Set<string>();
    const labels: string[] = [];
    for (const error of errors) {
      const label =
        humanizeActorRole(error.actor) || humanizeActorRole(error.path);
      if (label && !seen.has(label)) {
        seen.add(label);
        labels.push(label);
      }
    }
    if (labels.length === 0) {
      for (const entry of report) {
        const label =
          humanizeActorRole(entry.actor) ||
          (entry.role ? humanizeActorRole(entry.role) : "");
        if (label && !seen.has(label)) {
          seen.add(label);
          labels.push(label);
        }
      }
    }
    return labels;
  }, [errors, report]);

  const rolesText = roleLabels.join(", ");
  const actorWarningsCount = report.reduce(
    (sum, entry) => sum + (entry.warnings?.length ?? 0),
    0,
  );
  const fallbackCount = report.length;
  const seenWarningKeys = new Set<string>();
  for (const entry of report) {
    for (const warning of entry.warnings ?? []) {
      seenWarningKeys.add(warningIdentity(warning));
    }
  }
  const visibleWarnings: WorkflowBindingWarning[] = [];
  for (const warning of warnings) {
    const key = warningIdentity(warning);
    if (seenWarningKeys.has(key)) continue;
    seenWarningKeys.add(key);
    visibleWarnings.push(warning);
  }
  const noticeCount = visibleWarnings.length + actorWarningsCount;
  const technicalCount = errors.length + visibleWarnings.length;
  const blockedAgentRef = extractBlockedAgentRef(errors);

  const headline = requiresConfirmation
    ? t("launchBar.preflight.localDefaultsHeadline")
    : hardBlocked
      ? t("launchBar.preflight.blockedHeadline")
      : t("launchBar.preflight.readyHeadline");

  const summaryLines: Array<string | ActorSummaryItem> = [];
  if (requiresConfirmation) {
    if (actorSummaries.length > 0) {
      summaryLines.push(...actorSummaries);
    } else {
      if (roleLabels.length > 0) {
        summaryLines.push(
          roleLabels.length === 1
            ? t("launchBar.preflight.roleNeedsAgent_one", { role: rolesText })
            : t("launchBar.preflight.roleNeedsAgent_other", {
                count: roleLabels.length,
                roles: rolesText,
              }),
        );
      }
      summaryLines.push(
        fallbackCount === 1
          ? t("launchBar.preflight.fallbackBindings_one", {
              count: fallbackCount,
            })
          : t("launchBar.preflight.fallbackBindings_other", {
              count: fallbackCount,
            }),
      );
    }
  } else if (hardBlocked) {
    const primaryRole = roleLabels[0] ?? blockedAgentRef ?? "";
    const displayRoles =
      roleLabels.length > 0 ? roleLabels.slice(0, 2).join(", ") : primaryRole;
    summaryLines.push(
      blockedAgentRef
        ? t("launchBar.preflight.blockedWithAgent", {
            role: displayRoles,
            agent: blockedAgentRef,
          })
        : t("launchBar.preflight.blockedRole", { role: displayRoles }),
    );
    if (errors.length > 1) {
      summaryLines.push(
        errors.length - 1 === 1
          ? t("launchBar.preflight.blockedMore_one", {
              count: errors.length - 1,
            })
          : t("launchBar.preflight.blockedMore_other", {
              count: errors.length - 1,
            }),
      );
    }
    if (actorSummaries.length > 0) {
      summaryLines.push(...actorSummaries);
    }
  } else if (actorSummaries.length > 0) {
    summaryLines.push(...actorSummaries);
  } else if (noticeCount === 0) {
    summaryLines.push(t("launchBar.preflight.fallbackPolicyResolved"));
  } else {
    summaryLines.push(
      noticeCount === 1
        ? t("launchBar.preflight.fallbackPolicyWithNotices_one", {
            count: noticeCount,
          })
        : t("launchBar.preflight.fallbackPolicyWithNotices_other", {
            count: noticeCount,
          }),
    );
  }

  useEffect(() => {
    if (!isMobile) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || preflight.isLaunching) return;
      if (document.querySelector('[data-searchable-select-popover="true"]')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      preflight.onCancel();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isMobile, preflight]);

  const detailsContent = (
    <>
      {errors.length > 0 && (
        <div data-testid="workflow-preflight-errors" className="space-y-1">
          <div className="text-[10px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {requiresConfirmation
              ? t("launchBar.preflight.errorsFallbackTitle")
              : t("launchBar.preflight.errorsBlockingTitle")}
          </div>
          {errors.map((error, idx) => (
            <div
              key={`${error.code}-${error.actor ?? ""}-${error.path ?? ""}-${idx}`}
              data-testid={`workflow-preflight-error-${idx}`}
              role="alert"
              className="rounded border border-danger/35 bg-danger/10 px-2 py-1 text-[10.5px] text-danger break-words"
            >
              <div className="font-semibold">
                {[error.code, error.actor, error.path]
                  .filter((part) => Boolean(part && part.trim()))
                  .join(" · ")}
              </div>
              <div className="mt-0.5">{error.message}</div>
            </div>
          ))}
        </div>
      )}

      {visibleWarnings.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {requiresConfirmation
              ? t("launchBar.preflight.fallbackSummaryTitle")
              : t("launchBar.preflight.resolvedTitle")}
          </div>
          {visibleWarnings.map((warning, idx) => {
            const shortText = warningText(warning);
            const reference = (warning.reference ?? "").trim();
            const showReference = Boolean(reference) && !shortText.includes(reference);
            return (
              <div
                key={`${warning.code}-${warning.layer}-${idx}`}
                data-testid={`workflow-preflight-warning-${idx}`}
                title={warningTitle(warning)}
                className="rounded border border-warning/35 bg-warning/10 px-2 py-1 text-[10.5px] text-warning break-words"
              >
                <span>{shortText}</span>
                <span className="ml-1.5 text-muted-foreground">
                  · {warning.code}
                  {showReference ? ` · ${reference}` : ""}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </>
  );

  const panelContent = (
    <div
      data-testid="workflow-launch-preflight"
      data-policy={policy}
      data-requires-confirmation={requiresConfirmation ? "true" : "false"}
      data-blocked={hardBlocked ? "true" : "false"}
      role={isMobile ? "dialog" : "region"}
      aria-modal={isMobile ? "true" : undefined}
      aria-label={t("launchBar.preflight.title")}
      className={cn(
        "text-[11px] min-w-0 flex flex-col overflow-hidden",
        isMobile
          ? "flex-1 min-h-0 bg-card"
          : cn(
              "mx-2.5 sm:mx-3 mt-1.5 mb-1 rounded-xl border max-h-[min(30vh,230px)]",
              hardBlocked
                ? "border-danger/45 bg-danger/[0.06]"
                : requiresConfirmation
                  ? "border-warning/45 bg-warning/[0.06]"
                  : "border-border/70 bg-muted/25",
            ),
      )}
    >
      <div className="flex items-center justify-between gap-2 min-w-0 shrink-0 px-2.5 py-2 border-b border-border/60 bg-muted/20">
        <div className="inline-flex items-center gap-1.5 min-w-0 font-semibold text-foreground">
          {hardBlocked || requiresConfirmation ? (
            <AlertTriangle
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                hardBlocked ? "text-danger" : "text-warning",
              )}
              aria-hidden="true"
            />
          ) : (
            <Check
              className="h-3.5 w-3.5 shrink-0 text-success"
              aria-hidden="true"
            />
          )}
          <span className="truncate">{t("launchBar.preflight.title")}</span>
          <span
            data-testid="workflow-preflight-policy"
            className={cn(
              "inline-flex items-center rounded-full border px-1.5 py-0.5 text-[9.5px] font-semibold shrink-0",
              policy === "fallback"
                ? "border-info/40 bg-info/10 text-info"
                : "border-border/70 bg-background/70 text-muted-foreground",
            )}
          >
            {policy === "fallback"
              ? t("launchBar.preflight.policyFallback")
              : t("launchBar.preflight.policyStrict")}
          </span>
        </div>
        <button
          type="button"
          data-testid="workflow-preflight-close-btn"
          aria-label={t("launchBar.preflight.closeAria")}
          onClick={preflight.onCancel}
          className="inline-flex items-center justify-center h-5 w-5 rounded text-muted-foreground hover:text-foreground hover:bg-accent shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      </div>

      <div
        className={cn(
          "flex-1 min-h-0 overflow-y-auto overscroll-contain space-y-2",
          isMobile ? "px-4 py-3" : "px-2.5 py-2",
        )}
      >
        <div className="rounded-lg border border-border/70 bg-background/80 px-2.5 py-2 min-w-0">
          <div className="flex items-start gap-1.5 min-w-0">
            {hardBlocked ? (
              <AlertTriangle
                className="h-3.5 w-3.5 shrink-0 text-danger mt-0.5"
                aria-hidden="true"
              />
            ) : requiresConfirmation ? (
              <AlertTriangle
                className="h-3.5 w-3.5 shrink-0 text-warning mt-0.5"
                aria-hidden="true"
              />
            ) : (
              <Check
                className="h-3.5 w-3.5 shrink-0 text-success mt-0.5"
                aria-hidden="true"
              />
            )}
            <div className="min-w-0">
              <div
                data-testid="workflow-preflight-summary-headline"
                className="text-[11.5px] font-semibold text-foreground break-words"
              >
                {headline}
              </div>
              {summaryLines.map((line, idx) =>
                typeof line === "string" ? (
                  <p
                    key={`${idx}-${line}`}
                    data-testid={`workflow-preflight-summary-line-${idx}`}
                    className="text-[10.5px] leading-snug text-muted-foreground mt-0.5 break-words"
                  >
                    {line}
                  </p>
                ) : (
                  <div
                    key={`${idx}-${line.entryIndex}-${line.text}`}
                    data-testid={`workflow-preflight-summary-line-${idx}`}
                    className="flex items-start gap-1 text-[10.5px] leading-snug text-muted-foreground mt-0.5 min-w-0"
                  >
                    <span className="min-w-0 break-words">{line.text}</span>
                    <ActorBindingInfoButton
                      entry={line.entry}
                      entryIndex={line.entryIndex}
                      roleLabel={line.roleLabel}
                    />
                  </div>
                ),
              )}
            </div>
          </div>
        </div>

        {requiresConfirmation && (
          <label className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2 cursor-pointer select-none">
            <input
              type="checkbox"
              data-testid="workflow-preflight-fallback-confirm"
              checked={preflight.confirmedFallback}
              disabled={disabled || Boolean(preflight.isLaunching)}
              onChange={(e) =>
                preflight.onConfirmedFallbackChange(e.target.checked)
              }
              className="mt-0.5 rounded border-input accent-primary"
            />
            <span className="min-w-0 text-[11px] font-semibold text-foreground leading-snug">
              {t("launchBar.preflight.fallbackConfirmLabel")}
            </span>
          </label>
        )}

        {technicalCount > 0 && (
          <div>
            <button
              type="button"
              data-testid="workflow-preflight-technical-toggle"
              aria-expanded={showTechnical}
              onClick={() => setShowTechnical((prev) => !prev)}
              className="inline-flex items-center gap-1 rounded text-[10.5px] font-semibold text-muted-foreground hover:text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ChevronRight
                className={cn(
                  "h-3 w-3 shrink-0 transition-transform",
                  showTechnical && "rotate-90",
                )}
                aria-hidden="true"
              />
              <span>
                {t("launchBar.preflight.technicalDetails", {
                  count: technicalCount,
                })}
              </span>
            </button>
            {showTechnical && (
              <div
                data-testid="workflow-preflight-technical-details"
                className="mt-1.5 space-y-1.5"
              >
                {detailsContent}
              </div>
            )}
          </div>
        )}
      </div>

      <div
        className={cn(
          "flex items-center justify-end gap-1.5 shrink-0 border-t border-border/70 bg-muted/15",
          isMobile
            ? "px-4 py-3 pb-[calc(env(safe-area-inset-bottom)+0.75rem)]"
            : "px-2.5 py-2",
        )}
      >
        <button
          type="button"
          data-testid="workflow-preflight-cancel-btn"
          disabled={Boolean(preflight.isLaunching)}
          onClick={preflight.onCancel}
          className="inline-flex items-center h-7 px-2.5 rounded-md border border-border bg-background hover:bg-accent text-[10.5px] font-semibold text-foreground disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t("launchBar.preflight.cancelButton")}
        </button>
        {hardBlocked ? (
          <>
            {preflight.onEditWorkflow && (
              <button
                type="button"
                data-testid="workflow-preflight-edit-workflow-btn"
                onClick={preflight.onEditWorkflow}
                className="inline-flex items-center h-7 px-2.5 rounded-md border border-border bg-background hover:bg-accent text-[10.5px] font-semibold text-foreground cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t("launchBar.preflight.editWorkflow")}
              </button>
            )}
            {preflight.onOpenAgentSettings && (
              <button
                type="button"
                data-testid="workflow-preflight-open-agent-settings-btn"
                onClick={preflight.onOpenAgentSettings}
                className="inline-flex items-center h-7 px-2.5 rounded-md bg-primary text-primary-foreground hover:opacity-90 text-[10.5px] font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {t("launchBar.preflight.openAgentSettings")}
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            data-testid="workflow-preflight-confirm-btn"
            disabled={launchDisabled}
            onClick={preflight.onConfirm}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-primary text-primary-foreground hover:opacity-90 text-[10.5px] font-semibold disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {preflight.isLaunching && (
              <Loader2 className="h-3 w-3 animate-spin shrink-0" aria-hidden="true" />
            )}
            {requiresConfirmation
              ? t("launchBar.preflight.confirmFallbackButton")
              : t("launchBar.preflight.confirmButton")}
          </button>
        )}
      </div>
    </div>
  );

  if (isMobile && typeof document !== "undefined") {
    return createPortal(
      <div
        data-testid="workflow-preflight-mobile-backdrop"
        className="fixed inset-0 z-[60] flex items-end justify-center bg-black/55 backdrop-blur-[1px]"
        onClick={(e) => {
          if (e.target === e.currentTarget && !preflight.isLaunching) {
            preflight.onCancel();
          }
        }}
      >
        <div
          data-testid="workflow-preflight-mobile-sheet"
          className="w-full max-w-lg rounded-t-2xl border-t border-x border-border bg-card text-card-foreground shadow-2xl max-h-[80dvh] min-h-0 flex flex-col overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          <div
            className="w-9 h-1 rounded-full bg-muted-foreground/30 mx-auto mt-2.5 mb-1 shrink-0"
            aria-hidden="true"
          />
          {panelContent}
        </div>
      </div>,
      document.body,
    );
  }

  return panelContent;
}

const MOBILE_BREAKPOINT_QUERY = "(max-width: 639px)";

function readIsMobileViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(window.matchMedia(MOBILE_BREAKPOINT_QUERY)?.matches);
}

function getInputLabel(key: string, spec: WorkflowInputSpec): string {
  const trimmed = spec.label?.trim();
  const fallback = key.replace(/_/g, " ");
  return (
    formatWorkflowInputLabel(trimmed && trimmed.length > 0 ? trimmed : fallback) ||
    fallback
  );
}

function isGateEnumHighlight(
  key: string,
  spec: WorkflowInputSpec,
  value: string,
): boolean {
  if (spec.type !== "enum" || !value.trim()) return false;
  const normalizedValue = value.trim().toLowerCase();
  if (
    normalizedValue === "none" ||
    normalizedValue === "off" ||
    normalizedValue === "disabled"
  ) {
    return false;
  }
  const haystack = `${key} ${spec.label ?? ""}`.toLowerCase();
  return /\b(gate|approval|approve|review_gate)\b/.test(haystack);
}

function toDisplayString(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  return String(raw);
}

function toBooleanValue(raw: unknown, spec: WorkflowInputSpec): boolean {
  if (typeof raw === "boolean") return raw;
  if (spec.default !== undefined && spec.default !== null) {
    return Boolean(spec.default);
  }
  return false;
}

const WorkflowLaunchBar = forwardRef<
  WorkflowLaunchBarHandle,
  WorkflowLaunchBarProps
>(function WorkflowLaunchBar(
  {
    workflow,
    values,
    onChangeValue,
    missingKeys,
    showValidationErrors,
    presets,
    presetOverrideId = null,
    onChangePresetOverride,
    preflight = null,
    primaryInput = null,
    presetUnavailableReasons,
    validationMessage,
    isMobile,
    disabled = false,
  },
  ref,
) {
  const { t } = useTranslation("workflows");
  const instanceId = useId();
  const [viewportIsMobile, setViewportIsMobile] = useState<boolean>(
    readIsMobileViewport,
  );
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [morePopoverStyle, setMorePopoverStyle] = useState<
    CSSProperties | undefined
  >(undefined);

  const fieldInputRefs = useRef<Record<string, HTMLElement | null>>({});
  const fieldContainerRefs = useRef<Record<string, HTMLElement | null>>({});
  const primaryInputRef = useRef<HTMLTextAreaElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const morePopoverRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (isMobile !== undefined) return;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia(MOBILE_BREAKPOINT_QUERY);
    if (!mq) return;
    setViewportIsMobile(Boolean(mq.matches));
    const handleChange = (event: MediaQueryListEvent) => {
      setViewportIsMobile(Boolean(event.matches));
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handleChange);
      return () => mq.removeEventListener("change", handleChange);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(handleChange);
      return () => mq.removeListener(handleChange);
    }
    return undefined;
  }, [isMobile]);

  const resolvedIsMobile = isMobile !== undefined ? isMobile : viewportIsMobile;

  useHistoryOverlay(
    `workflow-launch-params:${instanceId}`,
    resolvedIsMobile && mobileSheetOpen,
    () => setMobileSheetOpen(false),
  );

  useHistoryOverlay(
    `workflow-launch-preflight:${instanceId}`,
    resolvedIsMobile && Boolean(preflight),
    () => preflight?.onCancel(),
  );

  // Close mobile sheet / overflow popover if workflow changes or viewport switches back to desktop
  useEffect(() => {
    setMobileSheetOpen(false);
    setMoreOpen(false);
    pendingFocusKeyRef.current = null;
  }, [workflow.workflowId, resolvedIsMobile]);

  useLayoutEffect(() => {
    if (!moreOpen || resolvedIsMobile) {
      setMorePopoverStyle(undefined);
      return;
    }
    const updatePosition = () => {
      const button = moreButtonRef.current;
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const viewportWidth = window.innerWidth || 1280;
      const viewportHeight = window.innerHeight || 800;
      const width = Math.min(320, Math.max(220, viewportWidth - 16));
      const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8));
      const bottom = Math.max(8, viewportHeight - rect.top + 8);
      const maxHeight = Math.max(160, Math.min(300, viewportHeight - bottom - 8));
      setMorePopoverStyle({
        left: `${left}px`,
        bottom: `${bottom}px`,
        width: `${width}px`,
        maxHeight: `${maxHeight}px`,
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [moreOpen, resolvedIsMobile]);

  useEffect(() => {
    if (!moreOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        (target instanceof Element &&
          (target.closest('[data-workflow-more-popover="true"]') ||
            target.closest('[data-searchable-select-popover="true"]'))) ||
        moreButtonRef.current?.contains(target) ||
        morePopoverRef.current?.contains(target)
      ) {
        return;
      }
      setMoreOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector('[data-searchable-select-popover="true"]')) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      setMoreOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  const secondaryInputs = useMemo(
    () => getSecondaryWorkflowInputs(workflow),
    [workflow],
  );

  const showPresetOverride = Boolean(
    presets && presets.length > 0 && onChangePresetOverride,
  );
  const primaryRequired = Boolean(primaryInput?.required);
  const primaryMissingValue = Boolean(
    primaryRequired && !(primaryInput?.value ?? "").trim(),
  );
  const primaryInputId = `${instanceId}-primary`;

  const computedMissingKeys = useMemo(() => {
    if (missingKeys !== undefined) {
      return missingKeys;
    }
    return validateWorkflowInputs(workflow, values, "").missingKeys;
  }, [missingKeys, workflow, values]);

  const missingKeySet = useMemo(
    () => new Set(computedMissingKeys),
    [computedMissingKeys],
  );

  // Highlight missing required fields with a visible amber ring when missingKeys
  // is provided (unless showValidationErrors is explicitly false) or when
  // showValidationErrors is explicitly true.
  const shouldShowErrorRing =
    showValidationErrors === true ||
    (missingKeys !== undefined && showValidationErrors !== false);

  const firstMissingSecondaryKey = useMemo(() => {
    for (const [key] of secondaryInputs) {
      if (missingKeySet.has(key)) {
        return key;
      }
    }
    return null;
  }, [secondaryInputs, missingKeySet]);

  const presetChoices = useMemo<SelectChoice[]>(() => {
    if (!presets || presets.length === 0) return [];
    return presets.map((preset) => {
      const unavailableReason = presetUnavailableReasons?.[preset.id];
      return {
        value: preset.id,
        name: preset.name,
        description: unavailableReason
          ? `${t("launchBar.presetUnavailable")} — ${unavailableReason}`
          : preset.description || undefined,
        disabled: Boolean(unavailableReason),
        badge: unavailableReason ? t("launchBar.presetUnavailable") : undefined,
      };
    });
  }, [presets, presetUnavailableReasons, t]);

  const activePresetOverride = useMemo(() => {
    if (!presetOverrideId || !presets) return null;
    return presets.find((p) => p.id === presetOverrideId) ?? null;
  }, [presetOverrideId, presets]);

  const activePresetUnavailableReason = activePresetOverride
    ? presetUnavailableReasons?.[activePresetOverride.id]
    : undefined;

  const focusFieldByKey = useCallback((key: string): boolean => {
    if (key === "__primary__") {
      const primaryEl = primaryInputRef.current;
      if (primaryEl && typeof primaryEl.focus === "function") {
        primaryEl.focus();
        return true;
      }
      return false;
    }
    const directEl = fieldInputRefs.current[key];
    if (directEl && typeof directEl.focus === "function") {
      directEl.focus();
      return true;
    }
    const containerEl = fieldContainerRefs.current[key];
    if (containerEl) {
      const focusable = containerEl.querySelector<HTMLElement>(
        "input:not([disabled]), textarea:not([disabled]), button:not([disabled])",
      );
      if (focusable && typeof focusable.focus === "function") {
        focusable.focus();
        return true;
      }
    }
    return false;
  }, []);

  useEffect(() => {
    if (!mobileSheetOpen || !pendingFocusKeyRef.current) return;
    const keyToFocus = pendingFocusKeyRef.current;
    pendingFocusKeyRef.current = null;
    focusFieldByKey(keyToFocus);
  }, [mobileSheetOpen, focusFieldByKey]);

  // Close mobile sheet on Escape unless a SearchableConfigSelect popover is open above it
  useEffect(() => {
    if (!mobileSheetOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector('[data-searchable-select-popover="true"]')) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      setMobileSheetOpen(false);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [mobileSheetOpen]);

  useImperativeHandle(
    ref,
    () => ({
      focusFirstMissing: () => {
        const missingSecondaryKey =
          firstMissingSecondaryKey ??
          validateWorkflowInputs(workflow, values, "").missingKeys[0] ??
          null;
        const targetKey =
          missingSecondaryKey ?? (primaryMissingValue ? "__primary__" : null);
        if (!targetKey) return false;
        if (resolvedIsMobile && !mobileSheetOpen) {
          pendingFocusKeyRef.current = targetKey;
          setMobileSheetOpen(true);
          return true;
        }
        if (targetKey === "__primary__" && !resolvedIsMobile) {
          return false;
        }
        return focusFieldByKey(targetKey);
      },
      openMobileSheet: () => {
        setMobileSheetOpen(true);
      },
    }),
    [
      firstMissingSecondaryKey,
      workflow,
      values,
      resolvedIsMobile,
      mobileSheetOpen,
      focusFieldByKey,
      primaryMissingValue,
    ],
  );

  const handleNumberInputChange = useCallback(
    (key: string, rawValue: string) => {
      if (rawValue.trim() === "") {
        onChangeValue(key, "");
        return;
      }
      const parsed = Number(rawValue);
      if (Number.isFinite(parsed)) {
        onChangeValue(key, parsed);
      } else {
        onChangeValue(key, rawValue);
      }
    },
    [onChangeValue],
  );

  const mobileSummaryEntries = useMemo(() => {
    const entries: Array<{
      key: string;
      label: string;
      value: string;
      gateHighlight: boolean;
    }> = [];
    for (const [key, spec] of secondaryInputs) {
      const label = getInputLabel(key, spec);
      if (spec.type === "boolean") {
        const boolVal = toBooleanValue(values[key], spec);
        entries.push({
          key,
          label,
          value: boolVal
            ? t("launchBar.booleanOn")
            : t("launchBar.booleanOff"),
          gateHighlight: false,
        });
        continue;
      }
      const rawValue = toDisplayString(values[key]);
      entries.push({
        key,
        label,
        value: formatPillDisplayValue(label, rawValue) || "—",
        gateHighlight: isGateEnumHighlight(key, spec, rawValue),
      });
    }
    if (showPresetOverride) {
      entries.push({
        key: "__team",
        label: t("launchBar.teamOverrideLabel"),
        value:
          activePresetOverride?.name ?? t("launchBar.teamOverrideDefault"),
        gateHighlight: false,
      });
    }
    return entries;
  }, [
    secondaryInputs,
    values,
    showPresetOverride,
    activePresetOverride,
    t,
  ]);

  const showStrip = secondaryInputs.length > 0 || showPresetOverride;
  if (!showStrip && !preflight) {
    return null;
  }
  if (!showStrip) {
    return preflight ? (
      <WorkflowLaunchPreflightPanel
        preflight={preflight}
        disabled={disabled}
        isMobile={resolvedIsMobile}
      />
    ) : null;
  }

  const missingCount = secondaryInputs.reduce(
    (count, [key]) => (missingKeySet.has(key) ? count + 1 : count),
    0,
  );
  const primaryHighlightedMissing = Boolean(
    shouldShowErrorRing &&
      (primaryInput?.missing || primaryMissingValue),
  );
  const hasHighlightedMissing =
    shouldShowErrorRing && (missingCount > 0 || primaryMissingValue);
  const totalMobileMissing =
    missingCount + (primaryMissingValue ? 1 : 0);
  const mobileFirstMissingLabel = primaryMissingValue
    ? primaryInput?.label ?? ""
    : (() => {
        for (const [key, spec] of secondaryInputs) {
          if (missingKeySet.has(key)) return getInputLabel(key, spec);
        }
        return "";
      })();
  if (resolvedIsMobile) {
    const previewEntries = mobileSummaryEntries.slice(0, 2);
    const extraEntry = mobileSummaryEntries[2] ?? null;
    const extraRemaining = Math.max(0, mobileSummaryEntries.length - 3);
    const mobileMissingFooter =
      totalMobileMissing === 0
        ? t("launchBar.allFieldsReady")
        : totalMobileMissing === 1
          ? t("launchBar.missingFieldFooter", {
              field: mobileFirstMissingLabel,
            })
          : t("launchBar.missingFields", { count: totalMobileMissing });

    return (
      <>
        <div
          data-testid="workflow-launch-bar"
          data-mobile="true"
          role="region"
          aria-label={t("launchBar.ariaLabel")}
          className={cn(
            "border-b px-2.5 py-1.5 min-w-0 max-w-full",
            hasHighlightedMissing
              ? "border-warning/45 bg-warning/[0.08]"
              : "border-border/60 bg-muted/25",
          )}
        >
          <button
            type="button"
            data-testid="workflow-launch-bar-mobile-trigger"
            aria-label={t("launchBar.mobileSummaryAria", {
              name: workflow.name,
            })}
            aria-expanded={mobileSheetOpen}
            disabled={disabled}
            onClick={(e) => {
              e.stopPropagation();
              setMobileSheetOpen(true);
            }}
            className={cn(
              "w-full min-w-0 max-w-full flex items-center justify-between gap-2 text-left rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer",
            )}
          >
            <div className="flex flex-wrap items-center gap-1 min-w-0 flex-1">
              {totalMobileMissing > 0 ? (
                <span
                  data-testid="workflow-launch-bar-mobile-missing"
                  className={cn(
                    "inline-flex items-center gap-1 h-[22px] px-1.5 rounded-md border text-[10.5px] font-semibold shrink-0 whitespace-nowrap",
                    hasHighlightedMissing
                      ? "border-warning/60 ring-1 ring-warning/70 bg-warning/15 text-warning"
                      : "border-warning/45 bg-warning/10 text-warning",
                  )}
                >
                  <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>
                    {t("launchBar.missingFieldCue", {
                      field: mobileFirstMissingLabel,
                    })}
                  </span>
                  {totalMobileMissing > 1 && (
                    <span className="font-mono">+{totalMobileMissing - 1}</span>
                  )}
                </span>
              ) : (
                <>
                  {previewEntries.map((entry) => (
                    <span
                      key={entry.key}
                      className={cn(
                        "inline-flex items-center gap-1 h-[22px] px-1.5 rounded-md border text-[10.5px] min-w-0 max-w-[130px] overflow-hidden",
                        entry.gateHighlight
                          ? "border-warning/35 bg-warning/[0.08] text-warning"
                          : "border-border/80 bg-background text-foreground",
                      )}
                    >
                      <span className="text-muted-foreground font-medium shrink-0">
                        {entry.label}:
                      </span>
                      <span
                        className={cn(
                          "truncate font-semibold",
                          !entry.gateHighlight && "font-mono text-[10px]",
                        )}
                      >
                        {entry.value}
                      </span>
                    </span>
                  ))}
                  {extraEntry && (
                    <span
                      data-testid="workflow-launch-bar-mobile-more"
                      title={mobileSummaryEntries
                        .slice(2)
                        .map((entry) => `${entry.label}: ${entry.value}`)
                        .join(" · ")}
                      className={cn(
                        "inline-flex items-center gap-1 h-[22px] px-1.5 rounded-md border text-[10.5px] min-w-0 max-w-[160px] overflow-hidden",
                        extraEntry.gateHighlight
                          ? "border-warning/35 bg-warning/[0.08] text-warning"
                          : "border-border/80 bg-background text-foreground",
                      )}
                    >
                      <span className="text-muted-foreground font-medium shrink-0">
                        {extraEntry.label}:
                      </span>
                      <span className="truncate font-semibold">
                        {extraEntry.value}
                        {extraRemaining > 0 ? ` · +${extraRemaining}` : ""}
                      </span>
                    </span>
                  )}
                </>
              )}
            </div>

            <span className="inline-flex items-center gap-1 shrink-0 text-[10.5px] font-semibold text-primary whitespace-nowrap">
              <SlidersHorizontal className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>{t("launchBar.tapToEdit")}</span>
            </span>
          </button>
        </div>

        {mobileSheetOpen &&
          typeof document !== "undefined" &&
          createPortal(
            <div
              data-testid="workflow-launch-bar-mobile-sheet-backdrop"
              onClick={(e) => {
                if (e.target === e.currentTarget) {
                  setMobileSheetOpen(false);
                }
              }}
              className="fixed inset-0 z-[60] flex items-end justify-center bg-black/55 backdrop-blur-[1px]"
            >
              <div
                role="dialog"
                aria-modal="true"
                aria-label={t("launchBar.sheet.title")}
                data-testid="workflow-launch-bar-mobile-sheet"
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-lg rounded-t-2xl border-t border-x border-border bg-card text-card-foreground shadow-2xl max-h-[80dvh] flex flex-col overflow-hidden"
              >
                <div
                  className="w-9 h-1 rounded-full bg-muted-foreground/30 mx-auto mt-2.5 mb-1 shrink-0"
                  aria-hidden="true"
                />

                <div className="px-4 pt-1 pb-3 border-b border-border/75 shrink-0 space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                        <Zap
                          className="h-3.5 w-3.5 text-success shrink-0"
                          aria-hidden="true"
                        />
                        <span className="truncate">
                          {t("launchBar.sheet.title")}
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5 truncate">
                        {t("launchBar.sheet.subtitle", { name: workflow.name })}
                      </p>
                    </div>
                    <button
                      type="button"
                      data-testid="workflow-launch-bar-sheet-close"
                      aria-label={t("launchBar.sheet.closeAria")}
                      onClick={() => setMobileSheetOpen(false)}
                      className="h-7 w-7 inline-flex items-center justify-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-accent transition-colors shrink-0 cursor-pointer"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  {validationMessage && (
                    <div
                      role="alert"
                      data-testid="workflow-launch-bar-sheet-alert"
                      className="rounded-lg border border-danger/40 bg-danger/10 px-2.5 py-1.5 text-[11px] font-medium text-danger flex items-start gap-1.5"
                    >
                      <AlertCircle
                        className="h-3.5 w-3.5 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 break-words">
                        {validationMessage}
                      </span>
                    </div>
                  )}
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-3 space-y-3.5">
                  {primaryInput && (
                    <div
                      data-testid="workflow-param-primary-wrapper"
                      className="space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <label
                          htmlFor={primaryInputId}
                          className="text-xs font-semibold text-foreground"
                        >
                          {primaryInput.label}
                        </label>
                        <span
                          className={cn(
                            "text-[10px] font-semibold uppercase tracking-wide",
                            primaryHighlightedMissing
                              ? "text-warning"
                              : "text-muted-foreground",
                          )}
                        >
                          {primaryInput.required
                            ? t("launchBar.requiredBadge")
                            : t("launchBar.optionalBadge")}
                        </span>
                      </div>
                      <textarea
                        ref={(el) => {
                          primaryInputRef.current = el;
                        }}
                        id={primaryInputId}
                        data-testid={
                          primaryInput.testId ?? "workflow-param-primary-input"
                        }
                        rows={4}
                        aria-label={
                          primaryInput.required
                            ? t("launchBar.requiredAria", {
                                label: primaryInput.label,
                              })
                            : primaryInput.label
                        }
                        aria-invalid={
                          primaryHighlightedMissing || undefined
                        }
                        disabled={disabled}
                        value={primaryInput.value}
                        placeholder={primaryInput.placeholder}
                        onChange={(e) => primaryInput.onChange(e.target.value)}
                        className={cn(
                          "w-full px-3 py-2 rounded-lg border bg-background text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring resize-y disabled:opacity-50",
                          primaryHighlightedMissing
                            ? "border-warning/60 ring-1 ring-warning/70 bg-warning/[0.06]"
                            : "border-input",
                        )}
                      />
                    </div>
                  )}
                  {secondaryInputs.map(([key, spec]) => {
                    const label = getInputLabel(key, spec);
                    const fieldId = `${instanceId}-mobile-${key}`;
                    const isMissing = missingKeySet.has(key);
                    const isHighlightedMissing =
                      shouldShowErrorRing && isMissing;
                    const ariaLabel = spec.required
                      ? t("launchBar.requiredAria", { label })
                      : label;

                    if (spec.type === "boolean") {
                      const boolVal = toBooleanValue(values[key], spec);
                      return (
                        <div key={key} className="space-y-1">
                          <button
                            ref={(el) => {
                              fieldInputRefs.current[key] = el;
                            }}
                            type="button"
                            id={fieldId}
                            data-testid={`workflow-param-toggle-${key}`}
                            aria-pressed={boolVal}
                            disabled={disabled}
                            onClick={() => onChangeValue(key, !boolVal)}
                            className={cn(
                              "w-full flex items-center justify-between gap-3 px-3 py-2.5 rounded-xl border text-left transition-colors cursor-pointer disabled:opacity-50",
                              boolVal
                                ? "border-success/45 bg-success/10"
                                : "border-border bg-background hover:border-primary/40",
                            )}
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-semibold text-foreground">
                                {label}
                              </div>
                              {spec.description && (
                                <p className="text-[11px] text-muted-foreground mt-0.5">
                                  {spec.description}
                                </p>
                              )}
                            </div>
                            <span className="inline-flex items-center gap-2 shrink-0">
                              <span
                                className={cn(
                                  "text-[11px] font-semibold",
                                  boolVal
                                    ? "text-success"
                                    : "text-muted-foreground",
                                )}
                              >
                                {boolVal
                                  ? t("launchBar.booleanOn")
                                  : t("launchBar.booleanOff")}
                              </span>
                              <span
                                data-testid={`workflow-param-switch-${key}`}
                                aria-hidden="true"
                                className={cn(
                                  "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors",
                                  boolVal
                                    ? "border-success/60 bg-success/30"
                                    : "border-border bg-muted",
                                )}
                              >
                                <span
                                  className={cn(
                                    "inline-block h-3 w-3 rounded-full transition-transform",
                                    boolVal
                                      ? "translate-x-3.5 bg-success"
                                      : "translate-x-0.5 bg-muted-foreground",
                                  )}
                                />
                              </span>
                            </span>
                          </button>
                        </div>
                      );
                    }

                    if (spec.type === "enum") {
                      const strVal = toDisplayString(values[key]);
                      const choices: SelectChoice[] = (spec.values ?? []).map(
                        (option) => ({
                          value: option,
                          name: option,
                        }),
                      );
                      return (
                        <div
                          key={key}
                          ref={(el) => {
                            fieldContainerRefs.current[key] = el;
                          }}
                          data-testid={`workflow-param-pill-${key}`}
                          data-missing={isHighlightedMissing ? "true" : "false"}
                          className="space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <label
                              htmlFor={fieldId}
                              className="text-xs font-semibold text-foreground"
                            >
                              {label}
                            </label>
                            {spec.required && (
                              <span
                                className={cn(
                                  "text-[10px] font-semibold uppercase tracking-wide",
                                  isMissing
                                    ? "text-warning"
                                    : "text-muted-foreground",
                                )}
                              >
                                {t("launchBar.requiredBadge")}
                              </span>
                            )}
                          </div>
                          {spec.description && (
                            <p className="text-[11px] text-muted-foreground">
                              {spec.description}
                            </p>
                          )}
                          <SearchableConfigSelect
                            id={fieldId}
                            dataTestId={`workflow-param-select-${key}`}
                            ariaLabel={ariaLabel}
                            optionName={label}
                            choices={choices}
                            value={strVal}
                            onChange={(nextVal) => onChangeValue(key, nextVal)}
                            placeholder={
                              spec.placeholder ||
                              t("launchBar.selectPlaceholder")
                            }
                            variant="form"
                            stopPropagation={true}
                            showBackdrop={true}
                            disabled={disabled}
                            triggerClassName={cn(
                              "rounded-lg",
                              isHighlightedMissing
                                ? "border-warning/60 ring-1 ring-warning/70 bg-warning/10"
                                : isMissing
                                  ? "border-warning/45"
                                  : undefined,
                            )}
                          />
                        </div>
                      );
                    }

                    if (spec.type === "number") {
                      const strVal = toDisplayString(values[key]);
                      return (
                        <div
                          key={key}
                          data-testid={`workflow-param-pill-${key}`}
                          data-missing={isHighlightedMissing ? "true" : "false"}
                          className="space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <label
                              htmlFor={fieldId}
                              className="text-xs font-semibold text-foreground"
                            >
                              {label}
                            </label>
                            {spec.required && (
                              <span
                                className={cn(
                                  "text-[10px] font-semibold uppercase tracking-wide",
                                  isMissing
                                    ? "text-warning"
                                    : "text-muted-foreground",
                                )}
                              >
                                {t("launchBar.requiredBadge")}
                              </span>
                            )}
                          </div>
                          {spec.description && (
                            <p className="text-[11px] text-muted-foreground">
                              {spec.description}
                            </p>
                          )}
                          <input
                            ref={(el) => {
                              fieldInputRefs.current[key] = el;
                            }}
                            id={fieldId}
                            data-testid={`workflow-param-input-${key}`}
                            type="number"
                            inputMode="decimal"
                            aria-label={ariaLabel}
                            aria-invalid={isHighlightedMissing || undefined}
                            disabled={disabled}
                            value={strVal}
                            placeholder={
                              spec.placeholder ||
                              t("launchBar.numberPlaceholder")
                            }
                            onChange={(e) =>
                              handleNumberInputChange(key, e.target.value)
                            }
                            className={cn(
                              "w-full h-9 px-3 rounded-lg border bg-background text-sm font-mono text-foreground placeholder:font-sans placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50",
                              isHighlightedMissing
                                ? "border-warning/60 ring-1 ring-warning/70 bg-warning/[0.06]"
                                : isMissing
                                  ? "border-warning/45"
                                  : "border-input",
                            )}
                          />
                        </div>
                      );
                    }

                    // string or non-primary text
                    const strVal = toDisplayString(values[key]);
                    return (
                      <div
                        key={key}
                        data-testid={`workflow-param-pill-${key}`}
                        data-missing={isHighlightedMissing ? "true" : "false"}
                        className="space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <label
                            htmlFor={fieldId}
                            className="text-xs font-semibold text-foreground"
                          >
                            {label}
                          </label>
                          {spec.required && (
                            <span
                              className={cn(
                                "text-[10px] font-semibold uppercase tracking-wide",
                                isMissing
                                  ? "text-warning"
                                  : "text-muted-foreground",
                              )}
                            >
                              {t("launchBar.requiredBadge")}
                            </span>
                          )}
                        </div>
                        {spec.description && (
                          <p className="text-[11px] text-muted-foreground">
                            {spec.description}
                          </p>
                        )}
                        {spec.type === "text" ? (
                          <textarea
                            ref={(el) => {
                              fieldInputRefs.current[key] = el;
                            }}
                            id={fieldId}
                            data-testid={`workflow-param-input-${key}`}
                            rows={2}
                            aria-label={ariaLabel}
                            aria-invalid={isHighlightedMissing || undefined}
                            disabled={disabled}
                            value={strVal}
                            placeholder={
                              spec.placeholder || t("launchBar.textPlaceholder")
                            }
                            onChange={(e) => onChangeValue(key, e.target.value)}
                            className={cn(
                              "w-full px-3 py-2 rounded-lg border bg-background text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring resize-y disabled:opacity-50",
                              isHighlightedMissing
                                ? "border-warning/60 ring-1 ring-warning/70 bg-warning/[0.06]"
                                : isMissing
                                  ? "border-warning/45"
                                  : "border-input",
                            )}
                          />
                        ) : (
                          <input
                            ref={(el) => {
                              fieldInputRefs.current[key] = el;
                            }}
                            id={fieldId}
                            data-testid={`workflow-param-input-${key}`}
                            type="text"
                            aria-label={ariaLabel}
                            aria-invalid={isHighlightedMissing || undefined}
                            disabled={disabled}
                            value={strVal}
                            placeholder={
                              spec.placeholder || t("launchBar.textPlaceholder")
                            }
                            onChange={(e) => onChangeValue(key, e.target.value)}
                            className={cn(
                              "w-full h-9 px-3 rounded-lg border bg-background text-sm font-mono text-foreground placeholder:font-sans placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50",
                              isHighlightedMissing
                                ? "border-warning/60 ring-1 ring-warning/70 bg-warning/[0.06]"
                                : isMissing
                                  ? "border-warning/45"
                                  : "border-input",
                            )}
                          />
                        )}
                      </div>
                    );
                  })}

                  {showPresetOverride && onChangePresetOverride && (
                    <div className="pt-2 border-t border-border/70 space-y-1.5">
                      <label
                        htmlFor={`${instanceId}-mobile-preset`}
                        className="text-xs font-semibold text-foreground flex items-center gap-1.5"
                      >
                        <Users
                          className="h-3.5 w-3.5 text-loop shrink-0"
                          aria-hidden="true"
                        />
                        <span>{t("launchBar.teamOverrideLabel")}</span>
                      </label>
                      <SearchableConfigSelect
                        id={`${instanceId}-mobile-preset`}
                        dataTestId="workflow-param-preset-override"
                        ariaLabel={t("launchBar.teamOverrideAria")}
                        optionName={t("launchBar.teamOverrideLabel")}
                        choices={presetChoices}
                        value={presetOverrideId ?? ""}
                        onChange={(nextVal) =>
                          onChangePresetOverride(nextVal ? nextVal : null)
                        }
                        emptyOptionLabel={t("launchBar.teamOverrideDefault")}
                        variant="form"
                        popoverMinWidth={300}
                        stopPropagation={true}
                        showBackdrop={true}
                        disabled={disabled}
                        triggerClassName="rounded-lg"
                      />
                    </div>
                  )}
                </div>

                <div className="px-4 py-3 border-t border-border/75 bg-muted/20 flex items-center justify-between gap-3 shrink-0">
                  <span
                    data-testid="workflow-launch-bar-sheet-status"
                    className={cn(
                      "text-xs font-medium truncate",
                      totalMobileMissing > 0
                        ? "text-warning"
                        : "text-success",
                    )}
                  >
                    {mobileMissingFooter}
                  </span>
                  <button
                    type="button"
                    data-testid="workflow-launch-bar-sheet-done"
                    onClick={() => setMobileSheetOpen(false)}
                    className="h-8 px-4 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90 transition-opacity cursor-pointer shrink-0"
                  >
                    {t("launchBar.sheet.done")}
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )}
          {preflight && (
            <WorkflowLaunchPreflightPanel
              preflight={preflight}
              disabled={disabled}
              isMobile={resolvedIsMobile}
            />
          )}
      </>
    );
  }

  // Desktop inline parameter pill strip
  const visibleSecondaryKeys = new Set<string>();
  let visibleSlots = 0;
  for (const [key, spec] of secondaryInputs) {
    if (spec.required || missingKeySet.has(key)) {
      visibleSecondaryKeys.add(key);
      visibleSlots += 1;
    }
  }
  for (const [key, spec] of secondaryInputs) {
    if (visibleSecondaryKeys.has(key) || spec.required) continue;
    if (visibleSlots < 3) {
      visibleSecondaryKeys.add(key);
      visibleSlots += 1;
    }
  }
  const teamInOverflow = Boolean(
    showPresetOverride &&
      onChangePresetOverride &&
      !activePresetOverride &&
      visibleSlots >= 3,
  );
  const visibleSecondaryInputs = secondaryInputs.filter(([key]) =>
    visibleSecondaryKeys.has(key),
  );
  const overflowInputs = secondaryInputs.filter(
    ([key]) => !visibleSecondaryKeys.has(key),
  );
  const overflowCount = overflowInputs.length + (teamInOverflow ? 1 : 0);

  const renderDesktopField = (key: string, spec: WorkflowInputSpec) => {
    const label = getInputLabel(key, spec);
    const fieldId = `${instanceId}-desktop-${key}`;
    const isMissing = missingKeySet.has(key);
    const isHighlightedMissing = shouldShowErrorRing && isMissing;
    const ariaLabel = spec.required
      ? t("launchBar.requiredAria", { label })
      : label;

    if (spec.type === "boolean") {
      const boolVal = toBooleanValue(values[key], spec);
      const stateLabel = boolVal
        ? t("launchBar.booleanOn")
        : t("launchBar.booleanOff");
      return (
        <button
          key={key}
          ref={(el) => {
            fieldInputRefs.current[key] = el;
          }}
          id={fieldId}
          type="button"
          data-testid={`workflow-param-toggle-${key}`}
          aria-pressed={boolVal}
          disabled={disabled}
          onClick={(e) => {
            e.stopPropagation();
            onChangeValue(key, !boolVal);
          }}
          className={cn(
            "inline-flex items-center gap-1.5 h-6 px-2 rounded-md border text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap max-w-full min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 disabled:cursor-not-allowed",
            boolVal
              ? "border-success/45 bg-success/10 text-foreground hover:bg-success/15"
              : "border-border/80 bg-background text-muted-foreground hover:text-foreground hover:border-primary/45",
          )}
        >
          <span className="truncate">
            {label}
            {spec.required && (
              <span
                className="text-warning text-[10px] font-semibold"
                aria-hidden="true"
              >
                *
              </span>
            )}
          </span>
          <span
            data-testid={`workflow-param-switch-${key}`}
            aria-hidden="true"
            className={cn(
              "relative inline-flex h-3.5 w-6 shrink-0 items-center rounded-full border transition-colors",
              boolVal
                ? "border-success/60 bg-success/30"
                : "border-border bg-muted",
            )}
          >
            <span
              className={cn(
                "inline-block h-2.5 w-2.5 rounded-full transition-transform",
                boolVal
                  ? "translate-x-3 bg-success"
                  : "translate-x-0.5 bg-muted-foreground",
              )}
            />
          </span>
          <span
            className={cn(
              "text-[10px] font-semibold shrink-0",
              boolVal ? "text-success" : "text-muted-foreground",
            )}
          >
            {stateLabel}
          </span>
        </button>
      );
    }

    if (spec.type === "enum") {
      const strVal = toDisplayString(values[key]);
      const gateHighlight = isGateEnumHighlight(key, spec, strVal);
      const choices: SelectChoice[] = (spec.values ?? []).map((option) => ({
        value: option,
        name: option,
      }));
      return (
        <div
          key={key}
          ref={(el) => {
            fieldContainerRefs.current[key] = el;
          }}
          data-testid={`workflow-param-pill-${key}`}
          data-missing={isHighlightedMissing ? "true" : "false"}
          className={cn(
            "inline-flex items-center gap-1 h-6 pl-2 pr-1.5 rounded-md border text-[11px] transition-colors max-w-full min-w-0",
            isHighlightedMissing
              ? "ring-1 ring-warning/70 border-warning/60 bg-warning/10"
              : isMissing
                ? "border-warning/45 bg-background"
                : gateHighlight
                  ? "border-warning/35 bg-warning/[0.07] hover:border-warning/55"
                  : "border-border/80 bg-background hover:border-primary/45",
            disabled && "opacity-50",
          )}
        >
          <span className="text-[11px] font-medium text-muted-foreground whitespace-nowrap shrink-0 select-none">
            {label}
            {spec.required && (
              <span
                className="text-warning text-[10px] font-semibold"
                aria-hidden="true"
              >
                *
              </span>
            )}
            :
          </span>
          <SearchableConfigSelect
            id={fieldId}
            dataTestId={`workflow-param-select-${key}`}
            ariaLabel={ariaLabel}
            optionName={label}
            choices={choices}
            value={strVal}
            onChange={(nextVal) => onChangeValue(key, nextVal)}
            placeholder={spec.placeholder || t("launchBar.selectPlaceholder")}
            variant="pill"
            stopPropagation={true}
            showBackdrop={true}
            disabled={disabled}
            triggerClassName={cn(
              "h-full gap-1 text-[11px] max-w-[140px] min-w-0",
              gateHighlight
                ? "text-warning font-semibold"
                : strVal
                  ? "font-mono text-[10.5px] font-semibold text-foreground"
                  : "font-normal text-muted-foreground",
            )}
          />
        </div>
      );
    }

    if (spec.type === "number") {
      const strVal = toDisplayString(values[key]);
      const charLen = Math.max(
        4,
        Math.min(12, (strVal || spec.placeholder || "0").length + 1),
      );
      return (
        <div
          key={key}
          data-testid={`workflow-param-pill-${key}`}
          data-missing={isHighlightedMissing ? "true" : "false"}
          className={cn(
            "inline-flex items-center gap-1 h-6 px-2 rounded-md border text-[11px] transition-colors max-w-full min-w-0 focus-within:border-primary/60 focus-within:ring-1 focus-within:ring-primary/50",
            isHighlightedMissing
              ? "ring-1 ring-warning/70 border-warning/60 bg-warning/10"
              : isMissing
                ? "border-warning/45 bg-background"
                : "border-border/80 bg-background hover:border-primary/45",
            disabled && "opacity-50",
          )}
        >
          <label
            htmlFor={fieldId}
            className="text-[11px] font-medium text-muted-foreground whitespace-nowrap shrink-0 select-none cursor-text"
          >
            {label}
            {spec.required && (
              <span
                className="text-warning text-[10px] font-semibold"
                aria-hidden="true"
              >
                *
              </span>
            )}
            :
          </label>
          <input
            ref={(el) => {
              fieldInputRefs.current[key] = el;
            }}
            id={fieldId}
            data-testid={`workflow-param-input-${key}`}
            type="number"
            inputMode="decimal"
            aria-label={ariaLabel}
            aria-invalid={isHighlightedMissing || undefined}
            disabled={disabled}
            value={strVal}
            placeholder={spec.placeholder || "0"}
            style={{ width: `${charLen}ch` }}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => handleNumberInputChange(key, e.target.value)}
            className="min-w-[36px] max-w-[100px] bg-transparent border-0 outline-none p-0 font-mono text-[10.5px] font-semibold text-foreground placeholder:font-sans placeholder:font-normal placeholder:text-muted-foreground/70 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
          />
          <Pencil
            className="h-2.5 w-2.5 shrink-0 text-muted-foreground/70"
            aria-hidden="true"
          />
        </div>
      );
    }

    // string & non-primary text
    const strVal = toDisplayString(values[key]);
    const placeholderText = spec.placeholder || t("launchBar.textPlaceholder");
    const isLongText = spec.type === "text";
    const charLen = Math.max(
      isLongText ? 12 : 6,
      Math.min(isLongText ? 26 : 20, (strVal || placeholderText).length + 1),
    );

    return (
      <div
        key={key}
        data-testid={`workflow-param-pill-${key}`}
        data-missing={isHighlightedMissing ? "true" : "false"}
        className={cn(
          "inline-flex items-center gap-1 h-6 px-2 rounded-md border text-[11px] transition-colors max-w-full min-w-0 focus-within:border-primary/60 focus-within:ring-1 focus-within:ring-primary/50",
          isHighlightedMissing
            ? "ring-1 ring-warning/70 border-warning/60 bg-warning/10"
            : isMissing
              ? "border-warning/45 bg-background"
              : "border-border/80 bg-background hover:border-primary/45",
          disabled && "opacity-50",
        )}
      >
        <label
          htmlFor={fieldId}
          className="text-[11px] font-medium text-muted-foreground whitespace-nowrap shrink-0 select-none cursor-text"
        >
          {label}
          {spec.required && (
            <span
              className="text-warning text-[10px] font-semibold"
              aria-hidden="true"
            >
              *
            </span>
          )}
          :
        </label>
        <input
          ref={(el) => {
            fieldInputRefs.current[key] = el;
          }}
          id={fieldId}
          data-testid={`workflow-param-input-${key}`}
          type="text"
          aria-label={ariaLabel}
          aria-invalid={isHighlightedMissing || undefined}
          disabled={disabled}
          value={strVal}
          placeholder={placeholderText}
          style={{ width: `${charLen}ch` }}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => onChangeValue(key, e.target.value)}
          className={cn(
            "min-w-[52px] bg-transparent border-0 outline-none p-0 text-foreground placeholder:font-sans placeholder:font-normal placeholder:text-muted-foreground/70",
            isLongText
              ? "max-w-[220px] font-sans text-[11px] font-medium"
              : "max-w-[180px] font-mono text-[10.5px] font-semibold",
          )}
        />
        <Pencil
          className="h-2.5 w-2.5 shrink-0 text-muted-foreground/70"
          aria-hidden="true"
        />
      </div>
    );
  };

  const renderPresetOverridePill = (inPopover = false) => {
    if (!showPresetOverride || !onChangePresetOverride) return null;
    const unavailable = Boolean(activePresetUnavailableReason);
    return (
      <div
        data-testid="workflow-param-preset-pill"
        className={cn(
          "inline-flex items-center gap-1 h-6 pl-2 pr-1.5 rounded-md border text-[11px] transition-colors max-w-full min-w-0",
          !inPopover && "sm:ml-auto",
          unavailable
            ? "border-warning/45 bg-warning/10 text-warning"
            : activePresetOverride
              ? "border-loop/40 bg-loop/10 text-loop hover:border-loop/60"
              : "border-border/80 bg-background text-muted-foreground hover:border-loop/45",
          disabled && "opacity-50",
        )}
      >
        {unavailable ? (
          <AlertTriangle
            className="h-3 w-3 shrink-0 text-warning"
            aria-hidden="true"
          />
        ) : (
          <Users
            className={cn(
              "h-3 w-3 shrink-0",
              activePresetOverride ? "text-loop" : "text-muted-foreground",
            )}
            aria-hidden="true"
          />
        )}
        <span className="text-[11px] font-medium text-muted-foreground whitespace-nowrap shrink-0 select-none">
          {t("launchBar.teamOverrideLabel")}:
        </span>
        <SearchableConfigSelect
          id={`${instanceId}-desktop-preset`}
          dataTestId="workflow-param-preset-override"
          ariaLabel={t("launchBar.teamOverrideAria")}
          optionName={t("launchBar.teamOverrideLabel")}
          choices={presetChoices}
          value={presetOverrideId ?? ""}
          onChange={(nextVal) =>
            onChangePresetOverride(nextVal ? nextVal : null)
          }
          emptyOptionLabel={t("launchBar.teamOverrideDefault")}
          variant="pill"
          popoverMinWidth={300}
          stopPropagation={true}
          showBackdrop={true}
          disabled={disabled}
          triggerClassName={cn(
            "h-full gap-1 text-[11px] max-w-[150px] min-w-0",
            unavailable
              ? "text-warning font-semibold"
              : activePresetOverride
                ? "text-loop font-semibold"
                : "text-foreground/85 font-medium",
          )}
        />
      </div>
    );
  };

  return (
    <>
      <div
        data-testid="workflow-launch-bar"
        data-mobile="false"
        role="region"
        aria-label={t("launchBar.ariaLabel")}
        className="border-b border-border/60 bg-muted/25 px-2.5 sm:px-3 py-1.5 flex flex-wrap items-center gap-1.5 min-w-0 max-w-full"
      >
        {visibleSecondaryInputs.map(([key, spec]) =>
          renderDesktopField(key, spec),
        )}

        {overflowCount > 0 && (
          <button
            ref={moreButtonRef}
            type="button"
            data-testid="workflow-more-options-btn"
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            aria-label={t("launchBar.moreOptionsAria")}
            disabled={disabled}
            onClick={(e) => {
              e.stopPropagation();
              setMoreOpen((prev) => !prev);
            }}
            className={cn(
              "inline-flex items-center gap-1 h-6 px-2 rounded-md border text-[10.5px] font-semibold transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
              moreOpen
                ? "border-primary/50 bg-primary/12 text-primary"
                : "border-border/80 bg-background text-muted-foreground hover:text-foreground hover:border-primary/45",
            )}
          >
            <SlidersHorizontal className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{t("launchBar.moreOptions", { count: overflowCount })}</span>
          </button>
        )}

        {!teamInOverflow && renderPresetOverridePill(false)}
      </div>

      {moreOpen &&
        morePopoverStyle &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={morePopoverRef}
            data-workflow-more-popover="true"
            role="dialog"
            aria-label={t("launchBar.moreOptionsTitle")}
            style={morePopoverStyle}
            className="fixed z-[80] rounded-xl border border-border bg-card text-card-foreground shadow-2xl p-2.5 overflow-y-auto space-y-2"
          >
            <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t("launchBar.moreOptionsTitle")}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {overflowInputs.map(([key, spec]) =>
                renderDesktopField(key, spec),
              )}
              {teamInOverflow && renderPresetOverridePill(true)}
            </div>
          </div>,
          document.body,
        )}

      {preflight && (
        <WorkflowLaunchPreflightPanel
          preflight={preflight}
          disabled={disabled}
        />
      )}
    </>
  );
});

export default WorkflowLaunchBar;
