import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  FolderGit2,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldOff,
  Terminal,
  X,
} from "lucide-react";
import {
  getWorktreeConfig,
  listProjects,
  setWorktreeRepoTrust,
} from "../api";
import type { Project, WorktreeConfigStatus } from "../types";
import type { AppSettings } from "../settings";
import SearchableConfigSelect, {
  type SelectChoice,
} from "./SearchableConfigSelect";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { cn } from "../lib/utils";

const CUSTOM_REPO_SENTINEL = "__custom__";

interface RepoTrustEntry {
  projectName?: string;
  repoDir: string;
  config: WorktreeConfigStatus;
}

interface WorktreeSettingsPanelProps {
  settings: AppSettings;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
}

function normalizeWorktreeConfigStatus(
  raw: unknown,
): WorktreeConfigStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.repoRoot !== "string" || record.repoRoot.trim().length === 0) {
    return null;
  }
  const stringArray = (value: unknown): string[] =>
    Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === "string")
      : [];
  return {
    repoRoot: record.repoRoot,
    worktreePath:
      typeof record.worktreePath === "string" ? record.worktreePath : null,
    hasWorktreeinclude: Boolean(record.hasWorktreeinclude),
    yamlSource: typeof record.yamlSource === "string" ? record.yamlSource : null,
    includePatterns: stringArray(record.includePatterns),
    setupCommands: stringArray(record.setupCommands),
    teardownCommands: stringArray(record.teardownCommands),
    hooksHash: typeof record.hooksHash === "string" ? record.hooksHash : "",
    trustStatus:
      typeof record.trustStatus === "string" ? record.trustStatus : "untrusted",
    trusted: Boolean(record.trusted),
  };
}

function friendlyWorktreeError(err: unknown, fallback: string): string {
  if (err instanceof TypeError) return fallback;
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (!message || /Cannot read properties/i.test(message)) return fallback;
  return message;
}

function TrustBadge({ status }: { status: string }) {
  if (status === "trusted") {
    return (
      <Badge
        variant="outline"
        className="text-[10px] border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 gap-1"
      >
        <ShieldCheck className="h-2.5 w-2.5" />
        Trusted
      </Badge>
    );
  }
  if (status === "changed") {
    return (
      <Badge
        variant="outline"
        className="text-[10px] border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400 gap-1"
      >
        <AlertTriangle className="h-2.5 w-2.5" />
        Hooks Changed
      </Badge>
    );
  }
  if (status === "untrusted") {
    return (
      <Badge
        variant="outline"
        className="text-[10px] border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-400 gap-1"
      >
        <ShieldAlert className="h-2.5 w-2.5" />
        Untrusted
      </Badge>
    );
  }
  return (
    <Badge variant="secondary" className="text-[10px]">
      No Hooks
    </Badge>
  );
}

