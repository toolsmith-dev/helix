import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  CheckCircle2,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import type {
  AuthProbeResult,
  SecretSummary,
  SourceControlConfig,
  SourceControlProviderKind,
} from "../../types";
import {
  deleteSourceControlConfig,
  listSecrets,
  listSourceControlConfigs,
  testSourceControlConnection,
  upsertSourceControlConfig,
} from "../../api";
import SecretFieldInput from "../SecretFieldInput";
import SearchableConfigSelect from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Badge } from "../ui/badge";

interface DraftHost {
  provider: SourceControlProviderKind;
  host: string;
  authMode: string;
  tokenRef: string;
  appId?: string | null;
  installationId?: string | null;
  enabled: boolean;
}

const DEFAULT_HOSTS: Array<{ provider: SourceControlProviderKind; host: string; label: string }> = [
  { provider: "github", host: "github.com", label: "GitHub (github.com)" },
  { provider: "gitlab", host: "gitlab.com", label: "GitLab (gitlab.com)" },
  { provider: "azure_devops", host: "dev.azure.com", label: "Azure DevOps (dev.azure.com)" },
];

export default function SourceControlSettingsPanel() {
  const { t } = useTranslation("settings");
  const [configs, setConfigs] = useState<SourceControlConfig[]>([]);
  const [secrets, setSecrets] = useState<SecretSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [probeResults, setProbeResults] = useState<Record<string, AuthProbeResult>>({});
  const [orgHints, setOrgHints] = useState<Record<string, string>>({});
  const [appDrafts, setAppDrafts] = useState<
    Record<string, { appId: string; installationId: string }>
  >({});

  // Custom host modal state (portaled z-[60] < z-[100] per AGENTS.md)
  const [addingHost, setAddingHost] = useState(false);
  const [newProvider, setNewProvider] = useState<SourceControlProviderKind>("github");
  const [newHost, setNewHost] = useState("");

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [cfgs, secs] = await Promise.all([
        listSourceControlConfigs(),
        listSecrets().catch(() => [] as SecretSummary[]),
      ]);
      setConfigs(cfgs);
      setSecrets(secs);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  useEffect(() => {
    if (!addingHost) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setAddingHost(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [addingHost]);

  // Merge built-in defaults (github.com & dev.azure.com) with any saved custom hosts
  const entries: Array<{
    key: string;
    id?: string;
    provider: SourceControlProviderKind;
    host: string;
    authMode: string;
    tokenRef: string;
    appId: string;
    installationId: string;
    enabled: boolean;
    isDefault: boolean;
  }> = [];

  const seen = new Set<string>();
  for (const def of DEFAULT_HOSTS) {
    const key = `${def.provider}:${def.host}`;
    seen.add(key);
    const existing = configs.find(
      (c) => c.provider === def.provider && c.host.toLowerCase() === def.host,
    );
    entries.push({
      key,
      id: existing?.id,
      provider: def.provider,
      host: def.host,
      authMode: existing?.authMode ?? "auto",
      tokenRef: existing?.tokenRef ?? "",
      appId: existing?.appId ?? "",
      installationId: existing?.installationId ?? "",
      enabled: existing?.enabled ?? true,
      isDefault: true,
    });
  }
  for (const c of configs) {
    const prov: SourceControlProviderKind =
      c.provider === "azure_devops"
        ? "azure_devops"
        : c.provider === "gitlab"
          ? "gitlab"
          : "github";
    const key = `${prov}:${c.host.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({
      key,
      id: c.id,
      provider: prov,
      host: c.host,
      authMode: c.authMode,
      tokenRef: c.tokenRef,
      appId: c.appId ?? "",
      installationId: c.installationId ?? "",
      enabled: c.enabled,
      isDefault: false,
    });
  }

  const handleSave = async (draft: DraftHost) => {
    const key = `${draft.provider}:${draft.host}`;
    setSavingKey(key);
    setError(null);
    try {
      const normalizedAppId =
        draft.appId !== undefined ? draft.appId?.trim() || null : undefined;
      const normalizedInstallationId =
        draft.installationId !== undefined
          ? draft.installationId?.trim() || null
          : undefined;
      if (normalizedAppId !== undefined || normalizedInstallationId !== undefined) {
        await upsertSourceControlConfig(
          draft.provider,
          draft.host,
          draft.authMode,
          draft.tokenRef,
          draft.enabled,
          normalizedAppId ?? null,
          normalizedInstallationId ?? null,
        );
      } else {
        await upsertSourceControlConfig(
          draft.provider,
          draft.host,
          draft.authMode,
          draft.tokenRef,
          draft.enabled,
        );
      }
      setAppDrafts((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      await loadAll();
    } catch (err) {
      setError(String(err));
    } finally {
      setSavingKey(null);
    }
  };

  const handleTest = async (
    entry: (typeof entries)[number],
    effectiveAppId: string,
    effectiveInstallationId: string,
  ) => {
    const { provider, host, key } = entry;
    setTestingKey(key);
    try {
      if (
        provider === "github" &&
        entry.authMode === "github_app" &&
        (effectiveAppId.trim() !== entry.appId ||
          effectiveInstallationId.trim() !== entry.installationId)
      ) {
        await handleSave({
          provider,
          host,
          authMode: entry.authMode,
          tokenRef: entry.tokenRef,
          appId: effectiveAppId,
          installationId: effectiveInstallationId,
          enabled: entry.enabled,
        });
      }
      const res = await testSourceControlConnection(
        provider,
        host,
        orgHints[key]?.trim() || null,
      );
      setProbeResults((prev) => ({ ...prev, [key]: res }));
    } catch (err) {
      setProbeResults((prev) => ({
        ...prev,
        [key]: {
          ok: false,
          provider,
          host,
          detail: String(err),
        },
      }));
    } finally {
      setTestingKey(null);
    }
  };

  const handleDelete = async (id: string) => {
    setError(null);
    try {
      await deleteSourceControlConfig(id);
      await loadAll();
    } catch (err) {
      setError(String(err));
    }
  };

  const handleAddCustomHost = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = newHost.trim();
    if (!trimmed) return;
    await handleSave({
      provider: newProvider,
      host: trimmed,
      authMode: "auto",
      tokenRef: "",
      enabled: true,
    });
    setNewHost("");
    setAddingHost(false);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-1.5">
            <GitBranch className="h-4 w-4 text-primary" />
            {t("sourceControl.title")}
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Connect GitHub, GitLab, and Azure DevOps for Pull/Merge Requests, Issues / Work Items, and agent MCP tools.
            In Auto mode, Helix checks a saved PAT first, then environment variables, then{" "}
            <code className="font-mono">gh</code> / <code className="font-mono">glab</code> / <code className="font-mono">az</code> CLI auth.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setAddingHost(true)}
          className="shrink-0"
        >
          <Plus className="h-3.5 w-3.5 mr-1" />
          {t("sourceControl.addHost")}
        </Button>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground py-6">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t("sourceControl.loading")}
        </div>
      ) : (
        <div className="space-y-3">
          {entries.map((entry) => {
            const probe = probeResults[entry.key];
            const isSaving = savingKey === entry.key;
            const isTesting = testingKey === entry.key;
            const isGitHubApp =
              entry.provider === "github" && entry.authMode === "github_app";
            const draftAppId = appDrafts[entry.key]?.appId ?? entry.appId;
            const draftInstallationId =
              appDrafts[entry.key]?.installationId ?? entry.installationId;
            const appIdsDirty =
              draftAppId.trim() !== entry.appId ||
              draftInstallationId.trim() !== entry.installationId;
            const suggestedSecret = isGitHubApp
              ? `github-app-key-${entry.host.replace(/[^a-z0-9]/gi, "-")}`
              : entry.provider === "github"
                ? `github-pat-${entry.host.replace(/[^a-z0-9]/gi, "-")}`
                : entry.provider === "gitlab"
                  ? `gitlab-pat-${entry.host.replace(/[^a-z0-9]/gi, "-")}`
                  : `ado-pat-${entry.host.replace(/[^a-z0-9]/gi, "-")}`;

            const authModeChoices = [
              { value: "auto", name: "Auto (PAT → Env → CLI)" },
              { value: "secret", name: "Saved PAT (Helix Secrets)" },
              ...(entry.provider === "github"
                ? [{ value: "github_app", name: "GitHub App (Installation Token)" }]
                : []),
              {
                value: "cli",
                name:
                  entry.provider === "github"
                    ? "GitHub CLI (gh auth)"
                    : entry.provider === "gitlab"
                      ? "GitLab CLI (glab auth)"
                      : "Azure CLI (az login)",
              },
              {
                value: "env",
                name:
                  entry.provider === "github"
                    ? "Environment (GH_TOKEN)"
                    : entry.provider === "gitlab"
                      ? "Environment (GITLAB_TOKEN)"
                      : "Environment (AZURE_DEVOPS_EXT_PAT)",
              },
            ];

            return (
              <div
                key={entry.key}
                className="rounded-lg border border-border bg-card/60 p-3.5 space-y-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Badge variant="outline" className="text-[10px] uppercase">
                      {entry.provider === "github"
                        ? "GitHub"
                        : entry.provider === "gitlab"
                          ? "GitLab"
                          : "Azure DevOps"}
                    </Badge>
                    <span className="text-sm font-medium text-foreground truncate">
                      {entry.host}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isTesting}
                      onClick={() =>
                        void handleTest(entry, draftAppId, draftInstallationId)
                      }
                    >
                      {isTesting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5 mr-1" />
                      )}
                      {t("sourceControl.testConnection")}
                    </Button>
                    {!entry.isDefault && entry.id && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => handleDelete(entry.id!)}
                        aria-label={`Remove ${entry.host}`}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                      </Button>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-muted-foreground">
                      {t("sourceControl.authModeLabel")}
                    </label>
                    <SearchableConfigSelect
                      ariaLabel={`Auth mode for ${entry.host}`}
                      optionName="Authentication Mode"
                      value={entry.authMode}
                      disabled={isSaving}
                      onChange={(nextMode) =>
                        void handleSave({
                          provider: entry.provider,
                          host: entry.host,
                          authMode: nextMode,
                          tokenRef: entry.tokenRef,
                          ...(nextMode === "github_app" || entry.appId || entry.installationId
                            ? {
                                appId: draftAppId,
                                installationId: draftInstallationId,
                              }
                            : {}),
                          enabled: entry.enabled,
                        })
                      }
                      variant="form"
                      triggerClassName="h-8 text-xs"
                      choices={authModeChoices}
                    />
                  </div>

                  {!isGitHubApp && (
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        {t("sourceControl.patLabel")}
                      </label>
                      <SecretFieldInput
                        ariaLabel={`Token for ${entry.host}`}
                        value={entry.tokenRef}
                        secrets={secrets}
                        suggestedName={suggestedSecret}
                        placeholder={
                          entry.provider === "github"
                            ? "ghp_... or select secret"
                            : entry.provider === "gitlab"
                              ? "glpat-... or select secret"
                              : "ADO PAT or select secret"
                        }
                        onChange={(nextVal) =>
                          void handleSave({
                            provider: entry.provider,
                            host: entry.host,
                            authMode: entry.authMode,
                            tokenRef: nextVal,
                            enabled: entry.enabled,
                          })
                        }
                        onSecretCreated={async () => {
                          const secs = await listSecrets().catch(() => []);
                          setSecrets(secs);
                        }}
                      />
                    </div>
                  )}
                </div>

                {isGitHubApp && (
                  <div className="rounded-md border border-border/70 bg-muted/25 p-3 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-[11px] text-muted-foreground">
                        Authenticate with a GitHub App installation token for higher API rate limits and automatic token rotation.
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant={appIdsDirty ? "default" : "outline"}
                        disabled={isSaving}
                        onClick={() =>
                          void handleSave({
                            provider: entry.provider,
                            host: entry.host,
                            authMode: "github_app",
                            tokenRef: entry.tokenRef,
                            appId: draftAppId,
                            installationId: draftInstallationId,
                            enabled: entry.enabled,
                          })
                        }
                        className="h-7 text-xs shrink-0"
                      >
                        {isSaving ? (
                          <Loader2 className="h-3 w-3 animate-spin mr-1" />
                        ) : (
                          <Save className="h-3 w-3 mr-1" />
                        )}
                        Save App Config
                      </Button>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label
                          htmlFor={`gh-app-id-${entry.key}`}
                          className="text-[11px] font-medium text-muted-foreground"
                        >
                          App ID
                        </label>
                        <Input
                          id={`gh-app-id-${entry.key}`}
                          aria-label={`GitHub App ID for ${entry.host}`}
                          placeholder="e.g. 123456"
                          value={draftAppId}
                          onChange={(e) =>
                            setAppDrafts((prev) => ({
                              ...prev,
                              [entry.key]: {
                                appId: e.target.value,
                                installationId: draftInstallationId,
                              },
                            }))
                          }
                          className="h-8 text-xs font-mono"
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          htmlFor={`gh-install-id-${entry.key}`}
                          className="text-[11px] font-medium text-muted-foreground"
                        >
                          Installation ID
                        </label>
                        <Input
                          id={`gh-install-id-${entry.key}`}
                          aria-label={`GitHub App Installation ID for ${entry.host}`}
                          placeholder="e.g. 98765432"
                          value={draftInstallationId}
                          onChange={(e) =>
                            setAppDrafts((prev) => ({
                              ...prev,
                              [entry.key]: {
                                appId: draftAppId,
                                installationId: e.target.value,
                              },
                            }))
                          }
                          className="h-8 text-xs font-mono"
                        />
                      </div>
                    </div>
                    <div className="space-y-1">
                      <label className="text-[11px] font-medium text-muted-foreground">
                        Private Key (PEM)
                      </label>
                      <SecretFieldInput
                        ariaLabel={`Private Key PEM for ${entry.host}`}
                        value={entry.tokenRef}
                        secrets={secrets}
                        suggestedName={suggestedSecret}
                        multiline
                        placeholder="-----BEGIN RSA PRIVATE KEY----- or select secret"
                        onChange={(nextVal) =>
                          void handleSave({
                            provider: entry.provider,
                            host: entry.host,
                            authMode: "github_app",
                            tokenRef: nextVal,
                            appId: draftAppId,
                            installationId: draftInstallationId,
                            enabled: entry.enabled,
                          })
                        }
                        onSecretCreated={async () => {
                          const secs = await listSecrets().catch(() => []);
                          setSecrets(secs);
                        }}
                      />
                    </div>
                  </div>
                )}

                {entry.provider === "azure_devops" && (
                  <div className="flex items-center gap-2">
                    <Input
                      placeholder="Optional ADO organization name for Test Connection"
                      value={orgHints[entry.key] ?? ""}
                      onChange={(e) =>
                        setOrgHints((prev) => ({ ...prev, [entry.key]: e.target.value }))
                      }
                      className="h-7 text-xs max-w-xs"
                    />
                  </div>
                )}

                {probe && (
                  <div
                    className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs ${
                      probe.ok
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                        : "border-destructive/30 bg-destructive/10 text-destructive"
                    }`}
                  >
                    {probe.ok ? (
                      <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
                    )}
                    <span className="break-words">{probe.detail}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Portaled Add Host Modal (backdrop z-[60] < z-[100] so SearchableConfigSelect renders above) */}
      {addingHost &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-3"
            role="dialog"
            aria-modal="true"
            aria-label="Add Source Control Host"
            onClick={(e) => {
              if (e.target === e.currentTarget) setAddingHost(false);
            }}
          >
            <form
              onSubmit={(e) => void handleAddCustomHost(e)}
              className="w-full max-w-md rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col"
            >
              <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border bg-card/60">
                <div className="flex items-center gap-2 min-w-0">
                  <GitBranch className="h-4 w-4 text-primary shrink-0" />
                  <h2 className="text-sm font-semibold text-foreground truncate">
                    Add Source Control Host
                  </h2>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close add host dialog"
                  onClick={() => setAddingHost(false)}
                  className="h-7 w-7"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <div className="p-4 space-y-3">
                <p className="text-xs text-muted-foreground">
                  Add a GitHub Enterprise Server, Self-Hosted GitLab, or Azure DevOps Server hostname.
                </p>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-muted-foreground">
                    Provider
                  </label>
                  <SearchableConfigSelect
                    ariaLabel="Provider"
                    optionName="Provider"
                    value={newProvider}
                    onChange={(val) => setNewProvider(val as SourceControlProviderKind)}
                    variant="form"
                    triggerClassName="h-8 text-xs"
                    choices={[
                      { value: "github", name: "GitHub / GHE" },
                      { value: "gitlab", name: "GitLab / Self-Hosted" },
                      { value: "azure_devops", name: "Azure DevOps" },
                    ]}
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-muted-foreground">
                    Hostname
                  </label>
                  <Input
                    autoFocus
                    placeholder={
                      newProvider === "github"
                        ? "git.company.com"
                        : newProvider === "gitlab"
                          ? "gitlab.company.com"
                          : "ado.company.com"
                    }
                    value={newHost}
                    onChange={(e) => setNewHost(e.target.value)}
                    className="h-8 text-xs font-mono"
                    required
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-border bg-card/40">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setAddingHost(false)}
                >
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={!newHost.trim()}>
                  Save Host
                </Button>
              </div>
            </form>
          </div>,
          document.body,
        )}
    </div>
  );
}
