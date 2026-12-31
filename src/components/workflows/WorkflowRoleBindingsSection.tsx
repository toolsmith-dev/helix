import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Users,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  TeamPreset,
  WorkflowDefinition,
  WorkflowRoleBinding,
  WorkflowValidationDiagnostic,
} from "../../types";
import { cn } from "../../lib/utils";
import { findReasoningConfigOption } from "../../utils/workflowConfigOptions";
import WorkflowAgentModelFields from "./WorkflowAgentModelFields";
import { humanizeRoleLabel } from "./WorkflowEditorHelpers";
import {
  BINDING_SOURCE_KEYS,
  collectActorFieldDiagnostics,
  collectReferencedRoleKeys,
  diagnosticsForRoleBinding,
  displayModelName,
  explicitModelFromBinding,
  findModelConfigOption,
  findWorkflowRoleBindingKey,
  normalizeRoleKey,
  resolveRoleEffectiveBinding,
  withAgentBindingPatch,
  withModelAssignment,
  type AgentBindingPatch,
  type EffectiveAgentModelBinding,
} from "./workflowAgentBinding";
import type {
  CatalogProbeRequest,
  CatalogProbeView,
} from "./useWorkflowAgentCatalogs";
import { isModelConfigOptionKey } from "../../utils/workflowConfigOptions";

const UNAVAILABLE_CATALOG_PROBE = (
  _request: CatalogProbeRequest,
): CatalogProbeView => ({
  key: "unavailable",
  status: "unavailable",
  options: [],
  error: null,
  reason: "agent",
});
function ignoreCatalogProbeRetry(_request: CatalogProbeRequest): void {
  // no-op fallback when rendered without live catalog probing
}

export interface WorkflowRoleBindingsSectionProps {
  definition: WorkflowDefinition | null;
  diagnostics?: WorkflowValidationDiagnostic[];
  teamPresets?: TeamPreset[];
  agentConnections?: AgentConnection[];
  defaultAgentConnectionId?: string | null;
  bindingScope?: "repo" | "workspace";
  getCatalogProbe?: (request: CatalogProbeRequest) => CatalogProbeView;
  retryCatalogProbe?: (request: CatalogProbeRequest) => void;
  isReadOnly?: boolean;
  onUpdateRoleBinding?: (
    roleKey: string,
    binding: WorkflowRoleBinding | null,
  ) => void;
}

/**
 * Workflow-level role bindings accordion. Lives inside the Workflow Defaults
 * drawer in the editor (not the per-step inspector) so role defaults are
 * edited at the workflow scope where they apply.
 */
