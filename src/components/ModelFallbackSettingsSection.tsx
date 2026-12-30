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
  const agents = agentsProp ?? loadedAgents;

  useEffect(() => {
    if (agentsProp !== undefined) return;
    let active = true;
    api
      .listAgentConnections()
      .then((list) => {
        if (active && Array.isArray(list)) setLoadedAgents(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [agentsProp]);
  const [modalOpen, setModalOpen] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [selectedModelId, setSelectedModelId] = useState<string>("");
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

  useEffect(() => {
    if (!modalOpen || !selectedAgentId) return;
    if (!probedCatalogs[selectedAgentId]) {
      void probeModelsForAgent(selectedAgentId);
    }
  }, [modalOpen, selectedAgentId]);

  const openAddModal = (preselectedAgentId?: string) => {
    const initialAgent =
      preselectedAgentId || agents[0]?.id || "";
    setSelectedAgentId(initialAgent);
    setSelectedModelId("");
    setProbeError(null);
    setModalOpen(true);
  };

  const closeModal = () => {
    setModalOpen(false);
    setSelectedModelId("");
    setProbeError(null);
  };

  const configuredEntries = useMemo(() => {
    return Object.entries(settings.agentFallbackModels).filter(
      ([, models]) => models.length > 0,
    );
  }, [settings.agentFallbackModels]);

  const updateChain = (
    agentId: string,
    nextTargets: FallbackTarget[],
  ) => {
    const nextMap: Record<string, FallbackTarget[]> = {
      ...settings.agentFallbackModels,
    };
    if (nextTargets.length === 0) {
      delete nextMap[agentId];
    } else {
      nextMap[agentId] = nextTargets;
    }
    onUpdateSettings({ agentFallbackModels: nextMap });
  };

  const handleAddModel = () => {
    const cleanAgent = selectedAgentId.trim();
    const cleanModel = selectedModelId.trim();
    if (!cleanAgent || !cleanModel) return;
    const existing = settings.agentFallbackModels[cleanAgent] ?? [];
    const alreadyConfigured = existing.some(
      (target) =>
        target.agentConnectionId === cleanAgent &&
        target.modelId === cleanModel,
    );
    if (!alreadyConfigured) {
      updateChain(cleanAgent, [
        ...existing,
        { agentConnectionId: cleanAgent, modelId: cleanModel },
      ]);
    }
    closeModal();
  };

  const handleMove = (agentId: string, index: number, delta: -1 | 1) => {
    const existing = settings.agentFallbackModels[agentId] ?? [];
    const target = index + delta;
    if (target < 0 || target >= existing.length) return;
    const next = [...existing];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    updateChain(agentId, next);
  };

  const handleRemove = (agentId: string, target: FallbackTarget) => {
    const existing = settings.agentFallbackModels[agentId] ?? [];
    updateChain(
      agentId,
      existing.filter(
        (entry) =>
          entry.agentConnectionId !== target.agentConnectionId ||
          entry.modelId !== target.modelId,
      ),
    );
  };

  const existingForSelectedAgent = useMemo(
    () =>
      new Set(
        (settings.agentFallbackModels[selectedAgentId] ?? [])
          .filter((target) => target.agentConnectionId === selectedAgentId)
          .map((target) => target.modelId),
      ),
    [settings.agentFallbackModels, selectedAgentId],
  );

  const availableModelChoices: SelectChoice[] = useMemo(() => {
    const choices = probedCatalogs[selectedAgentId] ?? [];
    return choices.map((c) => ({
      ...c,
      disabled: existingForSelectedAgent.has(c.value),
    }));
  }, [probedCatalogs, selectedAgentId, existingForSelectedAgent]);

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
          onClick={() =>
            onUpdateSettings({
              autoFallbackEnabled: !settings.autoFallbackEnabled,
            })
          }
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

      {/* Per-agent ordered fallback chains */}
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
            {configuredEntries.map(([agentId, models]) => {
              const agent = agentMap.get(agentId);
              return (
                <div
                  key={agentId}
                  data-testid={`fallback-chain-${agentId}`}
                  className="rounded-lg border border-border/70 bg-background/60 p-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground truncate">
                      {agent?.name ?? agentId}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => openAddModal(agentId)}
                    >
                      <Plus className="h-3 w-3 mr-1" />
                      {t("settings:chat.modelFallback.addModelShort")}
                    </Button>
                  </div>
                  <ol className="space-y-1">
                    {models.map((target, index) => (
                      <li
                        key={`${target.agentConnectionId}::${target.modelId}`}
                        className="flex items-center justify-between gap-2 rounded-md border border-border/50 bg-muted/30 px-2.5 py-1.5 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[10px] font-semibold text-primary">
                            {index + 1}
                          </span>
                          <span className="font-mono text-[11px] text-foreground truncate">
                            {target.agentConnectionId === agentId
                              ? target.modelId
                              : `${target.agentConnectionId} / ${target.modelId}`}
                          </span>
                        </div>
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            disabled={index === 0}
                            aria-label={t("settings:chat.modelFallback.moveUpAria")}
                            onClick={() => handleMove(agentId, index, -1)}
                            className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={index === models.length - 1}
                            aria-label={t("settings:chat.modelFallback.moveDownAria")}
                            onClick={() => handleMove(agentId, index, 1)}
                            className="p-1 rounded text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-30 cursor-pointer disabled:cursor-not-allowed"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            aria-label={t("settings:chat.modelFallback.removeAria")}
                            onClick={() => handleRemove(agentId, target)}
                            className="p-1 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </li>
                    ))}
                  </ol>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Dedicated Add Fallback Model modal (portaled at z-[70] so SearchableConfigSelect z-[100] renders above) */}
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
                    {t("settings:chat.modelFallback.agentLabel")}
                  </label>
                  <SearchableConfigSelect
                    dataTestId="fallback-modal-agent-select"
                    ariaLabel={t("settings:chat.modelFallback.agentLabel")}
                    optionName={t("settings:chat.modelFallback.agentLabel")}
                    choices={agentChoices}
                    value={selectedAgentId}
                    onChange={(val) => {
                      setSelectedAgentId(val);
                      setSelectedModelId("");
                    }}
                    variant="form"
                  />
                </div>

                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <label className="block text-xs font-medium text-foreground">
                      {t("settings:chat.modelFallback.modelLabel")}
                    </label>
                    {selectedAgentId && (
                      <button
                        type="button"
                        onClick={() => void probeModelsForAgent(selectedAgentId)}
                        disabled={probingAgentId === selectedAgentId}
                        className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer disabled:opacity-50"
                      >
                        {probingAgentId === selectedAgentId ? (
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
                      ariaLabel={t("settings:chat.modelFallback.modelLabel")}
                      optionName={t("settings:chat.modelFallback.modelLabel")}
                      choices={availableModelChoices}
                      value={selectedModelId}
                      onChange={setSelectedModelId}
                      placeholder={t("settings:chat.modelFallback.modelPlaceholder")}
                      alwaysShowSearch
                      variant="form"
                    />
                  ) : (
                    <input
                      type="text"
                      data-testid="fallback-modal-model-input"
                      value={selectedModelId}
                      onChange={(e) => setSelectedModelId(e.target.value)}
                      placeholder={t("settings:chat.modelFallback.modelInputPlaceholder")}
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
                <Button type="button" variant="ghost" size="sm" onClick={closeModal}>
                  {t("common:actions.cancel")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="fallback-modal-save-btn"
                  disabled={!selectedAgentId.trim() || !selectedModelId.trim()}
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
