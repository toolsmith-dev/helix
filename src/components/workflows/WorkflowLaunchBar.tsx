import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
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
  SlidersHorizontal,
  Users,
  X,
  Zap,
} from "lucide-react";
import type {
  TeamPreset,
  WorkflowBindingPreview,
  WorkflowInputSpec,
  WorkflowSummary,
} from "../../types";
import {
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
  isMobile?: boolean;
  disabled?: boolean;
}

/** Renders the `preview_workflow_run` summary: actor bindings, skipped layers, warnings and errors. */
export function WorkflowLaunchPreflightPanel({
  preflight,
  disabled = false,
}: {
  preflight: WorkflowLaunchBarPreflight;
  disabled?: boolean;
}) {
  const { t } = useTranslation("workflows");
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

  return (
    <div
      data-testid="workflow-launch-preflight"
      data-policy={policy}
      data-requires-confirmation={requiresConfirmation ? "true" : "false"}
      data-blocked={hardBlocked ? "true" : "false"}
      role="region"
      aria-label={t("launchBar.preflight.title")}
      className={cn(
        "mx-2.5 sm:mx-3 mt-1.5 mb-1 rounded-lg border px-2.5 py-2 text-[11px] min-w-0",
        hardBlocked
          ? "border-rose-500/45 bg-rose-500/[0.06] dark:bg-rose-500/10"
          : requiresConfirmation
            ? "border-amber-500/45 bg-amber-500/[0.06] dark:bg-amber-500/10"
            : "border-border/70 bg-muted/25 dark:bg-slate-950/40",
      )}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="inline-flex items-center gap-1.5 min-w-0 font-semibold text-foreground">
          {hardBlocked || requiresConfirmation ? (
            <AlertTriangle
              className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
              aria-hidden="true"
            />
          ) : (
            <Check
              className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
              aria-hidden="true"
            />
          )}
          <span className="truncate">{t("launchBar.preflight.title")}</span>
          <span
            data-testid="workflow-preflight-policy"
            className={cn(
              "inline-flex items-center rounded-full border px-1.5 py-0.5 text-[9.5px] font-semibold shrink-0",
              policy === "fallback"
                ? "border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-200"
                : "border-sky-500/40 bg-sky-500/10 text-sky-800 dark:text-sky-200",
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
          className="inline-flex items-center justify-center h-5 w-5 rounded text-muted-foreground hover:text-foreground hover:bg-accent shrink-0"
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
      </div>

      {errors.length > 0 && (
        <div data-testid="workflow-preflight-errors" className="mt-1.5 space-y-1">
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
              className="rounded border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[10.5px] text-rose-800 dark:text-rose-200 break-words"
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

      {(report.length > 0 || warnings.length > 0) && (
        <div className="mt-1.5 space-y-1">
          <div className="text-[10px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
            {requiresConfirmation
              ? t("launchBar.preflight.fallbackSummaryTitle")
              : t("launchBar.preflight.resolvedTitle")}
          </div>
          {report.map((entry, idx) => {
            const actorWarnings = entry.warnings ?? [];
            const agentLabel =
              entry.agent.resolvedName ||
              entry.agent.ref ||
              t("launchBar.preflight.agentUnresolved");
            const agentKind = entry.agent.resolvedKind || entry.agent.refKind;
            const modelLabel =
              entry.model.displayName ||
              entry.model.resolvedValue ||
              entry.model.ref ||
              t("launchBar.preflight.modelDefault");
            const modelValue =
              entry.model.resolvedValue &&
              entry.model.displayName &&
              entry.model.resolvedValue !== entry.model.displayName
                ? ` (${entry.model.resolvedValue})`
                : "";
            return (
              <div
                key={`${entry.actor}-${idx}`}
                data-testid={`workflow-preflight-actor-${idx}`}
                className="rounded border border-border/70 bg-background/70 dark:bg-slate-900/60 px-2 py-1 min-w-0"
              >
                <div className="font-semibold text-foreground break-words">
                  {entry.actor}
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-muted-foreground">
                  <span
                    data-testid={`workflow-preflight-actor-${idx}-agent`}
                    className="break-words"
                  >
                    {t("launchBar.preflight.agentLabel")}:{" "}
                    <span className="text-foreground font-medium">
                      {agentLabel}
                    </span>
                    {agentKind ? ` · ${agentKind}` : ""}
                    {entry.agent.pinned
                      ? ` · ${t("launchBar.preflight.pinnedLabel")}`
                      : ""}
                  </span>
                  <span className="break-words">
                    {t("launchBar.preflight.sourceLabel")}:{" "}
                    {entry.agent.source}
                  </span>
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-muted-foreground">
                  <span
                    data-testid={`workflow-preflight-actor-${idx}-model`}
                    className="break-words"
                  >
                    {t("launchBar.preflight.modelLabel")}:{" "}
                    <span className="text-foreground font-medium">
                      {modelLabel}
                    </span>
                    {modelValue}
                  </span>
                  {entry.model.source && (
                    <span className="break-words">
                      {t("launchBar.preflight.sourceLabel")}:{" "}
                      {entry.model.source}
                    </span>
                  )}
                </div>
                {actorWarnings.length > 0 && (
                  <div className="mt-1 space-y-0.5">
                    {actorWarnings.map((warning, warnIdx) => (
                      <div
                        key={`${warning.code}-${warning.layer}-${warnIdx}`}
                        data-testid={`workflow-preflight-actor-${idx}-warning-${warnIdx}`}
                        className="text-[10px] leading-snug text-amber-700 dark:text-amber-300 break-words"
                      >
                        {t("launchBar.preflight.skippedLayer", {
                          code: warning.code,
                          layer: warning.layer,
                          reason: warning.reason,
                        })}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {warnings.map((warning, idx) => (
            <div
              key={`${warning.code}-${warning.layer}-${idx}`}
              data-testid={`workflow-preflight-warning-${idx}`}
              className="rounded border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[10.5px] text-amber-800 dark:text-amber-200 break-words"
            >
              {t("launchBar.preflight.warningItem", {
                code: warning.code,
                layer: warning.layer,
                reference: warning.reference,
                reason: warning.reason,
              })}
            </div>
          ))}
        </div>
      )}

      {requiresConfirmation && (
        <div className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5">
          <label className="flex items-start gap-1.5 cursor-pointer select-none text-[11px] text-amber-900 dark:text-amber-100">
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
            <span className="min-w-0">
              <span className="font-semibold block">
                {t("launchBar.preflight.fallbackConfirmLabel")}
              </span>
              <span className="text-[10px] text-amber-800/90 dark:text-amber-200/80 block">
                {t("launchBar.preflight.fallbackConfirmHint")}
              </span>
            </span>
          </label>
        </div>
      )}

      <div className="mt-2 flex items-center justify-end gap-1.5">
        <button
          type="button"
          data-testid="workflow-preflight-cancel-btn"
          disabled={Boolean(preflight.isLaunching)}
          onClick={preflight.onCancel}
          className="inline-flex items-center h-6 px-2 rounded-md border border-border bg-background hover:bg-accent text-[10.5px] font-semibold text-foreground disabled:opacity-50"
        >
          {t("launchBar.preflight.cancelButton")}
        </button>
        {!hardBlocked && (
          <button
            type="button"
            data-testid="workflow-preflight-confirm-btn"
            disabled={launchDisabled}
            onClick={preflight.onConfirm}
            className="inline-flex items-center h-6 px-2.5 rounded-md bg-primary text-primary-foreground hover:opacity-90 text-[10.5px] font-semibold disabled:opacity-50"
          >
            {requiresConfirmation
              ? t("launchBar.preflight.confirmFallbackButton")
              : t("launchBar.preflight.confirmButton")}
          </button>
        )}
      </div>
    </div>
  );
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
  return trimmed && trimmed.length > 0 ? trimmed : key;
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

  const fieldInputRefs = useRef<Record<string, HTMLElement | null>>({});
  const fieldContainerRefs = useRef<Record<string, HTMLElement | null>>({});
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

  // Close mobile sheet if workflow changes or viewport switches back to desktop
  useEffect(() => {
    setMobileSheetOpen(false);
    pendingFocusKeyRef.current = null;
  }, [workflow.workflowId, resolvedIsMobile]);

  const secondaryInputs = useMemo(
    () => getSecondaryWorkflowInputs(workflow),
    [workflow],
  );

  const showPresetOverride = Boolean(
    presets && presets.length > 0 && onChangePresetOverride,
  );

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
    return presets.map((preset) => ({
      value: preset.id,
      name: preset.name,
      description: preset.description || undefined,
    }));
  }, [presets]);

  const activePresetOverride = useMemo(() => {
    if (!presetOverrideId || !presets) return null;
    return presets.find((p) => p.id === presetOverrideId) ?? null;
  }, [presetOverrideId, presets]);

  const focusFieldByKey = useCallback((key: string): boolean => {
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
        const targetKey =
          firstMissingSecondaryKey ??
          validateWorkflowInputs(workflow, values, "").missingKeys[0] ??
          null;
        if (!targetKey) return false;
        if (resolvedIsMobile && !mobileSheetOpen) {
          pendingFocusKeyRef.current = targetKey;
          setMobileSheetOpen(true);
          return true;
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

  const showStrip = secondaryInputs.length > 0 || showPresetOverride;
  if (!showStrip && !preflight) {
    return null;
  }
  if (!showStrip) {
    return preflight ? (
      <WorkflowLaunchPreflightPanel
        preflight={preflight}
        disabled={disabled}
      />
    ) : null;
  }

  const missingCount = secondaryInputs.reduce(
    (count, [key]) => (missingKeySet.has(key) ? count + 1 : count),
    0,
  );
  const hasHighlightedMissing = shouldShowErrorRing && missingCount > 0;

  if (resolvedIsMobile) {
    const previewItems = secondaryInputs.slice(0, 2);
    const extraCount = Math.max(0, secondaryInputs.length - previewItems.length);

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
              ? "border-amber-500/45 bg-amber-500/[0.08] dark:bg-amber-500/10"
              : "border-border/60 bg-muted/25 dark:bg-slate-950/40",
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
              "w-full min-w-0 max-w-full flex items-center justify-between gap-2 text-left rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/50",
              disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer",
            )}
          >
            <div className="flex items-center gap-1 min-w-0 flex-1 overflow-hidden">
              {missingCount > 0 ? (
                <span
                  data-testid="workflow-launch-bar-mobile-missing"
                  className={cn(
                    "inline-flex items-center gap-1 h-[22px] px-1.5 rounded-md border text-[10.5px] font-semibold shrink-0 whitespace-nowrap",
                    hasHighlightedMissing
                      ? "border-amber-500/60 ring-1 ring-amber-500/70 bg-amber-500/15 text-amber-800 dark:text-amber-200"
                      : "border-amber-500/45 bg-amber-500/10 text-amber-700 dark:text-amber-300",
                  )}
                >
                  <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>
                    {t("launchBar.missingFields", { count: missingCount })}
                  </span>
                </span>
              ) : null}

              {previewItems.map(([key, spec]) => {
                const label = getInputLabel(key, spec);
                const isMissing = missingKeySet.has(key);
                if (isMissing && missingCount > 0) {
                  return null;
                }
                const strVal =
                  spec.type === "boolean"
                    ? toBooleanValue(values[key], spec)
                      ? t("launchBar.booleanOn")
                      : t("launchBar.booleanOff")
                    : toDisplayString(values[key]);
                const gateHighlight = isGateEnumHighlight(key, spec, strVal);
                return (
                  <span
                    key={key}
                    className={cn(
                      "inline-flex items-center gap-1 h-[22px] px-1.5 rounded-md border text-[10.5px] min-w-0 max-w-[130px] overflow-hidden",
                      gateHighlight
                        ? "border-amber-500/35 bg-amber-500/[0.08] text-amber-700 dark:text-amber-300"
                        : "border-border/80 dark:border-slate-700/75 bg-background/90 dark:bg-slate-900/80 text-foreground",
                    )}
                  >
                    <span className="text-muted-foreground font-medium shrink-0">
                      {label}:
                    </span>
                    <span
                      className={cn(
                        "truncate font-semibold",
                        spec.type !== "boolean" && !gateHighlight && "font-mono text-[10px]",
                      )}
                    >
                      {strVal || "—"}
                    </span>
                  </span>
                );
              })}

              {extraCount > 0 && missingCount === 0 && (
                <span className="inline-flex items-center h-[22px] px-1.5 rounded-md border border-border/70 bg-muted/60 text-[10px] font-medium text-muted-foreground shrink-0">
                  +{extraCount}
                </span>
              )}

              {secondaryInputs.length === 0 && showPresetOverride && (
                <span className="inline-flex items-center gap-1 h-[22px] px-1.5 rounded-md border border-border/80 bg-background/90 dark:bg-slate-900/80 text-[10.5px] min-w-0 max-w-full overflow-hidden">
                  <Users
                    className="h-3 w-3 text-violet-600 dark:text-violet-400 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="text-muted-foreground font-medium shrink-0">
                    {t("launchBar.teamOverrideLabel")}:
                  </span>
                  <span className="truncate font-semibold text-foreground">
                    {activePresetOverride?.name ??
                      t("launchBar.teamOverrideDefault")}
                  </span>
                </span>
              )}
            </div>

            <span className="inline-flex items-center gap-1 shrink-0 text-[10.5px] font-semibold text-indigo-600 dark:text-indigo-300 whitespace-nowrap">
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

                <div className="px-4 pt-1 pb-3 border-b border-border/75 flex items-start justify-between gap-3 shrink-0">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
                      <Zap
                        className="h-3.5 w-3.5 text-emerald-500 dark:text-emerald-400 shrink-0"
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

                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-3 space-y-3.5">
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
                                ? "border-emerald-500/45 bg-emerald-500/10 dark:bg-emerald-500/15"
                                : "border-border bg-background hover:border-indigo-500/40",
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
                            <span
                              className={cn(
                                "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0",
                                boolVal
                                  ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300"
                                  : "bg-muted text-muted-foreground",
                              )}
                            >
                              {boolVal && (
                                <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
                              )}
                              <span>
                                {boolVal
                                  ? t("launchBar.booleanOn")
                                  : t("launchBar.booleanOff")}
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
                                    ? "text-amber-600 dark:text-amber-400"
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
                            disabled={disabled}
                            triggerClassName={cn(
                              "rounded-lg",
                              isHighlightedMissing
                                ? "border-amber-500/60 ring-1 ring-amber-500/70 bg-amber-500/10"
                                : isMissing
                                  ? "border-amber-500/45"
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
                                    ? "text-amber-600 dark:text-amber-400"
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
                              "w-full h-9 px-3 rounded-lg border bg-background text-sm font-mono text-foreground placeholder:font-sans placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-indigo-500/50 disabled:opacity-50",
                              isHighlightedMissing
                                ? "border-amber-500/60 ring-1 ring-amber-500/70 bg-amber-500/[0.06]"
                                : isMissing
                                  ? "border-amber-500/45"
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
                                  ? "text-amber-600 dark:text-amber-400"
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
                              "w-full px-3 py-2 rounded-lg border bg-background text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-indigo-500/50 resize-y disabled:opacity-50",
                              isHighlightedMissing
                                ? "border-amber-500/60 ring-1 ring-amber-500/70 bg-amber-500/[0.06]"
                                : isMissing
                                  ? "border-amber-500/45"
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
                              "w-full h-9 px-3 rounded-lg border bg-background text-sm font-mono text-foreground placeholder:font-sans placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-indigo-500/50 disabled:opacity-50",
                              isHighlightedMissing
                                ? "border-amber-500/60 ring-1 ring-amber-500/70 bg-amber-500/[0.06]"
                                : isMissing
                                  ? "border-amber-500/45"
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
                          className="h-3.5 w-3.5 text-violet-500 dark:text-violet-400 shrink-0"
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
                        stopPropagation={true}
                        disabled={disabled}
                        triggerClassName="rounded-lg"
                      />
                    </div>
                  )}
                </div>

                <div className="px-4 py-3 border-t border-border/75 bg-muted/20 flex items-center justify-between gap-3 shrink-0">
                  <span
                    className={cn(
                      "text-xs font-medium truncate",
                      missingCount > 0
                        ? "text-amber-700 dark:text-amber-300"
                        : "text-emerald-700 dark:text-emerald-300",
                    )}
                  >
                    {missingCount > 0
                      ? t("launchBar.missingFields", { count: missingCount })
                      : t("launchBar.allFieldsReady")}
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
            />
          )}
      </>
    );
  }

  // Desktop inline parameter pill strip
  return (
    <>
    <div
      data-testid="workflow-launch-bar"
      data-mobile="false"
      role="region"
      aria-label={t("launchBar.ariaLabel")}
      className="border-b border-border/60 bg-muted/25 dark:bg-slate-950/35 px-2.5 sm:px-3 py-1.5 flex flex-wrap items-center gap-1.5 min-w-0 max-w-full"
    >
      {secondaryInputs.map(([key, spec]) => {
        const label = getInputLabel(key, spec);
        const fieldId = `${instanceId}-desktop-${key}`;
        const isMissing = missingKeySet.has(key);
        const isHighlightedMissing = shouldShowErrorRing && isMissing;
        const ariaLabel = spec.required
          ? t("launchBar.requiredAria", { label })
          : label;

        if (spec.type === "boolean") {
          const boolVal = toBooleanValue(values[key], spec);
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
              title={`${label}: ${
                boolVal ? t("launchBar.booleanOn") : t("launchBar.booleanOff")
              }`}
              onClick={(e) => {
                e.stopPropagation();
                onChangeValue(key, !boolVal);
              }}
              className={cn(
                "inline-flex items-center gap-1.5 h-6 px-2 rounded-md border text-[11px] font-medium transition-colors cursor-pointer whitespace-nowrap max-w-full min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500/50 disabled:opacity-50 disabled:cursor-not-allowed",
                boolVal
                  ? "border-emerald-500/45 bg-emerald-500/12 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20"
                  : "border-border/80 dark:border-slate-700/75 bg-background/90 dark:bg-slate-900/80 text-muted-foreground hover:text-foreground hover:border-indigo-500/45",
              )}
            >
              {boolVal ? (
                <Check
                  className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400"
                  aria-hidden="true"
                />
              ) : (
                <span
                  aria-hidden="true"
                  className="h-2 w-2 rounded-full border border-muted-foreground/60 shrink-0"
                />
              )}
              <span className="truncate">{label}</span>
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
                  ? "ring-1 ring-amber-500/70 border-amber-500/60 bg-amber-500/10 dark:bg-amber-500/12"
                  : isMissing
                    ? "border-amber-500/45 dark:border-amber-400/45 bg-background/90 dark:bg-slate-900/80"
                    : gateHighlight
                      ? "border-amber-500/35 dark:border-amber-400/35 bg-amber-500/[0.07] dark:bg-amber-500/10 hover:border-amber-500/55"
                      : "border-border/80 dark:border-slate-700/75 bg-background/90 dark:bg-slate-900/80 hover:border-indigo-500/45 dark:hover:border-indigo-400/50",
                disabled && "opacity-50",
              )}
            >
              <span className="text-[11px] font-medium text-muted-foreground whitespace-nowrap shrink-0 select-none">
                {label}
                {spec.required && (
                  <span
                    className="text-amber-600 dark:text-amber-400 ml-0.5"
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
                placeholder={
                  spec.placeholder || t("launchBar.selectPlaceholder")
                }
                variant="pill"
                stopPropagation={true}
                disabled={disabled}
                triggerClassName={cn(
                  "h-full gap-1 text-[11px] max-w-[140px] min-w-0",
                  gateHighlight
                    ? "text-amber-700 dark:text-amber-300 font-semibold"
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
                "inline-flex items-center gap-1 h-6 px-2 rounded-md border text-[11px] transition-colors max-w-full min-w-0 focus-within:border-indigo-500/60 focus-within:ring-1 focus-within:ring-indigo-500/50",
                isHighlightedMissing
                  ? "ring-1 ring-amber-500/70 border-amber-500/60 bg-amber-500/10 dark:bg-amber-500/12"
                  : isMissing
                    ? "border-amber-500/45 dark:border-amber-400/45 bg-background/90 dark:bg-slate-900/80"
                    : "border-border/80 dark:border-slate-700/75 bg-background/90 dark:bg-slate-900/80 hover:border-indigo-500/45 dark:hover:border-indigo-400/50",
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
                    className="text-amber-600 dark:text-amber-400 ml-0.5"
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
            </div>
          );
        }

        // string & non-primary text
        const strVal = toDisplayString(values[key]);
        const placeholderText =
          spec.placeholder || t("launchBar.textPlaceholder");
        const isLongText = spec.type === "text";
        const charLen = Math.max(
          isLongText ? 12 : 6,
          Math.min(
            isLongText ? 26 : 20,
            (strVal || placeholderText).length + 1,
          ),
        );

        return (
          <div
            key={key}
            data-testid={`workflow-param-pill-${key}`}
            data-missing={isHighlightedMissing ? "true" : "false"}
            className={cn(
              "inline-flex items-center gap-1 h-6 px-2 rounded-md border text-[11px] transition-colors max-w-full min-w-0 focus-within:border-indigo-500/60 focus-within:ring-1 focus-within:ring-indigo-500/50",
              isHighlightedMissing
                ? "ring-1 ring-amber-500/70 border-amber-500/60 bg-amber-500/10 dark:bg-amber-500/12"
                : isMissing
                  ? "border-amber-500/45 dark:border-amber-400/45 bg-background/90 dark:bg-slate-900/80"
                  : "border-border/80 dark:border-slate-700/75 bg-background/90 dark:bg-slate-900/80 hover:border-indigo-500/45 dark:hover:border-indigo-400/50",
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
                  className="text-amber-600 dark:text-amber-400 ml-0.5"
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
          </div>
        );
      })}

      {showPresetOverride && onChangePresetOverride && (
        <div
          data-testid="workflow-param-preset-pill"
          className={cn(
            "inline-flex items-center gap-1 h-6 pl-2 pr-1.5 rounded-md border text-[11px] transition-colors max-w-full min-w-0 sm:ml-auto",
            activePresetOverride
              ? "border-violet-500/40 bg-violet-500/10 dark:bg-violet-500/15 text-violet-700 dark:text-violet-300 hover:border-violet-500/60"
              : "border-border/80 dark:border-slate-700/75 bg-background/90 dark:bg-slate-900/80 text-muted-foreground hover:border-violet-500/45",
            disabled && "opacity-50",
          )}
        >
          <Users
            className={cn(
              "h-3 w-3 shrink-0",
              activePresetOverride
                ? "text-violet-600 dark:text-violet-300"
                : "text-muted-foreground",
            )}
            aria-hidden="true"
          />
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
            stopPropagation={true}
            disabled={disabled}
            triggerClassName={cn(
              "h-full gap-1 text-[11px] max-w-[150px] min-w-0",
              activePresetOverride
                ? "text-violet-700 dark:text-violet-300 font-semibold"
                : "text-foreground/85 font-medium",
            )}
          />
        </div>
      )}
    </div>
    {preflight && (
      <WorkflowLaunchPreflightPanel preflight={preflight} disabled={disabled} />
    )}
    </>
  );
});

export default WorkflowLaunchBar;