export function WorkflowRoleBindingsSection({
  definition,
  diagnostics = [],
  teamPresets,
  agentConnections = [],
  defaultAgentConnectionId = null,
  bindingScope = "workspace",
  getCatalogProbe = UNAVAILABLE_CATALOG_PROBE,
  retryCatalogProbe = ignoreCatalogProbeRetry,
  isReadOnly = false,
  onUpdateRoleBinding,
}: WorkflowRoleBindingsSectionProps) {
  const { t } = useTranslation("workflows");
  const [roleBindingsOpen, setRoleBindingsOpen] = useState(true);
  const [expandedRoleKey, setExpandedRoleKey] = useState<string | null>(null);
  const [optionDraftKey, setOptionDraftKey] = useState("");
  const [optionDraftValue, setOptionDraftValue] = useState("");

  const roleBindingEntries = useMemo(() => {
    if (!definition) return [];
    const entries: Array<{
      key: string;
      bindingKey: string | null;
      referenced: boolean;
    }> = [];
    const seen = new Set<string>();
    for (const roleKey of collectReferencedRoleKeys(definition)) {
      if (seen.has(roleKey)) continue;
      seen.add(roleKey);
      entries.push({
        key: roleKey,
        bindingKey: findWorkflowRoleBindingKey(definition.roles, roleKey),
        referenced: true,
      });
    }
    for (const rawKey of Object.keys(definition.roles ?? {})) {
      const normalized = normalizeRoleKey(rawKey);
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      entries.push({
        key: normalized,
        bindingKey: rawKey,
        referenced: false,
      });
    }
    return entries;
  }, [definition]);

  const currentRoleBinding = (roleKey: string): WorkflowRoleBinding => {
    const existingKey = findWorkflowRoleBindingKey(definition?.roles, roleKey);
    return existingKey && definition?.roles
      ? { ...definition.roles[existingKey] }
      : {};
  };

  const updateRoleBinding = (
    roleKey: string,
    updater: (current: WorkflowRoleBinding) => WorkflowRoleBinding | null,
  ) => {
    if (!onUpdateRoleBinding || isReadOnly) return;
    onUpdateRoleBinding(roleKey, updater(currentRoleBinding(roleKey)));
  };

  const handleRoleAgentChange = (
    roleKey: string,
    patch: AgentBindingPatch | null,
  ) => {
    updateRoleBinding(roleKey, (current) =>
      withAgentBindingPatch(current, patch),
    );
  };

  const handleRoleModelChange = (
    roleKey: string,
    value: string | null,
    modelOptionId?: string | null,
  ) => {
    updateRoleBinding(roleKey, (current) =>
      withModelAssignment(current, value, modelOptionId),
    );
  };

  const handleRoleOptionChange = (
    roleKey: string,
    optionKey: string,
    value: string,
  ) => {
    updateRoleBinding(roleKey, (current) => {
      const nextOptions = { ...(current.configOptions ?? {}) };
      if (value.trim()) nextOptions[optionKey] = value;
      else delete nextOptions[optionKey];
      const next: WorkflowRoleBinding = { ...current };
      if (Object.keys(nextOptions).length > 0) {
        next.configOptions = nextOptions;
      } else {
        delete next.configOptions;
      }
      return next;
    });
  };

  const handleRoleOptionAdd = (roleKey: string) => {
    const key = optionDraftKey.trim();
    const value = optionDraftValue.trim();
    if (!key || !value || isModelConfigOptionKey(key)) return;
    updateRoleBinding(roleKey, (current) => ({
      ...current,
      configOptions: { ...(current.configOptions ?? {}), [key]: value },
    }));
    setOptionDraftKey("");
    setOptionDraftValue("");
  };

  const handleRoleClear = (roleKey: string) => {
    if (!onUpdateRoleBinding || isReadOnly) return;
    onUpdateRoleBinding(roleKey, null);
    if (expandedRoleKey === roleKey) setExpandedRoleKey(null);
  };

  if (!definition || roleBindingEntries.length === 0) return null;

  const effectiveContext = {
    definition,
    teamPresets,
    agentConnections,
    defaultAgentConnectionId,
  };

  return (
    <section
      data-testid="workflow-role-bindings"
      aria-label={t("editor.inspector.roleBindingsTitle")}
      className="flex flex-col gap-1.5 rounded-xl border border-loop/30 bg-loop/[0.05] p-2.5"
    >
      <button
        type="button"
        data-testid="role-bindings-toggle"
        aria-expanded={roleBindingsOpen}
        onClick={() => setRoleBindingsOpen((open) => !open)}
        className="flex items-center justify-between gap-2 w-full text-left rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="inline-flex items-center gap-1.5 min-w-0">
          {roleBindingsOpen ? (
            <ChevronDown
              className="h-3 w-3 shrink-0 text-loop"
              aria-hidden="true"
            />
          ) : (
            <ChevronRight
              className="h-3 w-3 shrink-0 text-loop"
              aria-hidden="true"
            />
          )}
          <Users className="h-3 w-3 shrink-0 text-loop" aria-hidden="true" />
          <span className="text-[11px] font-bold uppercase tracking-[0.055em] text-loop truncate">
            {t("editor.inspector.roleBindingsTitle")}
          </span>
        </span>
        <span className="inline-flex items-center rounded-full border border-loop/35 bg-loop/10 px-1.5 py-0.5 text-[9.5px] font-semibold text-loop shrink-0">
          {t("editor.inspector.roleBindingsCount", {
            count: roleBindingEntries.length,
          })}
        </span>
      </button>

      {roleBindingsOpen && (
        <>
          <p className="text-[10px] text-muted-foreground leading-snug">
            {t("editor.inspector.roleBindingsSubtitle")}
          </p>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-1.5">
            {roleBindingEntries.map((entry) => {
              const binding =
                entry.bindingKey && definition.roles
                  ? definition.roles[entry.bindingKey]
                  : undefined;
              const rolePathKey = entry.bindingKey ?? entry.key;
              const rolePath = `roles.${rolePathKey}`;
              const roleDiagnostics = diagnosticsForRoleBinding(
                diagnostics,
                rolePathKey,
              );
              const roleEffective = resolveRoleEffectiveBinding(
                effectiveContext,
                entry.key,
              );
              const roleInheritedAgent = resolveRoleEffectiveBinding(
                effectiveContext,
                entry.key,
                { ignoreAgent: true, ignoreModel: true },
              );
              const roleInheritedModel = resolveRoleEffectiveBinding(
                effectiveContext,
                entry.key,
                { ignoreModel: true },
              );
              const roleProbe = getCatalogProbe({
                agentConnectionId: roleEffective.agentConnectionId,
              });
              const roleModelOption =
                roleProbe.status === "ready"
                  ? findModelConfigOption(roleProbe.options)
                  : null;
              const roleReasoningOption =
                roleProbe.status === "ready"
                  ? findReasoningConfigOption(roleProbe.options, roleModelOption)
                  : null;
              const roleFieldDiagnostics = collectActorFieldDiagnostics(
                diagnostics,
                rolePath,
                undefined,
                roleModelOption?.id,
              );
              const roleAgentLabel =
                roleEffective.agentName ??
                roleEffective.agentConnectionId ??
                t("editor.inspector.effectiveDefaultAgent");
              const roleModelLabel = roleEffective.model
                ? (displayModelName(
                    roleEffective.model,
                    roleModelOption,
                  ) ?? roleEffective.model)
                : t("editor.inspector.effectiveRuntimeDefault");
              const roleSafeId = entry.key.replace(/[^a-zA-Z0-9_-]/g, "_");
              const isExpanded = expandedRoleKey === entry.key;
              const hasBinding = Boolean(binding);
              const extraOptions = Object.entries(
                binding?.configOptions ?? {},
              ).filter(
                ([key]) =>
                  !isModelConfigOptionKey(key, roleModelOption?.id) &&
                  !(
                    roleReasoningOption &&
                    key.trim() === roleReasoningOption.id.trim()
                  ),
              );
              const otherRoleDiagnostics = roleDiagnostics.filter(
                (diagnostic) =>
                  diagnostic.path !== `${rolePath}.agentConnectionId` &&
                  diagnostic.path !== `${rolePath}.agentKind` &&
                  diagnostic.path !== `${rolePath}.agentName` &&
                  diagnostic.path !== `${rolePath}.model` &&
                  !diagnostic.path.startsWith(`${rolePath}.configOptions.`),
              );

              return (
                <div
                  key={entry.key}
                  data-testid={`role-binding-row-${roleSafeId}`}
                  className="rounded-lg border border-border/70 bg-card/70 overflow-hidden min-w-0"
                >
                  <div className="flex items-center gap-1 px-2 py-1.5 min-w-0">
                    <button
                      type="button"
                      data-testid={`role-binding-expand-${roleSafeId}`}
                      aria-expanded={isExpanded}
                      aria-label={t("editor.inspector.roleBindingExpandAria", {
                        role: humanizeRoleLabel(entry.key),
                      })}
                      onClick={() => {
                        setExpandedRoleKey(isExpanded ? null : entry.key);
                        setOptionDraftKey("");
                        setOptionDraftValue("");
                      }}
                      className="min-w-0 flex-1 inline-flex items-center gap-1.5 text-left rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {isExpanded ? (
                        <ChevronDown
                          className="h-3 w-3 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      ) : (
                        <ChevronRight
                          className="h-3 w-3 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      )}
                      <span className="text-[11.5px] font-semibold text-foreground truncate">
                        {humanizeRoleLabel(entry.key)}
                      </span>
                      {hasBinding && (
                        <span className="inline-flex items-center rounded border border-success/35 bg-success/10 px-1 py-0.5 text-[9px] font-semibold text-success shrink-0">
                          {t("editor.inspector.roleBindingConfigured")}
                        </span>
                      )}
                      {roleDiagnostics.length > 0 && (
                        <span
                          data-testid={`role-binding-diagnostic-count-${roleSafeId}`}
                          className="inline-flex items-center gap-0.5 rounded-full border border-warning/40 bg-warning/10 px-1 py-0.5 text-[9px] font-bold text-warning shrink-0"
                        >
                          <AlertTriangle
                            className="h-2.5 w-2.5"
                            aria-hidden="true"
                          />
                          {roleDiagnostics.length}
                        </span>
                      )}
                    </button>
                    {hasBinding && !isReadOnly && onUpdateRoleBinding && (
                      <button
                        type="button"
                        data-testid={`role-binding-clear-${roleSafeId}`}
                        aria-label={t("editor.inspector.roleBindingClearAria", {
                          role: humanizeRoleLabel(entry.key),
                        })}
                        title={t("editor.inspector.roleBindingClearAria", {
                          role: humanizeRoleLabel(entry.key),
                        })}
                        onClick={() => handleRoleClear(entry.key)}
                        className="inline-flex items-center gap-1 h-5 px-1.5 rounded border border-danger/35 bg-danger/10 hover:bg-danger/20 text-danger text-[9.5px] font-semibold shrink-0"
                      >
                        <X className="h-2.5 w-2.5" aria-hidden="true" />
                        {t("editor.inspector.roleBindingClear")}
                      </button>
                    )}
                  </div>

                  {isExpanded && (
                    <div className="px-2 pb-2 pt-1.5 border-t border-border/60 flex flex-col gap-2">
                      <div
                        data-testid={`role-binding-effective-${roleSafeId}`}
                        className="flex flex-wrap items-center gap-1.5 text-[10.5px] min-w-0"
                      >
                        <span className="text-muted-foreground">
                          {t("editor.inspector.roleBindingEffective", {
                            agent: roleAgentLabel,
                            model: roleModelLabel,
                          })}
                        </span>
                        <span
                          data-testid={`role-binding-effective-agent-source-${roleSafeId}`}
                          data-source={roleEffective.agentSource}
                          className="inline-flex items-center rounded-full border border-info/35 bg-info/10 px-1.5 py-0.5 text-[9px] font-semibold text-info"
                        >
                          {t(
                            BINDING_SOURCE_KEYS[
                              roleEffective.agentSource
                            ] as never,
                          )}
                        </span>
                        <span
                          data-testid={`role-binding-effective-model-source-${roleSafeId}`}
                          data-source={roleEffective.modelSource}
                          className="inline-flex items-center rounded-full border border-success/35 bg-success/10 px-1.5 py-0.5 text-[9px] font-semibold text-success"
                        >
                          {t(
                            BINDING_SOURCE_KEYS[
                              roleEffective.modelSource
                            ] as never,
                          )}
                        </span>
                      </div>

                      {otherRoleDiagnostics.length > 0 && (
                        <div
                          data-testid={`role-binding-other-diagnostics-${roleSafeId}`}
                          className="flex flex-col gap-1"
                        >
                          {otherRoleDiagnostics.map((diagnostic, idx) => (
                            <div
                              key={`${diagnostic.path}-${diagnostic.code}-${idx}`}
                              data-severity={diagnostic.severity}
                              className={cn(
                                "flex items-start gap-1.5 rounded-md border px-2 py-1 text-[10px] leading-snug",
                                diagnostic.severity === "error"
                                  ? "border-danger/35 bg-danger/10 text-danger"
                                  : "border-warning/35 bg-warning/10 text-warning",
                              )}
                            >
                              {diagnostic.severity === "error" ? (
                                <AlertCircle
                                  className="h-3 w-3 mt-0.5 shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <AlertTriangle
                                  className="h-3 w-3 mt-0.5 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="min-w-0 break-words">
                                {diagnostic.message}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      <WorkflowAgentModelFields
                        idPrefix={`role-binding-${roleSafeId}`}
                        actorKey={`role:${entry.key}`}
                        resetKey={`${definition.id}:${definition.version}:roles`}
                        agentConnections={agentConnections}
                        explicitAgentConnectionId={
                          binding?.agentConnectionId ?? null
                        }
                        explicitAgentKind={binding?.agentKind ?? null}
                        explicitAgentName={binding?.agentName ?? null}
                        bindingScope={bindingScope}
                        explicitModel={explicitModelFromBinding(
                          binding,
                          roleModelOption?.id,
                        )}
                        explicitConfigOptions={binding?.configOptions ?? null}
                        targetNodeId={null}
                        effectiveBinding={
                          roleEffective as EffectiveAgentModelBinding
                        }
                        inheritedAgentName={
                          roleInheritedAgent.agentName ??
                          roleInheritedAgent.agentConnectionId ??
                          null
                        }
                        inheritedAgentSource={roleInheritedAgent.agentSource}
                        inheritedModelBinding={roleInheritedModel}
                        getCatalogProbe={getCatalogProbe}
                        retryCatalogProbe={retryCatalogProbe}
                        onChangeAgent={(value) =>
                          handleRoleAgentChange(entry.key, value)
                        }
                        onChangeModel={(value) =>
                          handleRoleModelChange(
                            entry.key,
                            value,
                            roleModelOption?.id,
                          )
                        }
                        onChangeConfigOption={(configId, value) =>
                          handleRoleOptionChange(entry.key, configId, value)
                        }
                        diagnostics={roleFieldDiagnostics}
                        isReadOnly={isReadOnly || !onUpdateRoleBinding}
                        compact
                        stacked
                      />

                      <div className="flex flex-col gap-1">
                        <span className="text-[10px] font-bold uppercase tracking-[0.055em] text-muted-foreground">
                          {t("editor.inspector.roleBindingConfigOptions")}
                        </span>
                        {extraOptions.length === 0 && (
                          <div className="text-[10px] text-muted-foreground">
                            {t("editor.inspector.roleBindingNoOptions")}
                          </div>
                        )}
                        {extraOptions.map(([optionKey, optionValue]) => (
                          <div
                            key={optionKey}
                            className="flex items-center gap-1 min-w-0"
                          >
                            <span
                              className="font-mono text-[10px] text-foreground/80 truncate w-[72px] shrink-0"
                              title={optionKey}
                            >
                              {optionKey}
                            </span>
                            <input
                              type="text"
                              data-testid={`role-binding-option-value-${roleSafeId}-${optionKey}`}
                              aria-label={t(
                                "editor.inspector.roleBindingOptionValueAria",
                                { key: optionKey },
                              )}
                              value={optionValue}
                              disabled={isReadOnly || !onUpdateRoleBinding}
                              onChange={(e) =>
                                handleRoleOptionChange(
                                  entry.key,
                                  optionKey,
                                  e.target.value,
                                )
                              }
                              className="flex-1 min-w-0 h-6 px-1.5 rounded border border-input bg-background text-[10.5px] font-mono text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-60"
                            />
                            {!isReadOnly && onUpdateRoleBinding && (
                              <button
                                type="button"
                                data-testid={`role-binding-option-remove-${roleSafeId}-${optionKey}`}
                                aria-label={t(
                                  "editor.inspector.roleBindingRemoveOptionAria",
                                  { key: optionKey },
                                )}
                                onClick={() =>
                                  handleRoleOptionChange(entry.key, optionKey, "")
                                }
                                className="h-6 w-6 inline-flex items-center justify-center rounded hover:bg-accent text-muted-foreground hover:text-danger shrink-0"
                              >
                                <X
                                  className="h-2.5 w-2.5"
                                  aria-hidden="true"
                                />
                              </button>
                            )}
                          </div>
                        ))}

                        {!isReadOnly && onUpdateRoleBinding && (
                          <div className="flex items-center gap-1 min-w-0">
                            <input
                              type="text"
                              data-testid={`role-binding-option-key-input-${roleSafeId}`}
                              aria-label={t(
                                "editor.inspector.roleBindingOptionKey",
                              )}
                              placeholder={t(
                                "editor.inspector.roleBindingOptionKeyPlaceholder",
                              )}
                              value={optionDraftKey}
                              onChange={(e) => setOptionDraftKey(e.target.value)}
                              className="w-[86px] shrink-0 h-6 px-1.5 rounded border border-input bg-background text-[10.5px] font-mono text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                            />
                            <input
                              type="text"
                              data-testid={`role-binding-option-value-input-${roleSafeId}`}
                              aria-label={t(
                                "editor.inspector.roleBindingOptionValue",
                              )}
                              placeholder={t(
                                "editor.inspector.roleBindingOptionValuePlaceholder",
                              )}
                              value={optionDraftValue}
                              onChange={(e) =>
                                setOptionDraftValue(e.target.value)
                              }
                              className="flex-1 min-w-0 h-6 px-1.5 rounded border border-input bg-background text-[10.5px] font-mono text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                            />
                            <button
                              type="button"
                              data-testid={`role-binding-option-add-${roleSafeId}`}
                              disabled={
                                !optionDraftKey.trim() ||
                                !optionDraftValue.trim() ||
                                isModelConfigOptionKey(
                                  optionDraftKey.trim(),
                                  roleModelOption?.id,
                                )
                              }
                              onClick={() => handleRoleOptionAdd(entry.key)}
                              className="h-6 px-2 rounded bg-primary text-primary-foreground text-[10px] font-semibold disabled:opacity-40 shrink-0"
                            >
                              {t("editor.inspector.roleBindingAddOption")}
                            </button>
                          </div>
                        )}

                        {roleFieldDiagnostics.config.length > 0 && (
                          <div
                            data-testid={`role-binding-config-diagnostics-${roleSafeId}`}
                            className="flex flex-col gap-1"
                          >
                            {roleFieldDiagnostics.config.map(
                              (diagnostic, idx) => (
                                <div
                                  key={`${diagnostic.path}-${diagnostic.code}-${idx}`}
                                  data-severity={diagnostic.severity}
                                  className={cn(
                                    "flex items-start gap-1.5 rounded-md border px-2 py-1 text-[10px] leading-snug",
                                    diagnostic.severity === "error"
                                      ? "border-danger/35 bg-danger/10 text-danger"
                                      : "border-warning/35 bg-warning/10 text-warning",
                                  )}
                                >
                                  {diagnostic.severity === "error" ? (
                                    <AlertCircle
                                      className="h-3 w-3 mt-0.5 shrink-0"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <AlertTriangle
                                      className="h-3 w-3 mt-0.5 shrink-0"
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span className="min-w-0 break-words">
                                    {diagnostic.message}
                                  </span>
                                </div>
                              ),
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}

export default WorkflowRoleBindingsSection;
