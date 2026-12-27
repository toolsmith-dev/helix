import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Plus,
  RotateCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import {
  createSecret,
  deletePermissionRule,
  deleteSecret,
  getSecretsAccessConfig,
  getSecretStoreInfo,
  listSecretPermissionRules,
  listSecrets,
  saveSecretsAccessConfig,
  updateSecret,
} from "../api";
import type { PermissionRule, SecretStoreInfo, SecretSummary } from "../types";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { cn } from "../lib/utils";

function formatBackendLabel(backend: string): string {
  switch (backend) {
    case "os_keychain":
      return "OS Keychain (Master Key)";
    case "env":
      return "Environment Variable (HELIX_MASTER_KEY)";
    case "key_file":
      return "Master Key File (HELIX_MASTER_KEY_FILE)";
    case "local_key_file":
      return "Local Keyfile (helix.key)";
    case "ephemeral":
      return "Ephemeral Session Key";
    default:
      return backend;
  }
}

function normalizeSecretNameInput(raw: string): string {
  return raw
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "");
}

function formatSecretTimestamp(secret: SecretSummary): string {
  const isRotated =
    secret.updated_at &&
    secret.created_at &&
    secret.updated_at !== secret.created_at;
  const dateStr = isRotated ? secret.updated_at : secret.created_at;
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return "";
  const formatted = d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
  return isRotated ? `Rotated ${formatted}` : `Added ${formatted}`;
}

