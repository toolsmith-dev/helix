import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eye,
  FileCode2,
  FolderOpen,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  deleteAgentSkill,
  getAgentSkill,
  getAgentSkillsCatalogInjectionEnabled,
  importGitSkills,
  listAgentSkills,
  saveAgentSkill,
  setAgentSkillEnabled,
  setAgentSkillsCatalogInjectionEnabled,
} from "../api";
import { cn } from "../lib/utils";
import type { AgentSkill, SkillScope, SkillSource } from "../types";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export const AGENT_SKILLS_CHANGED_EVENT = "helix:agent-skills-changed";

export function notifyAgentSkillsChanged() {
  window.dispatchEvent(new CustomEvent(AGENT_SKILLS_CHANGED_EVENT));
}

export interface AgentSkillsPanelProps {
  mode: "global" | "project";
  projectId?: string;
  workingDir?: string;
}

const MAX_SKILL_NAME_LEN = 64;
const MAX_SKILL_DESCRIPTION_LEN = 1024;
const MAX_SKILL_COMPATIBILITY_LEN = 500;

function formatSourceBadge(source: SkillSource): string {
  switch (source) {
    case "agents":
      return ".agents";
    case "agents_config":
      return ".config/agents";
    case "claude":
      return ".claude";
    case "codex":
      return ".codex";
    case "gemini":
      return ".gemini";
    case "opencode":
      return ".opencode";
    case "goose":
      return ".goose";
    default:
      return source;
  }
}

function slugifySkillName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .slice(0, MAX_SKILL_NAME_LEN);
}

function validateSkillNameClient(name: string): string | null {
  if (!name) return "Skill name is required.";
  if (name.length > MAX_SKILL_NAME_LEN) {
    return `Skill name cannot exceed ${MAX_SKILL_NAME_LEN} characters.`;
  }
  if (name.startsWith("-") || name.endsWith("-")) {
    return "Skill name cannot start or end with '-'.";
  }
  if (name.includes("--")) {
    return "Skill name cannot contain consecutive hyphens ('--').";
  }
  if (!/^[a-z0-9-]+$/.test(name)) {
    return "Skill name must contain only lowercase letters (a-z), digits (0-9), and hyphens ('-').";
  }
  return null;
}

function parsePathsInput(raw: string): string[] {
  return raw
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter(Boolean);
}

type ModalMode = "create" | "edit" | "view";