export default function WorktreeSettingsPanel({
  settings,
  onUpdateSettings,
}: WorktreeSettingsPanelProps) {
  const { t } = useTranslation("settings");
  const [projects, setProjects] = useState<Project[]>([]);
  const [entries, setEntries] = useState<RepoTrustEntry[]>([]);
  const [customRepoDirs, setCustomRepoDirs] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [confirmRevokeRepo, setConfirmRevokeRepo] = useState<string | null>(
    null,
  );
  const [revokingRepo, setRevokingRepo] = useState<string | null>(null);

  // Portaled Add/Edit Repo Trust Modal state (SecretsPanel CRUD pattern)
  const [modalOpen, setModalOpen] = useState(false);
  const [selectedChoice, setSelectedChoice] = useState<string>(
    CUSTOM_REPO_SENTINEL,
  );
  const [customPath, setCustomPath] = useState("");
  const [inspectedConfig, setInspectedConfig] =
    useState<WorktreeConfigStatus | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [savingTrust, setSavingTrust] = useState(false);

  const loadRepos = useCallback(async (extraDirs: string[] = []) => {
    setLoading(true);
    setError(null);
    try {
      const projList = await listProjects().catch(() => [] as Project[]);
      setProjects(projList);

      const candidates: Array<{ dir: string; projectName?: string }> = [];
      const seen = new Set<string>();
      for (const p of projList) {
        const dir = p.working_dir?.trim();
        if (dir && !seen.has(dir)) {
          seen.add(dir);
          candidates.push({ dir, projectName: p.name });
        }
      }
      for (const dir of extraDirs) {
        const trimmed = dir.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          candidates.push({ dir: trimmed });
        }
      }

      const results = await Promise.all(
        candidates.map(async (c) => {
          try {
            const cfg = normalizeWorktreeConfigStatus(
              await getWorktreeConfig({ repoDir: c.dir }),
            );
            if (!cfg) return null;
            return {
              projectName: c.projectName,
              repoDir: c.dir,
              config: cfg,
            } as RepoTrustEntry;
          } catch {
            return null;
          }
        }),
      );

      // Deduplicate by normalized repoRoot
      const byRoot = new Map<string, RepoTrustEntry>();
      for (const item of results) {
        if (!item) continue;
        const key = item.config.repoRoot || item.repoDir;
        if (!byRoot.has(key)) {
          byRoot.set(key, item);
        }
      }
      setEntries(Array.from(byRoot.values()));
    } catch (err) {
      setError(friendlyWorktreeError(err, t("worktrees.loadError")));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadRepos(customRepoDirs);
  }, [loadRepos, customRepoDirs]);

  const closeModal = useCallback(() => {
    setModalOpen(false);
    setModalError(null);
    setInspectedConfig(null);
    setInspecting(false);
    setSavingTrust(false);
  }, []);

  useEffect(() => {
    if (!modalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !savingTrust && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalOpen, savingTrust, closeModal]);

  const projectChoices: SelectChoice[] = useMemo(() => {
    const opts: SelectChoice[] = projects
      .filter((p) => Boolean(p.working_dir?.trim()))
      .map((p) => ({
        value: p.working_dir.trim(),
        name: p.name,
        description: p.working_dir.trim(),
      }));
    opts.push({
      value: CUSTOM_REPO_SENTINEL,
      name: "Custom repository path…",
      description: "Enter any local Git repository path",
    });
    return opts;
  }, [projects]);

  const inspectRepoDir = useCallback(async (dir: string) => {
    const trimmed = dir.trim();
    if (!trimmed) {
      setInspectedConfig(null);
      return;
    }
    setInspecting(true);
    setModalError(null);
    try {
      const cfg = normalizeWorktreeConfigStatus(
        await getWorktreeConfig({ repoDir: trimmed }),
      );
      setInspectedConfig(cfg);
      if (!cfg) {
        setModalError(t("worktrees.inspectUnavailable"));
      }
    } catch (err) {
      setInspectedConfig(null);
      setModalError(
        friendlyWorktreeError(err, t("worktrees.inspectUnavailable")),
      );
    } finally {
      setInspecting(false);
    }
  }, [t]);

  const openAddModal = () => {
    setModalError(null);
    const firstProjectDir = projects.find((p) => p.working_dir?.trim())
      ?.working_dir?.trim();
    if (firstProjectDir) {
      setSelectedChoice(firstProjectDir);
      setCustomPath("");
      setModalOpen(true);
      void inspectRepoDir(firstProjectDir);
    } else {
      setSelectedChoice(CUSTOM_REPO_SENTINEL);
      setCustomPath("");
      setInspectedConfig(null);
      setModalOpen(true);
    }
  };

  const openEditModal = (entry: RepoTrustEntry) => {
    setModalError(null);
    const matchesProject = projects.some(
      (p) => p.working_dir?.trim() === entry.repoDir,
    );
    if (matchesProject) {
      setSelectedChoice(entry.repoDir);
      setCustomPath("");
    } else {
      setSelectedChoice(CUSTOM_REPO_SENTINEL);
      setCustomPath(entry.repoDir);
    }
    setInspectedConfig(entry.config);
    setModalOpen(true);
  };

  const effectiveRepoDir =
    selectedChoice === CUSTOM_REPO_SENTINEL
      ? customPath.trim()
      : selectedChoice;

  const handleSaveTrust = async (trusted: boolean) => {
    const targetDir = inspectedConfig?.repoRoot || effectiveRepoDir;
    if (!targetDir) {
      setModalError("Please select a project or enter a repository path.");
      return;
    }
    setSavingTrust(true);
    setModalError(null);
    try {
      await setWorktreeRepoTrust({
        repoRoot: targetDir,
        trusted,
        configHash: inspectedConfig?.hooksHash || undefined,
      });
      if (
        selectedChoice === CUSTOM_REPO_SENTINEL &&
        effectiveRepoDir &&
        !customRepoDirs.includes(effectiveRepoDir)
      ) {
        setCustomRepoDirs((prev) => [...prev, effectiveRepoDir]);
      } else {
        await loadRepos(customRepoDirs);
      }
      closeModal();
    } catch (err) {
      setModalError(friendlyWorktreeError(err, t("worktrees.inspectUnavailable")));
      setSavingTrust(false);
    }
  };

  const handleRevoke = async (entry: RepoTrustEntry) => {
    setRevokingRepo(entry.config.repoRoot);
    setError(null);
    try {
      await setWorktreeRepoTrust({
        repoRoot: entry.config.repoRoot,
        trusted: false,
        configHash: entry.config.hooksHash || undefined,
      });
      setConfirmRevokeRepo(null);
      await loadRepos(customRepoDirs);
    } catch (err) {
      setError(friendlyWorktreeError(err, t("worktrees.loadError")));
    } finally {
      setRevokingRepo(null);
    }
  };

  return (
    <div className="space-y-4" data-testid="worktree-settings-panel">
      <div>
        <h3 className="text-sm font-semibold">{t("worktrees.title")}</h3>
        <p className="text-xs text-muted-foreground">
          Configure automatic per-turn Git checkpoints and manage repository
          trust for <code className="font-mono">.helix.yaml</code> setup and
          teardown hooks.
        </p>
      </div>

      <div className="border-t border-border/60 divide-y divide-border/60">
        <div
          data-setting-id="setting-worktree-checkpoints-enabled"
          className="flex items-center justify-between gap-4 py-3"
        >
          <div className="min-w-0 space-y-0.5">
            <label
              htmlFor="setting-worktree-checkpoints-enabled"
              className="block text-sm font-medium text-foreground cursor-pointer"
            >
              {t("worktrees.autoCheckpointsLabel")}
            </label>
            <p className="text-xs text-muted-foreground">
              {t("worktrees.autoCheckpointsDescription")}
            </p>
          </div>
          <button
            id="setting-worktree-checkpoints-enabled"
            type="button"
            role="switch"
            aria-checked={settings.worktreeCheckpointsEnabled}
            aria-label={t("worktrees.autoCheckpointsLabel")}
            onClick={() =>
              onUpdateSettings({
                worktreeCheckpointsEnabled:
                  !settings.worktreeCheckpointsEnabled,
              })
            }
            className={cn(
              "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer",
              settings.worktreeCheckpointsEnabled
                ? "bg-primary border-primary"
                : "bg-muted border-border",
            )}
          >
            <span
              className={cn(
                "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
                settings.worktreeCheckpointsEnabled
                  ? "translate-x-4"
                  : "translate-x-0.5",
              )}
            />
          </button>
        </div>

        <div
          data-setting-id="setting-worktree-default-new-chats"
          className="flex items-center justify-between gap-4 py-3"
        >
          <div className="min-w-0 space-y-0.5">
            <label
              htmlFor="setting-worktree-default-new-chats"
              className="block text-sm font-medium text-foreground cursor-pointer"
            >
              {t("worktrees.defaultWorktreeLabel")}
            </label>
            <p className="text-xs text-muted-foreground">
              {t("worktrees.defaultWorktreeDescription")}
            </p>
          </div>
          <button
            id="setting-worktree-default-new-chats"
            type="button"
            role="switch"
            aria-checked={settings.defaultUseWorktree}
            aria-label={t("worktrees.defaultWorktreeLabel")}
            onClick={() =>
              onUpdateSettings({
                defaultUseWorktree: !settings.defaultUseWorktree,
              })
            }
            className={cn(
              "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer",
              settings.defaultUseWorktree
                ? "bg-primary border-primary"
                : "bg-muted border-border",
            )}
          >
            <span
              className={cn(
                "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
                settings.defaultUseWorktree
                  ? "translate-x-4"
                  : "translate-x-0.5",
              )}
            />
          </button>
        </div>
      </div>

      <div
        id="setting-worktree-trusted-repos"
        data-setting-id="setting-worktree-trusted-repos"
        className="pt-2 border-t border-border/60 space-y-3"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold text-foreground">
              Trusted Worktree Hook Repositories
            </h4>
            <p className="text-[11px] text-muted-foreground">
              Repositories must be explicitly trusted before{" "}
              <code className="font-mono">worktree.setup</code> or{" "}
              <code className="font-mono">worktree.teardown</code> commands
              execute.
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Refresh worktree repositories"
              onClick={() => void loadRepos(customRepoDirs)}
              className="h-7 w-7"
            >
              <RefreshCw
                className={cn("h-3.5 w-3.5", loading && "animate-spin")}
              />
            </Button>
            <Button
              type="button"
              variant="default"
              size="xs"
              onClick={openAddModal}
              data-testid="add-trusted-repo-btn"
            >
              <Plus className="h-3.5 w-3.5 mr-1" />
              Add Repo
            </Button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </div>
        )}

        {loading && entries.length === 0 ? (
          <div className="py-6 flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Scanning project repositories…</span>
          </div>
        ) : entries.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border/80 bg-muted/20 p-5 text-center space-y-1.5">
            <FolderGit2 className="h-5 w-5 text-muted-foreground mx-auto" />
            <p className="text-xs font-medium text-foreground">
              No Git repositories found yet
            </p>
            <p className="text-[11px] text-muted-foreground">
              Add a repository to inspect its{" "}
              <code className="font-mono">.worktreeinclude</code> and{" "}
              <code className="font-mono">.helix.yaml</code> hooks and manage
              trust.
            </p>
          </div>
        ) : (
          <div className="rounded-lg border border-border divide-y divide-border/60 overflow-hidden bg-card/30">
            {entries.map((entry) => {
              const { config } = entry;
              const hookCount =
                config.setupCommands.length + config.teardownCommands.length;
              const isConfirmingRevoke =
                confirmRevokeRepo === config.repoRoot;
              const isRevoking = revokingRepo === config.repoRoot;
              return (
                <div
                  key={config.repoRoot}
                  data-testid="trusted-repo-row"
                  className="px-3 py-2.5 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-medium text-foreground truncate">
                        {entry.projectName ||
                          config.repoRoot.split("/").pop() ||
                          config.repoRoot}
                      </span>
                      <TrustBadge status={config.trustStatus} />
                      {config.yamlSource && (
                        <Badge
                          variant="outline"
                          className="text-[10px] font-mono"
                        >
                          {config.yamlSource}
                        </Badge>
                      )}
                      {config.hasWorktreeinclude && (
                        <Badge
                          variant="outline"
                          className="text-[10px] font-mono"
                        >
                          .worktreeinclude
                        </Badge>
                      )}
                    </div>
                    <div className="font-mono text-[11px] text-muted-foreground truncate">
                      {config.repoRoot}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {hookCount > 0
                        ? `${config.setupCommands.length} setup · ${config.teardownCommands.length} teardown`
                        : "No shell hooks defined"}
                      {config.includePatterns.length > 0
                        ? ` · ${config.includePatterns.length} include patterns`
                        : ""}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {isConfirmingRevoke ? (
                      <>
                        <Button
                          type="button"
                          variant="destructive"
                          size="xs"
                          disabled={isRevoking}
                          onClick={() => void handleRevoke(entry)}
                        >
                          {isRevoking ? "Revoking…" : "Confirm"}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={isRevoking}
                          onClick={() => setConfirmRevokeRepo(null)}
                        >
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => openEditModal(entry)}
                          title="Inspect hooks and trust settings"
                        >
                          <Pencil className="h-3 w-3 mr-1" />
                          Manage
                        </Button>
                        {config.trusted && config.trustStatus === "trusted" && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="text-muted-foreground hover:text-destructive"
                            onClick={() =>
                              setConfirmRevokeRepo(config.repoRoot)
                            }
                            title="Revoke repository trust"
                          >
                            <ShieldOff className="h-3 w-3 mr-1" />
                            Revoke
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {modalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="manage-worktree-trust-title"
            data-testid="manage-worktree-trust-modal"
            onClick={(e) => {
              if (e.target === e.currentTarget && !savingTrust) {
                closeModal();
              }
            }}
          >
            <div className="w-full max-w-lg max-h-[85dvh] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
              <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card/60">
                <div className="flex items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-primary" />
                  <h2
                    id="manage-worktree-trust-title"
                    className="text-sm font-semibold"
                  >
                    Manage Worktree Hook Trust
                  </h2>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Close manage trust modal"
                  disabled={savingTrust}
                  onClick={closeModal}
                  className="h-7 w-7"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>

              <div className="flex-1 overflow-auto p-4 space-y-4">
                <div className="space-y-1.5">
                  <label
                    htmlFor="worktree-trust-project-select"
                    className="block text-xs font-medium text-foreground"
                  >
                    Repository
                  </label>
                  <SearchableConfigSelect
                    id="worktree-trust-project-select"
                    ariaLabel="Select repository"
                    optionName="Repository"
                    choices={projectChoices}
                    value={selectedChoice}
                    variant="compact"
                    triggerClassName="w-full h-9 px-2.5 rounded-md border-border text-xs"
                    onChange={(val) => {
                      setSelectedChoice(val);
                      if (val !== CUSTOM_REPO_SENTINEL) {
                        void inspectRepoDir(val);
                      } else {
                        setInspectedConfig(null);
                      }
                    }}
                  />
                </div>

                {selectedChoice === CUSTOM_REPO_SENTINEL && (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="worktree-custom-repo-path"
                      className="block text-xs font-medium text-foreground"
                    >
                      Repository Path
                    </label>
                    <div className="flex items-center gap-2">
                      <Input
                        id="worktree-custom-repo-path"
                        value={customPath}
                        onChange={(e) => setCustomPath(e.target.value)}
                        placeholder="/path/to/git/repository"
                        className="h-8 text-xs font-mono"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={!customPath.trim() || inspecting}
                        onClick={() => void inspectRepoDir(customPath)}
                      >
                        Inspect
                      </Button>
                    </div>
                  </div>
                )}

                {inspecting ? (
                  <div className="py-5 flex items-center justify-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Reading worktree config…</span>
                  </div>
                ) : inspectedConfig ? (
                  <div className="rounded-lg border border-border bg-card/40 p-3 space-y-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] truncate text-foreground">
                        {inspectedConfig.repoRoot}
                      </span>
                      <TrustBadge status={inspectedConfig.trustStatus} />
                    </div>

                    {inspectedConfig.setupCommands.length > 0 && (
                      <div className="space-y-1">
                        <div className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                          <Terminal className="h-3 w-3" />
                          <span>Setup Commands</span>
                        </div>
                        <div className="rounded border border-border/70 bg-muted/40 p-2 font-mono text-[11px] space-y-1">
                          {inspectedConfig.setupCommands.map((cmd, i) => (
                            <div key={`m-setup-${i}`} className="break-all">
                              $ {cmd}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {inspectedConfig.teardownCommands.length > 0 && (
                      <div className="space-y-1">
                        <div className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                          <Terminal className="h-3 w-3" />
                          <span>Teardown Commands</span>
                        </div>
                        <div className="rounded border border-border/70 bg-muted/40 p-2 font-mono text-[11px] space-y-1">
                          {inspectedConfig.teardownCommands.map((cmd, i) => (
                            <div key={`m-teardown-${i}`} className="break-all">
                              $ {cmd}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {inspectedConfig.setupCommands.length === 0 &&
                      inspectedConfig.teardownCommands.length === 0 && (
                        <p className="text-[11px] text-muted-foreground">
                          No <code className="font-mono">worktree.setup</code>{" "}
                          or{" "}
                          <code className="font-mono">worktree.teardown</code>{" "}
                          commands found in this repository.
                        </p>
                      )}
                  </div>
                ) : null}

                {modalError && (
                  <div
                    role="alert"
                    className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                  >
                    {modalError}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-border bg-card/40">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={savingTrust}
                  onClick={closeModal}
                >
                  Cancel
                </Button>
                {inspectedConfig?.trusted &&
                  inspectedConfig.trustStatus === "trusted" && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={savingTrust}
                      onClick={() => void handleSaveTrust(false)}
                    >
                      <ShieldOff className="h-3.5 w-3.5 mr-1.5" />
                      Revoke Trust
                    </Button>
                  )}
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={savingTrust || !effectiveRepoDir}
                  onClick={() => void handleSaveTrust(true)}
                  data-testid="modal-save-trust-btn"
                >
                  {savingTrust ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
                      Saving…
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 mr-1.5" />
                      Trust Repository
                    </>
                  )}
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