export default function SecretsPanel() {
  const { t } = useTranslation("settings");
  const [secrets, setSecrets] = useState<SecretSummary[]>([]);
  const [storeInfo, setStoreInfo] = useState<SecretStoreInfo | null>(null);
  const [secretsAccessEnabled, setSecretsAccessEnabled] = useState(false);
  const [isTogglingAccess, setIsTogglingAccess] = useState(false);
  const [secretRules, setSecretRules] = useState<PermissionRule[]>([]);
  const [revokingRuleId, setRevokingRuleId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [description, setDescription] = useState("");
  const [showNewValue, setShowNewValue] = useState(false);
  const [copiedToken, setCopiedToken] = useState<string | null>(null);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [rotateValue, setRotateValue] = useState("");
  const [showRotateValue, setShowRotateValue] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const closeAddModal = useCallback(() => {
    setName("");
    setValue("");
    setDescription("");
    setShowNewValue(false);
    setError(null);
    setIsAddModalOpen(false);
  }, []);

  const openAddModal = () => {
    setError(null);
    setIsAddModalOpen(true);
  };

  useEffect(() => {
    if (!isAddModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        closeAddModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isAddModalOpen, closeAddModal]);

  const load = async () => {
    try {
      const [list, info, accessCfg, rules] = await Promise.all([
        listSecrets(),
        getSecretStoreInfo().catch(() => null),
        getSecretsAccessConfig().catch(() => ({ enabled: false })),
        listSecretPermissionRules().catch(() => []),
      ]);
      setSecrets(list);
      if (info) setStoreInfo(info);
      setSecretsAccessEnabled(Boolean(accessCfg?.enabled));
      setSecretRules(Array.isArray(rules) ? rules : []);
    } catch (err) {
      setError(String(err));
    }
  };

  const handleToggleSecretsAccess = async () => {
    const nextEnabled = !secretsAccessEnabled;
    setError(null);
    setIsTogglingAccess(true);
    setSecretsAccessEnabled(nextEnabled);
    try {
      const saved = await saveSecretsAccessConfig({ enabled: nextEnabled });
      setSecretsAccessEnabled(Boolean(saved?.enabled));
    } catch (err) {
      setSecretsAccessEnabled(!nextEnabled);
      setError(String(err));
    } finally {
      setIsTogglingAccess(false);
    }
  };

  const handleRevokeRule = async (ruleId: string) => {
    setError(null);
    setRevokingRuleId(ruleId);
    try {
      await deletePermissionRule(ruleId);
      setSecretRules((prev) => prev.filter((r) => r.id !== ruleId));
    } catch (err) {
      setError(String(err));
    } finally {
      setRevokingRuleId(null);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const copyToken = async (token: string) => {
    try {
      await navigator.clipboard?.writeText(token);
    } catch {
      // ignore clipboard errors in restricted environments
    }
    setCopiedToken(token);
    window.setTimeout(() => {
      setCopiedToken((prev) => (prev === token ? null : prev));
    }, 1500);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError("Secret name is required.");
      return;
    }
    if (!value) {
      setError("Secret value is required.");
      return;
    }
    setIsSaving(true);
    try {
      await createSecret(name.trim(), value, description.trim() || undefined);
      closeAddModal();
      await load();
    } catch (err) {
      setError(String(err));
    } finally {
      setIsSaving(false);
    }
  };

  const handleRotate = async (secret: SecretSummary) => {
    if (!rotateValue) return;
    setError(null);
    setIsSaving(true);
    try {
      await updateSecret(secret.id, { value: rotateValue });
      setRotatingId(null);
      setRotateValue("");
      setShowRotateValue(false);
      await load();
    } catch (err) {
      setError(String(err));
    } finally {
      setIsSaving(false);
    }
  };

  const performDelete = async (secret: SecretSummary) => {
    setError(null);
    try {
      await deleteSecret(secret.id);
      if (rotatingId === secret.id) {
        setRotatingId(null);
        setRotateValue("");
      }
      if (confirmDeleteId === secret.id) {
        setConfirmDeleteId(null);
      }
      await load();
    } catch (err) {
      setError(String(err));
    }
  };

  const handleDeleteClick = (secret: SecretSummary) => {
    if (secret.used_by.length > 0) {
      setConfirmDeleteId((prev) => (prev === secret.id ? null : secret.id));
    } else {
      void performDelete(secret);
    }
  };

  const previewToken = name.trim() ? `{{secret:${name.trim()}}}` : "";

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3 border-b border-border/60 pb-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            <h4 className="text-sm font-medium text-foreground">
              {t("secrets.title")}
            </h4>
          </div>
          <p className="text-xs text-muted-foreground">
            Secrets are encrypted at rest with AES-256-GCM and never returned
            after saving. Reference any secret in ACP or MCP configs as{" "}
            <code className="font-mono text-[11px] bg-muted px-1 py-0.5 rounded">
              {"{{secret:name}}"}
            </code>
            .
          </p>
        </div>
        {storeInfo && (
          <Badge variant="outline" className="text-[11px] shrink-0">
            {formatBackendLabel(storeInfo.backend)}
          </Badge>
        )}
      </div>

      {!isAddModalOpen && error && (
        <div className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30">
          {error}
        </div>
      )}

      <div className="rounded-lg border border-border/70 bg-background/60 p-3.5 flex items-start justify-between gap-4">
        <div className="space-y-1 min-w-0">
          <div className="flex items-center gap-2">
            <KeyRound className="h-3.5 w-3.5 text-primary shrink-0" />
            <h4 className="text-xs font-semibold text-foreground">
              {t("secrets.agentAccessTitle")}
            </h4>
          </div>
          <p className="text-xs text-muted-foreground">
            Allow ACP agents to discover secret names and request access to
            specific vault secrets via the built-in{" "}
            <code className="font-mono text-[11px] bg-muted px-1 py-0.5 rounded">
              helix-secrets
            </code>{" "}
            MCP tool. Every request still requires your explicit approval, and
            can be overridden per project in Project Configuration.
          </p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={secretsAccessEnabled}
          aria-label={t("secrets.agentAccessAria")}
          disabled={isTogglingAccess}
          onClick={() => void handleToggleSecretsAccess()}
          className={cn(
            "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed mt-0.5",
            secretsAccessEnabled
              ? "bg-primary border-primary"
              : "bg-muted border-border",
          )}
        >
          <span
            className={cn(
              "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
              secretsAccessEnabled ? "translate-x-4" : "translate-x-0.5",
            )}
          />
        </button>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            {t("secrets.storedSecrets", { count: secrets.length })}
          </h4>
          {secrets.length > 0 && (
            <Button type="button" size="sm" onClick={openAddModal}>
              <Plus className="h-3.5 w-3.5" />
              {t("secrets.addSecret")}
            </Button>
          )}
        </div>

        {secrets.length === 0 ? (
          <div className="py-8 px-4 text-center space-y-2.5">
            <p className="text-xs text-muted-foreground">
              {t("secrets.emptyDescription")}
            </p>
            <Button type="button" size="sm" onClick={openAddModal}>
              <Plus className="h-3.5 w-3.5" />
              {t("secrets.addFirstSecret")}
            </Button>
          </div>
        ) : (
          <div className="space-y-2">
            {secrets.map((secret) => {
              const refToken = `{{secret:${secret.name}}}`;
              const timestamp = formatSecretTimestamp(secret);
              const isConfirmingDelete = confirmDeleteId === secret.id;

              return (
                <div
                  key={secret.id}
                  className="rounded-lg border border-border/70 bg-background/60 p-3 space-y-2"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <Lock className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        <span className="font-mono text-xs font-semibold text-foreground">
                          {secret.name}
                        </span>
                        {timestamp && (
                          <span className="text-[11px] text-muted-foreground">
                            {timestamp}
                          </span>
                        )}
                      </div>
                      {secret.description && (
                        <p className="text-xs text-muted-foreground">
                          {secret.description}
                        </p>
                      )}
                      {secret.used_by.length > 0 && (
                        <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                          <span className="text-[11px] text-muted-foreground">
                            {t("secrets.usedBy")}
                          </span>
                          {secret.used_by.map((u) => (
                            <Badge
                              key={u}
                              variant="secondary"
                              className="text-[10px]"
                            >
                              {u}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        aria-label={`Copy ${refToken}`}
                        title={`Copy ${refToken}`}
                        onClick={() => copyToken(refToken)}
                      >
                        {copiedToken === refToken ? (
                          <>
                            <Check className="h-3 w-3 mr-1 text-emerald-500" />
                            {t("secrets.copied")}
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3 mr-1" />
                            {t("secrets.copyRef")}
                          </>
                        )}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        aria-label={`Rotate ${secret.name}`}
                        onClick={() => {
                          setConfirmDeleteId(null);
                          if (rotatingId === secret.id) {
                            setRotatingId(null);
                            setRotateValue("");
                            setShowRotateValue(false);
                          } else {
                            setRotatingId(secret.id);
                            setRotateValue("");
                            setShowRotateValue(false);
                          }
                        }}
                      >
                        <RotateCw className="h-3 w-3 mr-1" />
                        Rotate
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-7 w-7"
                        aria-label={`Delete ${secret.name}`}
                        onClick={() => handleDeleteClick(secret)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    </div>
                  </div>

                  {isConfirmingDelete && (
                    <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs">
                      <div className="flex items-start gap-1.5 text-destructive min-w-0">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        <span>
                          Referenced by {secret.used_by.join(", ")}. Deleting this
                          secret will break authentication until replaced.
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => performDelete(secret)}
                        >
                          Confirm delete
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-6 px-2 text-[11px]"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}

                  {rotatingId === secret.id && (
                    <div className="flex items-center gap-2 pt-1 border-t border-border/50">
                      <div className="relative flex-1">
                        <Input
                          type={showRotateValue ? "text" : "password"}
                          aria-label={`New value for ${secret.name}`}
                          className="h-8 text-xs font-mono pr-8"
                          placeholder={`Enter new value for ${secret.name}…`}
                          value={rotateValue}
                          onChange={(e) => setRotateValue(e.target.value)}
                        />
                        <button
                          type="button"
                          aria-label={
                            showRotateValue
                              ? `Hide new value for ${secret.name}`
                              : `Show new value for ${secret.name}`
                          }
                          onClick={() => setShowRotateValue((s) => !s)}
                          className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors"
                        >
                          {showRotateValue ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        className="h-8 text-xs"
                        disabled={!rotateValue || isSaving}
                        onClick={() => handleRotate(secret)}
                      >
                        Save
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 text-xs"
                        onClick={() => {
                          setRotatingId(null);
                          setRotateValue("");
                          setShowRotateValue(false);
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {secretRules.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Saved Secret Permissions ({secretRules.length})
          </h4>
          <div className="space-y-1.5">
            {secretRules.map((rule) => {
              const displayName = rule.tool_name.startsWith("secret:")
                ? rule.tool_name.slice("secret:".length)
                : rule.tool_name;
              const scopeLabel =
                rule.scope === "global_tool" || !rule.project_id
                  ? "Global"
                  : "Project";

              return (
                <div
                  key={rule.id}
                  className="rounded-lg border border-border/70 bg-background/60 px-3 py-2 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2 min-w-0 flex-wrap">
                    <KeyRound className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span className="font-mono text-xs font-medium text-foreground truncate">
                      {displayName}
                    </span>
                    <Badge variant="secondary" className="text-[10px]">
                      {scopeLabel}
                    </Badge>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs text-destructive hover:text-destructive hover:bg-destructive/10 shrink-0"
                    disabled={revokingRuleId === rule.id}
                    aria-label={`Revoke permission for ${displayName}`}
                    onClick={() => void handleRevokeRule(rule.id)}
                  >
                    {t("secrets.revoke")}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {isAddModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeAddModal();
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Add secret"
              className="w-full max-w-lg max-h-[92dvh] sm:max-h-[85dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
            >
              <div className="px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-8 w-8 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                    <KeyRound className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold leading-tight truncate">
                      Add Secret
                    </h2>
                    <p className="text-xs text-muted-foreground truncate">
                      Store an encrypted credential for ACP or MCP configs
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close add secret"
                  onClick={closeAddModal}
                  className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <form
                onSubmit={handleCreate}
                className="flex flex-col flex-1 min-h-0"
              >
                <div className="flex-1 overflow-y-auto p-5 space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Name
                      </label>
                      <Input
                        autoFocus
                        aria-label="Secret Name"
                        className="h-8 text-xs font-mono"
                        placeholder="e.g. github-pat"
                        value={name}
                        onChange={(e) =>
                          setName(normalizeSecretNameInput(e.target.value))
                        }
                      />
                      <div className="flex items-center flex-wrap gap-1.5 pt-0.5 text-[11px] text-muted-foreground">
                        <span>Reference syntax:</span>
                        <code className="font-mono bg-muted px-1.5 py-0.5 rounded text-foreground">
                          {previewToken || "{{secret:name}}"}
                        </code>
                        {previewToken && (
                          <button
                            type="button"
                            aria-label="Copy preview secret reference"
                            onClick={() => copyToken(previewToken)}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] hover:bg-accent hover:text-foreground transition-colors"
                          >
                            {copiedToken === previewToken ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-500" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-muted-foreground block">
                        Description (optional)
                      </label>
                      <Input
                        aria-label="Secret Description"
                        className="h-8 text-xs"
                        placeholder="e.g. GitHub MCP token"
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-medium text-muted-foreground block">
                      Secret Value
                    </label>
                    <div className="relative">
                      <Input
                        type={showNewValue ? "text" : "password"}
                        aria-label="Secret Value"
                        className="h-8 text-xs font-mono pr-8"
                        placeholder="Paste API key, token, or password…"
                        value={value}
                        onChange={(e) => setValue(e.target.value)}
                      />
                      <button
                        type="button"
                        aria-label={
                          showNewValue ? "Hide secret value" : "Show secret value"
                        }
                        onClick={() => setShowNewValue((s) => !s)}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors"
                      >
                        {showNewValue ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  {error && (
                    <div className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30">
                      {error}
                    </div>
                  )}
                </div>

                <div className="px-5 py-3.5 border-t border-border bg-card/40 flex items-center justify-end gap-2 shrink-0">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={closeAddModal}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" disabled={isSaving}>
                    <Plus className="h-3.5 w-3.5 mr-1" />
                    {isSaving ? "Saving…" : "Save Secret"}
                  </Button>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