export default function AgentSkillsPanel({
  mode,
  projectId,
  workingDir,
}: AgentSkillsPanelProps) {
  const effectiveProjectId = mode === "project" ? (projectId ?? null) : null;
  const hasWorkingDir = Boolean(workingDir?.trim());
  const canCreateInMode = mode === "global" || hasWorkingDir;

  const [skills, setSkills] = useState<AgentSkill[]>([]);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importUrl, setImportUrl] = useState("");
  const importUrlRef = useRef<HTMLInputElement | null>(null);

  const handleImportGitSkills = async (e: React.FormEvent) => {
    e.preventDefault();
    setImportError(null);
    setImporting(true);
    try {
      await importGitSkills(importUrl.trim());
      await load();
      notifyAgentSkillsChanged();
      setImportUrl("");
      setImportError(null);
    } catch (err) {
      setImportError(String(err));
    } finally {
      setImporting(false);
    }
  };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [catalogInjectionEnabled, setCatalogInjectionEnabled] = useState(false);
  const [togglingCatalogInjection, setTogglingCatalogInjection] =
    useState(false);

  // Modal state
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalMode, setModalMode] = useState<ModalMode>("create");
  const [modalLoading, setModalLoading] = useState(false);
  const [modalScope, setModalScope] = useState<SkillScope>(
    mode === "project" ? "project" : "global",
  );
  const [originalName, setOriginalName] = useState<string | null>(null);
  const [viewedSkill, setViewedSkill] = useState<AgentSkill | null>(null);

  // Form fields
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [license, setLicense] = useState("");
  const [compatibility, setCompatibility] = useState("");
  const [allowedTools, setAllowedTools] = useState("");
  const [pathsText, setPathsText] = useState("");
  const [disableModelInvocation, setDisableModelInvocation] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [list, catalogEnabled] = await Promise.all([
        listAgentSkills(effectiveProjectId),
        mode === "global"
          ? getAgentSkillsCatalogInjectionEnabled().catch(() => false)
          : Promise.resolve(false),
      ]);
      setSkills(list);
      if (mode === "global") {
        setCatalogInjectionEnabled(Boolean(catalogEnabled));
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [effectiveProjectId, mode]);

  const handleToggleCatalogInjection = async () => {
    const next = !catalogInjectionEnabled;
    setTogglingCatalogInjection(true);
    setError(null);
    setCatalogInjectionEnabled(next);
    try {
      await setAgentSkillsCatalogInjectionEnabled(next);
    } catch (err) {
      setCatalogInjectionEnabled(!next);
      setError(String(err));
    } finally {
      setTogglingCatalogInjection(false);
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  const resetModalForm = useCallback(() => {
    setName("");
    setDescription("");
    setBody("");
    setLicense("");
    setCompatibility("");
    setAllowedTools("");
    setPathsText("");
    setDisableModelInvocation(false);
    setShowAdvanced(false);
    setOriginalName(null);
    setViewedSkill(null);
    setModalError(null);
    setModalLoading(false);
  }, []);

  const closeModal = useCallback(() => {
    setIsModalOpen(false);
    resetModalForm();
  }, [resetModalForm]);

  useEffect(() => {
    if (!isModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        closeModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isModalOpen, closeModal]);

  const populateFormFromSkill = (skill: AgentSkill) => {
    setName(skill.name);
    setDescription(skill.description);
    setBody(skill.body ?? "");
    setLicense(skill.license ?? "");
    setCompatibility(skill.compatibility ?? "");
    setAllowedTools(skill.allowedTools ?? "");
    setPathsText((skill.paths ?? []).join("\n"));
    setDisableModelInvocation(Boolean(skill.disableModelInvocation));
    setShowAdvanced(
      Boolean(
        skill.license ||
          skill.compatibility ||
          skill.allowedTools ||
          (skill.paths && skill.paths.length > 0) ||
          skill.disableModelInvocation,
      ),
    );
  };

  const openAddModal = () => {
    if (!canCreateInMode) return;
    resetModalForm();
    setModalMode("create");
    setModalScope(mode === "project" ? "project" : "global");
    setIsModalOpen(true);
  };

  const openSkillModal = async (skill: AgentSkill, targetMode: "edit" | "view") => {
    resetModalForm();
    setModalMode(targetMode);
    setModalScope(skill.scope);
    setOriginalName(targetMode === "edit" ? skill.name : null);
    setViewedSkill(skill);
    populateFormFromSkill(skill);
    setIsModalOpen(true);

    setModalLoading(true);
    try {
      const full = await getAgentSkill(skill.skillKey, effectiveProjectId);
      setViewedSkill(full);
      populateFormFromSkill(full);
    } catch (err) {
      setModalError(String(err));
    } finally {
      setModalLoading(false);
    }
  };

  const handleDuplicateToWritable = () => {
    const targetScope: SkillScope =
      mode === "project" && hasWorkingDir ? "project" : "global";
    setModalMode("create");
    setModalScope(targetScope);
    setOriginalName(null);
    setViewedSkill(null);
    setModalError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (modalMode === "view") return;

    setModalError(null);
    const trimmedName = name.trim();
    const nameErr = validateSkillNameClient(trimmedName);
    if (nameErr) {
      setModalError(nameErr);
      return;
    }

    const trimmedDesc = description.trim();
    if (!trimmedDesc) {
      setModalError("Skill description is required.");
      return;
    }
    if (trimmedDesc.length > MAX_SKILL_DESCRIPTION_LEN) {
      setModalError(
        `Skill description cannot exceed ${MAX_SKILL_DESCRIPTION_LEN} characters.`,
      );
      return;
    }

    const trimmedCompat = compatibility.trim();
    if (trimmedCompat.length > MAX_SKILL_COMPATIBILITY_LEN) {
      setModalError(
        `Compatibility cannot exceed ${MAX_SKILL_COMPATIBILITY_LEN} characters.`,
      );
      return;
    }

    setSaving(true);
    try {
      await saveAgentSkill({
        scope: modalScope,
        projectId: modalScope === "project" ? effectiveProjectId : null,
        name: trimmedName,
        description: trimmedDesc,
        body,
        license: license.trim() || null,
        compatibility: trimmedCompat || null,
        allowedTools: allowedTools.trim() || null,
        paths: parsePathsInput(pathsText),
        metadata: viewedSkill?.metadata ?? {},
        disableModelInvocation,
        originalName: modalMode === "edit" ? originalName : null,
      });
      closeModal();
      await load();
      notifyAgentSkillsChanged();
    } catch (err) {
      setModalError(String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (skill: AgentSkill) => {
    setError(null);
    setTogglingKey(skill.skillKey);
    try {
      await setAgentSkillEnabled(
        skill.skillKey,
        !skill.enabled,
        effectiveProjectId,
      );
      await load();
      notifyAgentSkillsChanged();
    } catch (err) {
      setError(String(err));
    } finally {
      setTogglingKey(null);
    }
  };

  const handleConfirmDelete = async (skill: AgentSkill) => {
    setError(null);
    setDeletingKey(skill.skillKey);
    try {
      await deleteAgentSkill(
        skill.scope,
        skill.name,
        skill.scope === "project" ? effectiveProjectId : null,
      );
      setConfirmDeleteKey(null);
      await load();
      notifyAgentSkillsChanged();
    } catch (err) {
      setError(String(err));
    } finally {
      setDeletingKey(null);
    }
  };

  const modalTitle =
    modalMode === "create"
      ? "Add Agent Skill"
      : modalMode === "edit"
        ? `Edit /${originalName ?? name}`
        : `View /${viewedSkill?.name ?? name}`;

  const modalStorageHint =
    modalScope === "project"
      ? `${workingDir?.trim() || "<working_dir>"}/.agents/skills/${name || "<name>"}/SKILL.md`
      : `~/.agents/skills/${name || "<name>"}/SKILL.md`;

  const isReadOnly = modalMode === "view";

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 border-b border-border/60 pb-3">
        <div className="space-y-0.5 min-w-0">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-violet-600 dark:text-violet-400 shrink-0" />
            <h4 className="text-sm font-medium text-foreground">
              {mode === "project" ? "Agent Skills (SKILL.md)" : "Global Agent Skills"}
            </h4>
          </div>
          <p className="text-xs text-muted-foreground">
            {mode === "project"
              ? "Discovered project and inherited global SKILL.md packages. New project skills are saved to .agents/skills/ and work across ACP agents."
              : "Manage reusable agentskills.io SKILL.md packages across ~/.agents/skills/ and vendor skill directories. Invoke enabled skills with $skill-name in chat."}
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void load()}
            disabled={loading}
            aria-label="Refresh skills"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            <span className="hidden sm:inline">Refresh</span>
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={openAddModal}
            disabled={!canCreateInMode}
            title={
              !canCreateInMode
                ? "Configure a project working directory to add project skills"
                : undefined
            }
          >
            <Plus className="h-3.5 w-3.5" />
            Add Skill
          </Button>
          {mode === "global" && (
            <Button
              type="button"
              size="sm"
              aria-label="Import from Git"
              onClick={() => {
                setImportError(null);
                importUrlRef.current?.focus();
              }}
              disabled={importing}
            >
              <Download className={cn("h-3.5 w-3.5", importing && "animate-spin")} />
              Import from Git
            </Button>
          )}
        </div>
      </div>

      {mode === "global" && (
        <div className="rounded-lg border border-border/70 bg-background/60 p-3 flex items-start justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <div className="text-xs font-medium text-foreground">
              Import skills from a Git repository
            </div>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              Clone a public Git repo containing <code className="font-mono text-[10px] bg-muted px-1 py-0.5 rounded">SKILL.md</code>
              packages (e.g.{" "}
              <a
                href="https://github.com/obra/superpowers"
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-2 hover:text-violet-500"
              >
                https://github.com/obra/superpowers
              </a>
              ), and save each skill to global agent skills so any agent can
              activate it with <code className="font-mono text-[10px] bg-muted px-1 py-0.5 rounded">$skill-name</code>.
            </p>
          </div>
          <form onSubmit={handleImportGitSkills} className="flex items-center gap-1.5 shrink-0">
            <Input
              id="import-git-url"
              type="url"
              value={importUrl}
              placeholder="https://github.com/obra/superpowers"
              disabled={importing}
              aria-label="Git repository URL"
              onChange={(e) => setImportUrl(e.target.value)}
              ref={importUrlRef}
              className="w-64 text-xs h-8"
            />
            <Button type="submit" size="sm" disabled={importing || !importUrl.trim()}>
              {importing ? "Importing..." : "Import"}
            </Button>
          </form>
        </div>
      )}

      {mode === "global" && importError && (
        <div className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30" role="alert">
          {importError}
        </div>
      )}

      {mode === "global" && (
        <div className="rounded-lg border border-border/70 bg-background/60 p-3 flex items-start justify-between gap-3">
          <div className="space-y-0.5 min-w-0">
            <div className="text-xs font-medium text-foreground">
              Include skills catalog in new sessions
            </div>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              When enabled, Helix prepends a lightweight{" "}
              <code className="font-mono text-[10px] bg-muted px-1 py-0.5 rounded">
                &lt;available_skills&gt;
              </code>{" "}
              index on the first prompt of local ACP sessions so agents can
              discover skills automatically. Disabled by default; explicit{" "}
              <code className="font-mono text-[10px] bg-muted px-1 py-0.5 rounded">
                $skill-name
              </code>{" "}
              invocations always work.
            </p>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={catalogInjectionEnabled}
            aria-label="Include skills catalog in new sessions"
            disabled={togglingCatalogInjection}
            onClick={() => void handleToggleCatalogInjection()}
            className={cn(
              "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:cursor-not-allowed mt-0.5",
              catalogInjectionEnabled
                ? "bg-primary border-primary"
                : "bg-muted border-border",
            )}
          >
            <span
              className={cn(
                "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
                catalogInjectionEnabled ? "translate-x-4" : "translate-x-0.5",
              )}
            />
          </button>
        </div>
      )}

      {mode === "project" && !hasWorkingDir && (
        <div className="p-2.5 text-xs rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/30 flex items-center gap-2">
          <FolderOpen className="h-3.5 w-3.5 shrink-0" />
          <span>
            Set a project working directory in Configuration to discover or add
            project-scoped <code className="font-mono">.agents/skills/</code>{" "}
            packages. Global skills are still shown below.
          </span>
        </div>
      )}

      {!isModalOpen && error && (
        <div
          className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30"
          role="alert"
        >
          {error}
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Discovered Skills ({skills.length})
          </h4>
        </div>

        {loading ? (
          <div className="text-xs text-muted-foreground py-6 text-center">
            Scanning skill directories...
          </div>
        ) : skills.length === 0 ? (
          <div className="py-8 px-4 text-center space-y-2.5 rounded-lg border border-dashed border-border/70">
            <p className="text-xs text-muted-foreground">
              No Agent Skills discovered yet. Create a portable{" "}
              <code className="font-mono text-[11px] bg-muted px-1 py-0.5 rounded">
                SKILL.md
              </code>{" "}
              package to share workflows with Claude, Codex, Gemini, and other
              ACP agents.
            </p>
            {canCreateInMode && (
              <Button type="button" size="sm" onClick={openAddModal}>
                <Plus className="h-3.5 w-3.5" />
                Add your first skill
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            {skills.map((skill) => {
              const isConfirmingDelete = confirmDeleteKey === skill.skillKey;
              const isToggling = togglingKey === skill.skillKey;
              const isDeleting = deletingKey === skill.skillKey;
              const scriptsCount = skill.resources?.scripts?.length ?? 0;
              const refsCount = skill.resources?.references?.length ?? 0;
              const assetsCount = skill.resources?.assets?.length ?? 0;
              const hasWarnings = (skill.warnings?.length ?? 0) > 0;

              return (
                <div
                  key={skill.skillKey}
                  className={cn(
                    "rounded-lg border border-border/70 bg-background/60 p-3 space-y-2 transition-opacity",
                    (!skill.enabled || skill.shadowedBy) && "opacity-70",
                  )}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-mono text-xs font-semibold text-foreground">
                          /{skill.name}
                        </span>
                        <Badge
                          variant="outline"
                          className="text-[10px] px-1.5 py-0"
                        >
                          {skill.scope === "project" ? "Project" : "Global"}
                        </Badge>
                        <Badge
                          variant="secondary"
                          className="text-[10px] px-1.5 py-0 font-mono"
                        >
                          {formatSourceBadge(skill.source)}
                        </Badge>
                        {!skill.isWritable && (
                          <Badge
                            variant="outline"
                            className="text-[10px] px-1.5 py-0 text-muted-foreground"
                          >
                            Read-only
                          </Badge>
                        )}
                        {skill.shadowedBy && (
                          <Badge
                            variant="outline"
                            className="text-[10px] px-1.5 py-0 border-amber-500/40 text-amber-700 dark:text-amber-300"
                            title={`Shadowed by ${skill.shadowedBy}`}
                          >
                            Shadowed
                          </Badge>
                        )}
                        {skill.disableModelInvocation && (
                          <Badge
                            variant="outline"
                            className="text-[10px] px-1.5 py-0 text-muted-foreground"
                            title="Only invoked explicitly via $skill-name"
                          >
                            Manual only
                          </Badge>
                        )}
                      </div>

                      {skill.description ? (
                        <p className="text-xs text-muted-foreground break-words">
                          {skill.description}
                        </p>
                      ) : (
                        <p className="text-xs text-muted-foreground italic">
                          No description provided.
                        </p>
                      )}

                      {(scriptsCount > 0 ||
                        refsCount > 0 ||
                        assetsCount > 0 ||
                        hasWarnings) && (
                        <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                          {scriptsCount > 0 && (
                            <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-mono">
                              <FileCode2 className="h-3 w-3" />
                              {scriptsCount} script{scriptsCount === 1 ? "" : "s"}
                            </span>
                          )}
                          {refsCount > 0 && (
                            <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-mono">
                              {refsCount} reference{refsCount === 1 ? "" : "s"}
                            </span>
                          )}
                          {assetsCount > 0 && (
                            <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground font-mono">
                              {assetsCount} asset{assetsCount === 1 ? "" : "s"}
                            </span>
                          )}
                          {hasWarnings && (
                            <span
                              className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300"
                              title={skill.warnings.join("\n")}
                            >
                              <AlertTriangle className="h-3 w-3" />
                              {skill.warnings.length} warning
                              {skill.warnings.length === 1 ? "" : "s"}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={skill.enabled}
                        aria-label={`Toggle /${skill.name}`}
                        disabled={isToggling}
                        onClick={() => void handleToggleEnabled(skill)}
                        className={cn(
                          "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:cursor-not-allowed",
                          skill.enabled
                            ? "bg-primary border-primary"
                            : "bg-muted border-border",
                        )}
                      >
                        <span
                          className={cn(
                            "inline-block h-3.5 w-3.5 rounded-full bg-background shadow-sm transition-transform",
                            skill.enabled ? "translate-x-4" : "translate-x-0.5",
                          )}
                        />
                      </button>

                      {skill.isWritable ? (
                        <button
                          type="button"
                          aria-label={`Edit /${skill.name}`}
                          onClick={() => void openSkillModal(skill, "edit")}
                          className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          aria-label={`View /${skill.name}`}
                          onClick={() => void openSkillModal(skill, "view")}
                          className="p-1.5 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
                        >
                          <Eye className="h-3.5 w-3.5" />
                        </button>
                      )}

                      {skill.isWritable && (
                        <button
                          type="button"
                          aria-label={`Delete /${skill.name}`}
                          onClick={() =>
                            setConfirmDeleteKey((prev) =>
                              prev === skill.skillKey ? null : skill.skillKey,
                            )
                          }
                          className="p-1.5 rounded hover:bg-destructive/15 text-muted-foreground hover:text-destructive transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {isConfirmingDelete && (
                    <div className="pt-2 border-t border-border/60 flex items-center justify-between gap-2 text-xs">
                      <span className="text-destructive">
                        Delete <code className="font-mono">/{skill.name}</code>{" "}
                        and its directory from disk?
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => setConfirmDeleteKey(null)}
                          disabled={isDeleting}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          onClick={() => void handleConfirmDelete(skill)}
                          disabled={isDeleting}
                        >
                          {isDeleting ? "Deleting..." : "Confirm Delete"}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {isModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-xs p-2 sm:p-4"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeModal();
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={modalTitle}
              className="w-full max-w-2xl max-h-[92dvh] sm:max-h-[88dvh] flex flex-col bg-card text-card-foreground border border-border rounded-xl shadow-2xl overflow-hidden"
            >
              <div className="px-4 sm:px-5 py-3.5 sm:py-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="h-8 w-8 rounded-lg bg-violet-500/15 text-violet-600 dark:text-violet-400 flex items-center justify-center shrink-0">
                    <Sparkles className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold truncate">
                      {modalTitle}
                    </h3>
                    <p className="text-[11px] text-muted-foreground font-mono truncate">
                      {isReadOnly && viewedSkill
                        ? viewedSkill.filePath
                        : modalStorageHint}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="Close skill dialog"
                  onClick={closeModal}
                  className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <form
                onSubmit={handleSubmit}
                className="flex-1 min-h-0 flex flex-col overflow-hidden"
              >
                <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-4">
                  {modalError && (
                    <div
                      className="p-2.5 text-xs rounded-md bg-destructive/15 text-destructive border border-destructive/30"
                      role="alert"
                    >
                      {modalError}
                    </div>
                  )}

                  {modalLoading && (
                    <div className="text-xs text-muted-foreground">
                      Loading SKILL.md content...
                    </div>
                  )}

                  {isReadOnly && viewedSkill && viewedSkill.warnings.length > 0 && (
                    <div className="p-2.5 text-xs rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/30 space-y-1">
                      <div className="font-semibold flex items-center gap-1.5">
                        <AlertTriangle className="h-3.5 w-3.5" />
                        Frontmatter warnings
                      </div>
                      <ul className="list-disc pl-4 space-y-0.5">
                        {viewedSkill.warnings.map((w, idx) => (
                          <li key={idx}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <label
                      htmlFor="agent-skill-name"
                      className="block text-xs font-medium text-foreground"
                    >
                      Skill Name
                    </label>
                    <Input
                      id="agent-skill-name"
                      type="text"
                      value={name}
                      readOnly={isReadOnly}
                      disabled={isReadOnly || saving}
                      placeholder="e.g. code-review"
                      onChange={(e) => {
                        const raw = e.target.value;
                        setName(
                          modalMode === "create" ? slugifySkillName(raw) : raw,
                        );
                      }}
                      className="font-mono text-xs"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      Lowercase letters, digits, and single hyphens (1–64 chars).
                      Used as the folder name and{" "}
                      <code className="font-mono">/{name || "skill-name"}</code>{" "}
                      slash command.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="agent-skill-description"
                      className="block text-xs font-medium text-foreground"
                    >
                      Description
                    </label>
                    <textarea
                      id="agent-skill-description"
                      rows={2}
                      value={description}
                      readOnly={isReadOnly}
                      disabled={isReadOnly || saving}
                      maxLength={MAX_SKILL_DESCRIPTION_LEN}
                      placeholder="What this skill does and when agents should activate it..."
                      onChange={(e) => setDescription(e.target.value)}
                      className="w-full px-3 py-2 rounded-md border border-border bg-background text-xs focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-70"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label
                      htmlFor="agent-skill-body"
                      className="block text-xs font-medium text-foreground"
                    >
                      Instructions (SKILL.md Markdown Body)
                    </label>
                    <textarea
                      id="agent-skill-body"
                      rows={8}
                      value={body}
                      readOnly={isReadOnly}
                      disabled={isReadOnly || saving}
                      placeholder="# Steps&#10;1. Inspect the relevant files...&#10;2. Run verification checks..."
                      onChange={(e) => setBody(e.target.value)}
                      className="w-full px-3 py-2 rounded-md border border-border bg-background font-mono text-xs focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-70"
                    />
                  </div>

                  {isReadOnly &&
                    viewedSkill &&
                    (viewedSkill.resources.scripts.length > 0 ||
                      viewedSkill.resources.references.length > 0 ||
                      viewedSkill.resources.assets.length > 0) && (
                      <div className="rounded-lg border border-border/70 bg-muted/20 p-3 space-y-1.5">
                        <div className="text-xs font-medium text-foreground">
                          Bundled Resources
                        </div>
                        <div className="space-y-1 text-[11px] font-mono text-muted-foreground">
                          {[
                            ...viewedSkill.resources.scripts,
                            ...viewedSkill.resources.references,
                            ...viewedSkill.resources.assets,
                          ].map((rel) => (
                            <div key={rel}>{rel}</div>
                          ))}
                        </div>
                      </div>
                    )}

                  <div className="rounded-lg border border-border/60 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowAdvanced((v) => !v)}
                      className="w-full px-3 py-2 flex items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted/30 transition-colors"
                    >
                      <span>Advanced Frontmatter Options</span>
                      {showAdvanced ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                    </button>

                    {showAdvanced && (
                      <div className="px-3 pb-3 pt-1 space-y-3 border-t border-border/60">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div className="space-y-1">
                            <label
                              htmlFor="agent-skill-license"
                              className="block text-[11px] font-medium text-foreground"
                            >
                              License
                            </label>
                            <Input
                              id="agent-skill-license"
                              type="text"
                              value={license}
                              readOnly={isReadOnly}
                              disabled={isReadOnly || saving}
                              placeholder="e.g. MIT"
                              onChange={(e) => setLicense(e.target.value)}
                              className="text-xs h-8"
                            />
                          </div>
                          <div className="space-y-1">
                            <label
                              htmlFor="agent-skill-allowed-tools"
                              className="block text-[11px] font-medium text-foreground"
                            >
                              Allowed Tools
                            </label>
                            <Input
                              id="agent-skill-allowed-tools"
                              type="text"
                              value={allowedTools}
                              readOnly={isReadOnly}
                              disabled={isReadOnly || saving}
                              placeholder="e.g. Bash(git:*) Read"
                              onChange={(e) => setAllowedTools(e.target.value)}
                              className="text-xs font-mono h-8"
                            />
                          </div>
                        </div>

                        <div className="space-y-1">
                          <label
                            htmlFor="agent-skill-compatibility"
                            className="block text-[11px] font-medium text-foreground"
                          >
                            Compatibility
                          </label>
                          <Input
                            id="agent-skill-compatibility"
                            type="text"
                            value={compatibility}
                            readOnly={isReadOnly}
                            disabled={isReadOnly || saving}
                            maxLength={MAX_SKILL_COMPATIBILITY_LEN}
                            placeholder="e.g. Requires git and node >= 20"
                            onChange={(e) => setCompatibility(e.target.value)}
                            className="text-xs h-8"
                          />
                        </div>

                        <div className="space-y-1">
                          <label
                            htmlFor="agent-skill-paths"
                            className="block text-[11px] font-medium text-foreground"
                          >
                            Path Globs (comma or newline separated)
                          </label>
                          <textarea
                            id="agent-skill-paths"
                            rows={2}
                            value={pathsText}
                            readOnly={isReadOnly}
                            disabled={isReadOnly || saving}
                            placeholder="*.rs, src/**/*.ts"
                            onChange={(e) => setPathsText(e.target.value)}
                            className="w-full px-2.5 py-1.5 rounded-md border border-border bg-background font-mono text-xs focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-70"
                          />
                        </div>

                        <label className="flex items-center gap-2 text-xs text-foreground cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={disableModelInvocation}
                            disabled={isReadOnly || saving}
                            onChange={(e) =>
                              setDisableModelInvocation(e.target.checked)
                            }
                            className="rounded border-border"
                          />
                          <span>
                            Disable automatic model invocation (explicit{" "}
                            <code className="font-mono">$skill-name</code> only)
                          </span>
                        </label>
                      </div>
                    )}
                  </div>
                </div>

                <div className="px-4 sm:px-5 py-3 border-t border-border bg-muted/20 flex items-center justify-between gap-2 shrink-0">
                  <div>
                    {isReadOnly && (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        onClick={handleDuplicateToWritable}
                      >
                        <Copy className="h-3.5 w-3.5" />
                        Duplicate to .agents/skills
                      </Button>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={closeModal}
                    >
                      {isReadOnly ? "Close" : "Cancel"}
                    </Button>
                    {!isReadOnly && (
                      <Button
                        type="submit"
                        size="sm"
                        disabled={saving || modalLoading}
                      >
                        {saving ? "Saving..." : "Save Skill"}
                      </Button>
                    )}
                  </div>
                </div>
              </form>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
