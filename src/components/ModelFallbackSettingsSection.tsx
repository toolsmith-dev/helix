import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  ArrowDown,
  ArrowUp,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import * as api from "../api";
import type { AppSettings, FallbackTarget } from "../settings";
import type { AgentConnection, SessionConfigOption } from "../types";
import { Button } from "./ui/button";
import SearchableConfigSelect, {
  type SelectChoice,
} from "./SearchableConfigSelect";
import { cn } from "../lib/utils";

interface ModelFallbackSettingsSectionProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  agents?: AgentConnection[];
}

function findModelOption(
  options: SessionConfigOption[],
): SessionConfigOption | undefined {
  return options.find(
    (o) =>
      o.category?.toLowerCase() === "model" ||
      o.id.toLowerCase() === "model",
  );
}

export default function ModelFallbackSettingsSection({
  settings,
  onUpdateSettings,
  agents: agentsProp,
}: ModelFallbackSettingsSectionProps) {
  const { t } = useTranslation(["settings", "common"]);
  const [loadedAgents, setLoadedAgents] = useState<AgentConnection[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const agents = agentsProp ?? loadedAgents;
  const agentListKnown = agentsProp !== undefined || agentsLoaded;

  useEffect(() => {
    if (agentsProp !== undefined) return;
    let active = true;
    api
      .listAgentConnections()
      .then((list) => {
        if (active && Array.isArray(list)) setLoadedAgents(list);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setAgentsLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [agentsProp]);

  const [modalOpen, setModalOpen] = useState(false);
  // Source/chain-owner agent: sessions running on this agent use the chain below.
  const [sourceAgentId, setSourceAgentId] = useState<string>("");
  // Target agent: agent connection a session switches to when fallback fires.
  const [targetAgentId, setTargetAgentId] = useState<string>("");
  const [targetModelId, setTargetModelId] = useState<string>("");
  const [autoEnabledNotice, setAutoEnabledNotice] = useState(false);
  const [probedCatalogs, setProbedCatalogs] = useState<
    Record<string, SelectChoice[]>
  >({});
  const [probingAgentId, setProbingAgentId] = useState<string | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  const agentMap = useMemo(() => {
    const map = new Map<string, AgentConnection>();
    for (const agent of agents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [agents]);

  const agentChoices: SelectChoice[] = useMemo(
    () =>
      agents.map((a) => ({
        value: a.id,
        name: a.name,
        description: a.transport,
      })),
    [agents],
  );

  const unknownAgentLabel = (id: string) =>
    t("settings:chat.modelFallback.unknownAgent", { id });

  const probeModelsForAgent = async (agentId: string) => {
    if (!agentId) return;
    setProbingAgentId(agentId);
    setProbeError(null);
    try {
      const options = await api.probeAgentConfigOptions(agentId);
      const modelOpt = findModelOption(options);
      const choices: SelectChoice[] = (modelOpt?.options ?? []).map((opt) => ({
        value: opt.value,
        name: opt.name || opt.value,
        description: opt.description ?? undefined,
        group: opt.group ?? undefined,
      }));
      setProbedCatalogs((prev) => ({ ...prev, [agentId]: choices }));
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbingAgentId((cur) => (cur === agentId ? null : cur));
    }
  };

  // Probe the catalog for the selected TARGET agent (not the source).
  useEffect(() => {
    if (!modalOpen || !targetAgentId) return;
    if (!probedCatalogs[targetAgentId]) {
      void probeModelsForAgent(targetAgentId);
    }
  }, [modalOpen, targetAgentId]);

  const openAddModal = (preselectedSourceAgentId?: string) => {
    const initialSource = preselectedSourceAgentId || agents[0]?.id || "";
    setSourceAgentId(initialSource);
    setTargetAgentId(initialSource);
    setTargetModelId("");
    setProbeError(null);
    setModalOpen(true);
  };

  const closeModal = () => {
    setModalOpen(false);
    setTargetModelId("");
    setProbeError(null);
  };

  const handleSourceChange = (nextSourceId: string) => {
    const previousSource = sourceAgentId;
    setSourceAgentId(nextSourceId);
    // Keep target synced with source until the user picks a different target.
    setTargetAgentId((prev) =>
      !prev || prev === previousSource ? nextSourceId : prev,
    );
    setTargetModelId("");
    setProbeError(null);
  };

  const handleTargetChange = (nextTargetId: string) => {
    setTargetAgentId(nextTargetId);
    setTargetModelId("");
    setProbeError(null);
  };

  const configuredEntries = useMemo(() => {
    return Object.entries(settings.agentFallbackModels).filter(
      ([, targets]) => targets.length > 0,
    );
  }, [settings.agentFallbackModels]);

  const anyTriggerEnabled =
    settings.autoFallbackOnCredits ||
    settings.autoFallbackOnRateLimit ||
    settings.autoFallbackOnProviderUnavailable ||
    settings.autoFallbackOnAuth;

  const chainStatus = (
    source: string,
  ): { active: boolean; inertReason: string | null } => {
    if (!settings.autoFallbackEnabled) {
      return {
        active: false,
        inertReason: t("settings:chat.modelFallback.inertReasonFallbackOff"),
      };
    }
    if (!anyTriggerEnabled) {
      return {
        active: false,
        inertReason: t("settings:chat.modelFallback.inertReasonNoTriggers"),
      };
    }
    if (agentListKnown && !agentMap.has(source)) {
      return {
        active: false,
        inertReason: t(
          "settings:chat.modelFallback.inertReasonAgentUnavailable",
        ),
      };
    }
    return { active: true, inertReason: null };
  };

  const updateChain = (source: string, nextTargets: FallbackTarget[]) => {
    const nextMap: Record<string, FallbackTarget[]> = {
      ...settings.agentFallbackModels,
    };
    if (nextTargets.length === 0) {
      delete nextMap[source];
    } else {
      nextMap[source] = nextTargets;
    }
    onUpdateSettings({ agentFallbackModels: nextMap });
  };

  const handleAddModel = () => {
    const cleanSource = sourceAgentId.trim();
    const cleanTarget = (targetAgentId.trim() || cleanSource).trim();
    const cleanModel = targetModelId.trim();
    if (!cleanSource || !cleanTarget || !cleanModel) return;
    const existing = settings.agentFallbackModels[cleanSource] ?? [];
    const alreadyConfigured = existing.some(
      (target) =>
        target.agentConnectionId === cleanTarget &&
        target.modelId === cleanModel,
    );
    if (!alreadyConfigured) {
      const nextMap: Record<string, FallbackTarget[]> = {
        ...settings.agentFallbackModels,
        [cleanSource]: [
          ...existing,
          { agentConnectionId: cleanTarget, modelId: cleanModel },
        ],
      };
      const patch: Partial<AppSettings> = {
        agentFallbackModels: nextMap,
      };
      if (!settings.autoFallbackEnabled) {
        // Auto-enable in the same update so the chain is immediately usable.
        patch.autoFallbackEnabled = true;
        setAutoEnabledNotice(true);
      }
      onUpdateSettings(patch);
    }
    closeModal();
  };

  const handleMove = (source: string, index: number, delta: -1 | 1) => {
    const existing = settings.agentFallbackModels[source] ?? [];
    const target = index + delta;
    if (target < 0 || target >= existing.length) return;
    const next = [...existing];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    updateChain(source, next);
  };

  const handleRemove = (source: string, target: FallbackTarget) => {
    const existing = settings.agentFallbackModels[source] ?? [];
    updateChain(
      source,
      existing.filter(
        (entry) =>
          entry.agentConnectionId !== target.agentConnectionId ||
          entry.modelId !== target.modelId,
      ),
    );
  };

  const existingForModal = useMemo(
    () =>
      new Set(
        (settings.agentFallbackModels[sourceAgentId] ?? [])
          .filter(
            (target) => target.agentConnectionId === targetAgentId,
          )
          .map((target) => target.modelId),
      ),
    [settings.agentFallbackModels, sourceAgentId, targetAgentId],
  );

  const availableModelChoices: SelectChoice[] = useMemo(() => {
    const choices = probedCatalogs[targetAgentId] ?? [];
    return choices.map((c) => ({
      ...c,
      disabled: existingForModal.has(c.value),
    }));
  }, [probedCatalogs, targetAgentId, existingForModal]);

  const triggers: Array<{
    key:
      | "autoFallbackOnCredits"
      | "autoFallbackOnRateLimit"
      | "autoFallbackOnProviderUnavailable"
      | "autoFallbackOnAuth";
    id: string;
    label: string;
  }> = [
    {
      key: "autoFallbackOnCredits",
      id: "setting-auto-fallback-credits",
      label: t("settings:chat.modelFallback.triggers.credits"),
    },
    {
      key: "autoFallbackOnRateLimit",
      id: "setting-auto-fallback-rate-limit",
      label: t("settings:chat.modelFallback.triggers.rateLimit"),
    },
    {
      key: "autoFallbackOnProviderUnavailable",
      id: "setting-auto-fallback-provider-unavailable",
      label: t("settings:chat.modelFallback.triggers.providerUnavailable"),
    },
    {
      key: "autoFallbackOnAuth",
      id: "setting-auto-fallback-auth",
      label: t("settings:chat.modelFallback.triggers.auth"),
    },
  ];

  return (
    <div
      id="setting-model-fallback"
      data-setting-id="setting-model-fallback"
      data-testid="model-fallback-settings-section"
      className="pt-3 space-y-3 border-t border-border/60"
    >
      <div>
        <h3 className="text-sm font-semibold flex items-center gap-1.5">
          <ShieldAlert className="h-4 w-4 text-primary" />
          {t("settings:chat.modelFallback.title")}
        </h3>
        <p className="text-xs text-muted-foreground">
          {t("settings:chat.modelFallback.description")}
        </p>
      </div>

      {/* Main opt-in toggle */}
      <div className="flex items-start justify-between gap-4 py-2 border-t border-border/60">
        <div className="min-w-0 space-y-0.5">
          <label
            htmlFor="setting-auto-fallback-enabled"
            className="text-sm font-medium text-foreground block cursor-pointer"
          >
            {t("settings:chat.modelFallback.enableLabel")}
          </label>
          <p className="text-xs text-muted-foreground">
            {t("settings:chat.modelFallback.enableDescription")}
          </p>
        </div>
        <button
          id="setting-auto-fallback-enabled"
          data-testid="setting-auto-fallback-enabled"
          type="button"
          role="switch"
          aria-checked={settings.autoFallbackEnabled}
          aria-label={t("settings:chat.modelFallback.enableLabel")}
          onClick={() => {
            const nextEnabled = !settings.autoFallbackEnabled;
            if (!nextEnabled) setAutoEnabledNotice(false);
            onUpdateSettings({ autoFallbackEnabled: nextEnabled });
          }}
          className={cn(
            "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2",
            settings.autoFallbackEnabled ? "bg-primary" : "bg-muted",
          )}
        >
          <span
            className={cn(
              "pointer-events-none block h-4 w-4 rounded-full bg-background shadow-sm transition-transform",
              settings.autoFallbackEnabled ? "translate-x-4" : "translate-x-0",
            )}
          />
        </button>
      </div>

      {autoEnabledNotice && (
        <div
          role="status"
          data-testid="fallback-auto-enabled-notice"
          className="flex items-start justify-between gap-2 rounded-md border border-primary/30 bg-primary/10 px-2.5 py-1.5 text-[11px] text-foreground"
        >
          <span>{t("settings:chat.modelFallback.autoEnabledNotice")}</span>
          <button
            type="button"
            onClick={() => setAutoEnabledNotice(false)}
            aria-label={t("settings:chat.modelFallback.autoEnabledNoticeDismiss")}
            className="shrink-0 p-0.5 rounded text-muted-foreground hover:text-foreground hover:bg-muted/60 cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Trigger categories */}
      <div
        className={cn(
          "space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3",
          !settings.autoFallbackEnabled && "opacity-60",
        )}
      >
        <div className="text-xs font-medium text-foreground">
          {t("settings:chat.modelFallback.triggersTitle")}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {triggers.map((tr) => (
            <label
              key={tr.key}
              htmlFor={tr.id}
              className="flex items-center gap-2 text-xs text-foreground cursor-pointer select-none"
            >
              <input
                id={tr.id}
                data-testid={tr.id}
                type="checkbox"
                checked={settings[tr.key]}
                disabled={!settings.autoFallbackEnabled}
                onChange={(e) =>
                  onUpdateSettings({ [tr.key]: e.target.checked })
                }
                className="h-3.5 w-3.5 rounded border-input accent-primary cursor-pointer disabled:cursor-not-allowed"
              />
              <span>{tr.label}</span>
            </label>
          ))}
        </div>
      </div>

      {/* Per-source-agent ordered fallback chains (targets may use different agents) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-xs font-medium text-foreground">
              {t("settings:chat.modelFallback.chainsTitle")}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {t("settings:chat.modelFallback.chainsDescription")}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="add-fallback-model-btn"
            disabled={agents.length === 0}
            onClick={() => openAddModal()}
          >
            <Plus className="h-3.5 w-3.5 mr-1" />
            {t("settings:chat.modelFallback.addButton")}
          </Button>
        </div>

        {configuredEntries.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
            {t("settings:chat.modelFallback.emptyChains")}
          </div>
        ) : (
          <div className="space-y-2">
            {configuredEntries.map(([sourceId, targets]) => {
              const sourceAgent = agentMap.get(sourceId);
              const sourceLabel =
                sourceAgent?.name ?? unknownAgentLabel(sourceId);
              const status = chainStatus(sourceId);
              const missingAgentIds = Array.from(
                new Set(
                  targets
                    .filter(
                      (target) =>
                        agentListKnown &&
                        !agentMap.has(target.agentConnectionId),
                    )
                    .map((target) => target.agentConnectionId),
                ),
              );
              return (
                <div
                  key={sourceId}
                  data-testid={`fallback-chain-${sourceId}`}
                  className="rounded-lg border border-border/70 bg-background/60 p-2.5 space-y-2"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="text-xs font-semibold text-foreground break-words">
                        {t("settings:chat.modelFallback.chainHeading", {
                          agent: sourceLabel,
                        })}
                      </div>
                      <span
                        data-testid={`fallback-chain-status-${sourceId}`}
                        title={
                          status.active
                            ? t("settings:chat.modelFallback.statusActive")
                            : status.inertReason ?? undefined
                        }
                        className={cn(
                          "inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                          status.active
                            ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                            : "border-border bg-muted/40 text-muted-foreground",
                        )}
                      >
                        {status.active
                          ? t("settings:chat.modelFallback.statusActive")
                          : t("settings:chat.modelFallback.statusInertWithReason", {
                              reason: status.inertReason ?? "",
                            })}
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid={`fallback-chain-add-${sourceId}`}
                      onClick={() => openAddModal(sourceId)}
                    >
                      <Plus className="h-3 w-3 mr-1" />
                      {t("settings:chat.modelFallback.addModelShort")}
                    </Button>
                  </div>

                  {missingAgentIds.length > 0 && (
                    <p
                      data-testid={`fallback-chain-missing-target-${sourceId}`}
                      className="flex items-start gap-1 text-[11px] text-amber-600 dark:text-amber-400"
                    >
                      <ShieldAlert className="h-3 w-3 mt-0.5 shrink-0" />
                      <span>
                        {t("settings:chat.modelFallback.missingTargetWarning", {
                          agents: missingAgentIds.join(", "),
                        })}
                      </span>
                    </p>
                  )}

                  <ol className="space-y-1">
                    {targets.map((target, index) => {
                      const targetAgent = agentMap.get(target.agentConnectionId);
                      const targetAgentLabel =
                        targetAgent?.name ??
                        unknownAgentLabel(target.agentConnectionId);
                      const targetAgentMissing =
                        agentListKnown && !targetAgent;
                      return (
                        <li
                          key={`${target.agentConnectionId}::${target.modelId}`}
                          data-testid={`fallback-target-${sourceId}-${index}`}
                          className="flex items-center justify-between gap-2 rounded-md border border-border/50 bg-muted/30 px-2.5 py-1.5 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[10px] font-semibold text-primary">
                              {index + 1}
                            </span>
                            <span
                              data-testid={`fallback-target-agent-${sourceId}-${index}`}
                              className={cn(
                                "min-w-0 truncate text-[11px]",
                                targetAgentMissing
                                  ? "text-amber-600 dark:text-amber-400"
                                  : "text-foreground",
                              )}
                            >
                              {targetAgentLabel}
                            </span>
                            <span className="shrink-0 text-muted-foreground">
                              /
                            </span>
                            <span className="font-mono text-[11px] text-foreground truncate">
                              {target.modelId}
                            </span>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              disabled={index === 0}
                              aria-label={t(
                                "settings:chat.modelFallback.moveUpAria",
                              )}
                              onClick={() =>
                                handleMove(sourceId, index, -1)
                              }
                              className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={index === targets.length - 1}
                              aria-label={t(
                                "settings:chat.modelFallback.moveDownAria",
                              )}
                              onClick={() => handleMove(sourceId, index, 1)}
                              className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                            >
                              <ArrowDown className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              aria-label={t(
                                "settings:chat.modelFallback.removeAria",
                              )}
                              onClick={() => handleRemove(sourceId, target)}
                              className="p-1 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10 cursor-pointer"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Dedicated Add Fallback Target modal (portaled at z-[70] so SearchableConfigSelect z-[100] renders above) */}
      {modalOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
            onClick={(e) => {
              if (e.target === e.currentTarget) closeModal();
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={t("settings:chat.modelFallback.modalTitle")}
              data-testid="add-fallback-model-modal"
              className="w-full max-w-md rounded-xl border border-border bg-card shadow-xl p-4 space-y-4"
            >
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-sm font-semibold text-foreground">
                  {t("settings:chat.modelFallback.modalTitle")}
                </h4>
                <button
                  type="button"
                  onClick={closeModal}
                  aria-label={t("common:actions.close")}
                  className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="space-y-3">
                <div className="space-y-1">
                  <label className="block text-xs font-medium text-foreground">
                    {t("settings:chat.modelFallback.sourceAgentLabel")}
                  </label>
                  <SearchableConfigSelect
                    dataTestId="fallback-modal-source-agent-select"
                    ariaLabel={t(
                      "settings:chat.modelFallback.sourceAgentLabel",
                    )}
                    optionName={t(
                      "settings:chat.modelFallback.sourceAgentLabel",
                    )}
                    choices={agentChoices}
                    value={sourceAgentId}
                    onChange={handleSourceChange}
                    variant="form"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    {t("settings:chat.modelFallback.sourceAgentHint")}
                  </p>
                </div>

                <div className="space-y-1">
                  <label className="block text-xs font-medium text-foreground">
                    {t("settings:chat.modelFallback.targetAgentLabel")}
                  </label>
                  <SearchableConfigSelect
                    dataTestId="fallback-modal-agent-select"
                    ariaLabel={t(
                      "settings:chat.modelFallback.targetAgentLabel",
                    )}
                    optionName={t(
                      "settings:chat.modelFallback.targetAgentLabel",
                    )}
                    choices={agentChoices}
                    value={targetAgentId}
                    onChange={handleTargetChange}
                    variant="form"
                  />
                  <p className="text-[11px] text-muted-foreground">
                    {t("settings:chat.modelFallback.targetAgentHint", {
                      agent:
                        agentMap.get(sourceAgentId)?.name ??
                        unknownAgentLabel(sourceAgentId),
                    })}
                  </p>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-xs font-medium text-foreground">
                      {t("settings:chat.modelFallback.targetModelLabel")}
                    </label>
                    {targetAgentId && (
                      <button
                        type="button"
                        onClick={() =>
                          void probeModelsForAgent(targetAgentId)
                        }
                        disabled={probingAgentId === targetAgentId}
                        className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer disabled:opacity-50"
                      >
                        {probingAgentId === targetAgentId ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3 w-3" />
                        )}
                        {t("settings:chat.modelFallback.refreshModels")}
                      </button>
                    )}
                  </div>

                  {availableModelChoices.length > 0 ? (
                    <SearchableConfigSelect
                      dataTestId="fallback-modal-model-select"
                      ariaLabel={t(
                        "settings:chat.modelFallback.targetModelLabel",
                      )}
                      optionName={t(
                        "settings:chat.modelFallback.targetModelLabel",
                      )}
                      choices={availableModelChoices}
                      value={targetModelId}
                      onChange={setTargetModelId}
                      placeholder={t(
                        "settings:chat.modelFallback.modelPlaceholder",
                      )}
                      alwaysShowSearch
                      variant="form"
                    />
                  ) : (
                    <input
                      type="text"
                      data-testid="fallback-modal-model-input"
                      value={targetModelId}
                      onChange={(e) => setTargetModelId(e.target.value)}
                      placeholder={t(
                        "settings:chat.modelFallback.modelInputPlaceholder",
                      )}
                      className="w-full h-9 px-2.5 rounded-md border border-input bg-background text-xs focus:outline-none focus:ring-2 focus:ring-ring"
                    />
                  )}

                  {probeError && (
                    <p className="text-[11px] text-amber-500">
                      {t("settings:chat.modelFallback.probeWarning", {
                        error: probeError,
                      })}
                    </p>
                  )}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-border/60">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={closeModal}
                >
                  {t("common:actions.cancel")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="fallback-modal-save-btn"
                  disabled={
                    !sourceAgentId.trim() ||
                    !(targetAgentId.trim() || sourceAgentId.trim()) ||
                    !targetModelId.trim()
                  }
                  onClick={handleAddModel}
                >
                  {t("settings:chat.modelFallback.saveButton")}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
