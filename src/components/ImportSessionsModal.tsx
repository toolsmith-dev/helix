import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Check,
  CheckCircle2,
  Download,
  FolderOpen,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type {
  DiscoveredExternalSession,
  ExternalSessionPreview,
  ImportExternalSessionsResult,
  ImportSource,
  Project,
} from "../types";
import {
  discoverExternalSessions,
  importExternalSessions,
  previewExternalSession,
} from "../api";
import SearchableConfigSelect from "./SearchableConfigSelect";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Badge } from "./ui/badge";
import { cn } from "../lib/utils";

interface ImportSessionsModalProps {
  projects: Project[];
  onClose: () => void;
  onImported: (result: ImportExternalSessionsResult) => void;
}

const SOURCE_TABS = [
  { id: "all" as const, labelKey: "importSessions.sources.all" as const },
  { id: "claude_code" as const, labelKey: "importSessions.sources.claudeCode" as const },
  { id: "codex" as const, labelKey: "importSessions.sources.codex" as const },
  { id: "gemini_cli" as const, labelKey: "importSessions.sources.geminiCli" as const },
] as const;

export function importSourceLabel(source: ImportSource): string {
  switch (source) {
    case "claude_code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "gemini_cli":
      return "Gemini CLI";
  }
}

export default function ImportSessionsModal({
  projects,
  onClose,
  onImported,
}: ImportSessionsModalProps) {
  const { t } = useTranslation("modals");
  const [sourceFilter, setSourceFilter] = useState<"all" | ImportSource>("all");
  const [projectPathFilter, setProjectPathFilter] = useState<string>("__all__");
  const [search, setSearch] = useState("");
  const [sessions, setSessions] = useState<DiscoveredExternalSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedPaths, setSelectedPaths] = useState<Record<string, boolean>>({});
  const [activeSession, setActiveSession] = useState<DiscoveredExternalSession | null>(null);
  const [preview, setPreview] = useState<ExternalSessionPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // Target project: "__auto__" (match by workingDir), "__quick__" (Quick Chat), or project.id
  const [targetProject, setTargetProject] = useState<string>("__auto__");
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<ImportExternalSessionsResult | null>(null);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const rawList = await discoverExternalSessions({
        source: sourceFilter === "all" ? null : sourceFilter,
        limit: 200,
      });
      const list: DiscoveredExternalSession[] = Array.isArray(rawList)
        ? rawList
        : [];
      setSessions(list);
      setActiveSession((prev) => {
        if (prev && list.some((s) => s.sourcePath === prev.sourcePath)) {
          return prev;
        }
        return list[0] ?? null;
      });
    } catch (err) {
      setError(String(err));
      setSessions([]);
    } finally {
      setLoading(false);
    }
  }, [sourceFilter]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector('[data-searchable-select-popover="true"]')) {
          return;
        }
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!activeSession) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    void previewExternalSession(activeSession.source, activeSession.sourcePath)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setPreview(null);
          setPreviewError(String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSession]);

  const distinctProjectPaths = useMemo(() => {
    const set = new Set<string>();
    for (const s of sessions) {
      if (s.projectPath && s.projectPath.trim()) {
        set.add(s.projectPath.trim());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (
        projectPathFilter !== "__all__" &&
        (s.projectPath?.trim() ?? "") !== projectPathFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.previewSnippet.toLowerCase().includes(q) ||
        (s.projectPath?.toLowerCase().includes(q) ?? false) ||
        s.sourceSessionId.toLowerCase().includes(q)
      );
    });
  }, [sessions, projectPathFilter, search]);

  const selectedItems = useMemo(
    () => sessions.filter((s) => selectedPaths[s.sourcePath]),
    [sessions, selectedPaths],
  );

  const toggleSelect = (path: string) => {
    setSelectedPaths((prev) => {
      const next = { ...prev };
      if (next[path]) {
        delete next[path];
      } else {
        next[path] = true;
      }
      return next;
    });
  };

  const allVisibleSelected =
    filteredSessions.length > 0 &&
    filteredSessions.every((s) => Boolean(selectedPaths[s.sourcePath]));

  const toggleSelectAllVisible = () => {
    setSelectedPaths((prev) => {
      const next = { ...prev };
      if (allVisibleSelected) {
        for (const s of filteredSessions) {
          delete next[s.sourcePath];
        }
      } else {
        for (const s of filteredSessions) {
          next[s.sourcePath] = true;
        }
      }
      return next;
    });
  };

  const handleImport = async () => {
    if (selectedItems.length === 0 || importing) return;
    setImporting(true);
    setError(null);
    setImportResult(null);
    try {
      const res = await importExternalSessions({
        items: selectedItems.map((s) => ({
          source: s.source,
          sourcePath: s.sourcePath,
        })),
        projectId:
          targetProject === "__auto__" || targetProject === "__quick__"
            ? null
            : targetProject,
        matchProjectByPath: targetProject === "__auto__",
      });
      setImportResult(res);
      if (res.imported.length > 0) {
        onImported(res);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setImporting(false);
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      data-import-sessions-modal="true"
      className="fixed inset-0 z-[70] bg-black/60 backdrop-blur-xs flex items-center justify-center p-3"
      role="dialog"
      aria-modal="true"
      aria-label={t("importSessions.dialogAria")}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-4xl h-[82dvh] max-h-[720px] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border bg-card/60 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Download className="h-4 w-4 text-primary shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground truncate">
                {t("importSessions.title")}
              </h2>
              <p className="text-[11px] text-muted-foreground truncate">
                {t("importSessions.subtitle")}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("importSessions.refreshAria")}
              onClick={() => void loadSessions()}
              disabled={loading}
              className="h-7 w-7"
            >
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={t("importSessions.closeAria")}
              onClick={onClose}
              className="h-7 w-7"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Filter bar */}
        <div className="px-4 py-2.5 border-b border-border bg-card/30 flex flex-wrap items-center gap-2 shrink-0">
          <div
            className="flex items-center gap-1"
            role="tablist"
            aria-label={t("importSessions.historySourceAria")}
          >
            {SOURCE_TABS.map((tab) => {
              const active = sourceFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => {
                    setSourceFilter(tab.id);
                    setProjectPathFilter("__all__");
                  }}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                    active
                      ? "bg-primary/15 text-primary border border-primary/30"
                      : "text-muted-foreground hover:text-foreground hover:bg-muted/60 border border-transparent",
                  )}
                >
                  {t(tab.labelKey)}
                </button>
              );
            })}
          </div>

          <div className="flex-1 min-w-[160px] relative">
            <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-2" />
            <Input
              aria-label={t("importSessions.filterSearchAria")}
              placeholder={t("importSessions.filterSearchPlaceholder")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="h-7 pl-8 text-xs"
            />
          </div>

          <div className="w-52 shrink-0">
            <SearchableConfigSelect
              ariaLabel={t("importSessions.filterProjectPathAria")}
              optionName={t("importSessions.projectPathOptionName")}
              value={projectPathFilter}
              onChange={setProjectPathFilter}
              variant="compact"
              triggerClassName="h-7 text-xs"
              choices={[
                { value: "__all__", name: t("importSessions.allProjectPaths") },
                ...distinctProjectPaths.map((p) => ({ value: p, name: p })),
              ]}
            />
          </div>
        </div>

        {error && (
          <div className="mx-4 mt-2.5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive shrink-0">
            {error}
          </div>
        )}

        {importResult && (
          <div
            role="status"
            className="mx-4 mt-2.5 flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400 shrink-0"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>
              {t("importSessions.importedSummary", {
                count: importResult.imported.length,
              })}
              {importResult.skipped > 0
                ? ` ${t("importSessions.skippedSuffix", { count: importResult.skipped })}`
                : ""}
              {importResult.errors.length > 0
                ? ` ${t("importSessions.errorsSuffix", { count: importResult.errors.length })}`
                : ""}
              .
            </span>
          </div>
        )}

        {/* Split body: Session list (left) + Conversation preview (right) */}
        <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] divide-y md:divide-y-0 md:divide-x divide-border">
          {/* Left: Discovered sessions list */}
          <div className="flex flex-col min-h-0">
            <div className="flex items-center justify-between px-3 py-1.5 border-b border-border/70 bg-muted/20 text-[11px] text-muted-foreground shrink-0">
              <span>
                {t("importSessions.foundCount", {
                  count: filteredSessions.length,
                })}
              </span>
              {filteredSessions.length > 0 && (
                <button
                  type="button"
                  onClick={toggleSelectAllVisible}
                  className="text-primary hover:underline font-medium"
                >
                  {allVisibleSelected
                    ? t("importSessions.deselectAll")
                    : t("importSessions.selectAll")}
                </button>
              )}
            </div>

            <div className="flex-1 overflow-y-auto divide-y divide-border/60">
              {loading ? (
                <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {t("importSessions.scanning")}
                </div>
              ) : filteredSessions.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-1.5 px-6 py-12 text-center text-xs text-muted-foreground">
                  <FolderOpen className="h-6 w-6 opacity-50" />
                  <p className="font-medium text-foreground/80">
                    {t("importSessions.emptyTitle")}
                  </p>
                  <p>{t("importSessions.emptyDescription")}</p>
                </div>
              ) : (
                filteredSessions.map((sess) => {
                  const isChecked = Boolean(selectedPaths[sess.sourcePath]);
                  const isActive = activeSession?.sourcePath === sess.sourcePath;
                  return (
                    <div
                      key={sess.sourcePath}
                      onClick={() => setActiveSession(sess)}
                      className={cn(
                        "flex items-start gap-2.5 px-3 py-2.5 cursor-pointer transition-colors",
                        isActive ? "bg-primary/10" : "hover:bg-muted/40",
                      )}
                    >
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={isChecked}
                        aria-label={t("importSessions.selectSessionAria", {
                          title: sess.title,
                        })}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSelect(sess.sourcePath);
                        }}
                        className={cn(
                          "mt-0.5 h-4 w-4 rounded border flex items-center justify-center shrink-0 transition-colors",
                          isChecked
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-border bg-background hover:border-primary/60",
                        )}
                      >
                        {isChecked && <Check className="h-3 w-3" />}
                      </button>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Badge
                            variant="outline"
                            className="text-[10px] px-1.5 py-0 shrink-0 font-normal"
                          >
                            {importSourceLabel(sess.source)}
                          </Badge>
                          <span className="text-xs font-medium text-foreground truncate">
                            {sess.title}
                          </span>
                        </div>
                        {sess.projectPath && (
                          <div className="text-[10px] font-mono text-muted-foreground truncate">
                            {sess.projectPath}
                          </div>
                        )}
                        <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <MessageSquare className="h-2.5 w-2.5" />
                            {t("importSessions.messageCount", {
                              count: sess.messageCount,
                            })}
                          </span>
                          {sess.updatedAt && (
                            <span className="truncate">
                              {sess.updatedAt.slice(0, 10)}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Right: Conversation preview */}
          <div className="flex flex-col min-h-0 bg-muted/10">
            <div className="px-3 py-1.5 border-b border-border/70 bg-muted/20 text-[11px] font-medium text-muted-foreground flex items-center justify-between shrink-0">
              <span>{t("importSessions.previewHeading")}</span>
              {activeSession && (
                <span className="font-mono text-[10px] truncate max-w-[240px]">
                  {activeSession.sourceSessionId}
                </span>
              )}
            </div>

            <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
              {!activeSession ? (
                <div className="h-full flex items-center justify-center text-xs text-muted-foreground">
                  {t("importSessions.selectToPreview")}
                </div>
              ) : previewLoading ? (
                <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {t("importSessions.loadingPreview")}
                </div>
              ) : previewError ? (
                <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
                  {previewError}
                </div>
              ) : preview ? (
                preview.messages.map((msg, idx) => (
                  <div
                    key={idx}
                    className={cn(
                      "rounded-lg border px-3 py-2 text-xs space-y-1",
                      msg.role === "user"
                        ? "border-primary/25 bg-primary/5"
                        : "border-border/70 bg-card/70",
                    )}
                  >
                    <div className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                      <span>
                        {msg.role === "user"
                          ? t("importSessions.roleUser")
                          : t("importSessions.roleAssistant")}
                      </span>
                      {msg.timestamp && (
                        <span className="font-mono font-normal">
                          {msg.timestamp.slice(0, 19).replace("T", " ")}
                        </span>
                      )}
                    </div>
                    <p className="whitespace-pre-wrap break-words text-foreground/90 leading-relaxed max-h-40 overflow-y-auto">
                      {msg.content}
                    </p>
                  </div>
                ))
              ) : null}
            </div>
          </div>
        </div>

        {/* Footer: Target project + Import action */}
        <div className="px-4 py-3 border-t border-border bg-card/40 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[11px] font-medium text-muted-foreground shrink-0">
              {t("importSessions.importInto")}
            </span>
            <div className="w-56">
              <SearchableConfigSelect
                ariaLabel={t("importSessions.targetProjectAria")}
                optionName={t("importSessions.targetProjectOptionName")}
                value={targetProject}
                onChange={setTargetProject}
                variant="compact"
                triggerClassName="h-8 text-xs"
                choices={[
                  { value: "__auto__", name: t("importSessions.targetAutoMatch") },
                  { value: "__quick__", name: t("importSessions.targetQuickChats") },
                  ...projects.map((p) => ({ value: p.id, name: p.name })),
                ]}
              />
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              {t("importSessions.close")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={selectedItems.length === 0 || importing}
              onClick={() => void handleImport()}
            >
              {importing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin mr-1.5" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 mr-1.5" />
              )}
              {importing
                ? t("importSessions.importing")
                : t("importSessions.importButton", {
                    count: selectedItems.length,
                  })}
            </Button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
