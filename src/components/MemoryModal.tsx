import { useEffect, useRef, useState } from "react";
import {
  Brain,
  ChevronDown,
  Pin,
  PinOff,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  clearMemories,
  forgetMemory,
  getMemoryConfig,
  getMemoryContext,
  listMemories,
  reflectMemories,
  retainMemory,
  setMemoryPinned,
} from "../api";
import SearchableConfigSelect from "./SearchableConfigSelect";
import type {
  MemoryCapabilities,
  MemoryConfig,
  MemoryContext,
  MemoryItem,
  MemoryReflectResult,
  MemoryScope,
  Project,
} from "../types";
import { cn } from "../lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

interface MemoryModalProps {
  projects: Project[];
  initialProjectId?: string | null;
  onClose: () => void;
}

const DEFAULT_LOCAL_CAPS: MemoryCapabilities = {
  supportsReflect: true,
  supportsGraph: false,
  supportsList: true,
  supportsForget: true,
  supportsClear: true,
  supportsPin: true,
};

function scopeForItem(item: MemoryItem, fallbackScope: MemoryScope): MemoryScope {
  if (item.scope === "project" && item.projectId) {
    return {
      scope: "project",
      projectId: item.projectId,
      bankId: fallbackScope.bankId ?? null,
    };
  }
  return {
    scope: "global",
    projectId: null,
    bankId: fallbackScope.bankId ?? null,
  };
}

export default function MemoryModal({
  projects,
  initialProjectId = null,
  onClose,
}: MemoryModalProps) {
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    initialProjectId ?? "",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [newContent, setNewContent] = useState("");
  const [newTags, setNewTags] = useState("");
  const [newPinned, setNewPinned] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const [reflectQuery, setReflectQuery] = useState("");
  const [reflectResult, setReflectResult] =
    useState<MemoryReflectResult | null>(null);
  const [isReflecting, setIsReflecting] = useState(false);
  const [reflectOpen, setReflectOpen] = useState(true);
  const [confirmClear, setConfirmClear] = useState(false);
  const [memoryConfig, setMemoryConfig] = useState<MemoryConfig | null>(null);
  const [memoryContext, setMemoryContext] = useState<MemoryContext | null>(null);

  const loadSeqRef = useRef(0);

  const buildScope = (projectId: string): MemoryScope =>
    projectId
      ? {
          scope: "project",
          projectId,
          bankId:
            projects.find((p) => p.id === projectId)?.memory_bank_id ?? null,
        }
      : { scope: "global", projectId: null, bankId: null };

  const activeScope = buildScope(selectedProjectId);

  const load = async (q?: string, projectIdOverride?: string) => {
    const seq = ++loadSeqRef.current;
    const scope = buildScope(projectIdOverride ?? selectedProjectId);
    const queryToUse = q !== undefined ? q : searchQuery;
    setIsLoading(true);
    setError(null);
    try {
      const ctxPromise = getMemoryContext(scope).catch(() => null);
      const ctx = await ctxPromise;
      if (seq !== loadSeqRef.current) return;
      if (ctx) {
        setMemoryContext(ctx);
        if (!ctx.enabled) {
          setItems([]);
          setIsLoading(false);
          return;
        }
      }
      const data = await listMemories(scope, queryToUse, 50);
      if (seq !== loadSeqRef.current) return;
      setItems(data);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
      setItems([]);
    } finally {
      if (seq === loadSeqRef.current) {
        setIsLoading(false);
      }
    }
  };

  useEffect(() => {
    setConfirmClear(false);
    setSearchQuery("");
    setReflectResult(null);
    setReflectQuery("");
    void load("", selectedProjectId);
  }, [selectedProjectId]);

  useEffect(() => {
    getMemoryConfig()
      .then(setMemoryConfig)
      .catch(() => setMemoryConfig(null));
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const proj = selectedProjectId
    ? projects.find((p) => p.id === selectedProjectId)
    : undefined;
  const effProvider =
    memoryContext?.provider ??
    proj?.memory_provider ??
    memoryConfig?.provider ??
    "local";
  const isDisabled = effProvider === "none" || effProvider === "disabled" || memoryContext?.enabled === false;
  const providerLabel =
    memoryContext?.providerName ??
    (effProvider === "hindsight"
      ? "Hindsight"
      : isDisabled
        ? "Disabled"
        : "Local SQLite");

  const capabilities: MemoryCapabilities = memoryContext?.capabilities ?? (
    isDisabled
      ? {
          supportsReflect: false,
          supportsGraph: false,
          supportsList: false,
          supportsForget: false,
          supportsClear: false,
          supportsPin: false,
        }
      : effProvider === "hindsight"
        ? {
            supportsReflect: true,
            supportsGraph: true,
            supportsList: true,
            supportsForget: true,
            supportsClear: false,
            supportsPin: false,
          }
        : DEFAULT_LOCAL_CAPS
  );

  const retrievalMode =
    memoryContext?.retrievalMode ?? memoryConfig?.retrievalMode ?? "mcp";

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newContent.trim() || isSaving || isDisabled) return;
    setIsSaving(true);
    setError(null);
    try {
      const tags = newTags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      await retainMemory(
        activeScope,
        newContent.trim(),
        tags,
        "manual",
        capabilities.supportsPin ? newPinned : false,
      );
      setNewContent("");
      setNewTags("");
      setNewPinned(false);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSaving(false);
    }
  };

  const handleTogglePin = async (item: MemoryItem) => {
    if (!capabilities.supportsPin) return;
    try {
      const itemScope = scopeForItem(item, activeScope);
      const updated = await setMemoryPinned(itemScope, item.id, !item.pinned);
      setItems((prev) => prev.map((m) => (m.id === item.id ? updated : m)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleForget = async (item: MemoryItem) => {
    try {
      const itemScope = scopeForItem(item, activeScope);
      const targetId =
        effProvider === "hindsight" ? item.documentId || item.id : item.id;
      await forgetMemory(itemScope, targetId);
      setItems((prev) => prev.filter((m) => m.id !== item.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClear = async () => {
    if (!capabilities.supportsClear) return;
    try {
      await clearMemories(activeScope);
      setReflectResult(null);
      await load("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleReflect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reflectQuery.trim() || isReflecting || isDisabled) return;
    setIsReflecting(true);
    setError(null);
    try {
      const res = await reflectMemories(activeScope, reflectQuery.trim());
      setReflectResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsReflecting(false);
    }
  };

  const emptyStateDescription = isDisabled
    ? "Memory is disabled for this scope. Enable a provider in Settings or Project settings to store and recall memories."
    : retrievalMode === "auto_recall" || retrievalMode === "both"
      ? "Facts, preferences, and architectural decisions saved here are recalled automatically in future sessions."
      : retrievalMode === "mcp"
        ? "Agents can query and save memories on demand using the memory MCP tools. Pinned items are included on the first turn."
        : "Manual mode: search-based auto-recall is off. Pinned items are still included on the first turn.";

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Memory Explorer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl h-[92dvh] sm:h-[620px] max-h-[92dvh] sm:max-h-[88dvh] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card/60">
          <div className="flex items-center gap-2 flex-wrap">
            <Brain className="h-4 w-4 text-primary" />
            <h2 className="text-sm font-semibold">Memory Explorer</h2>
            <Badge variant="outline" className="text-[10px]">
              {providerLabel}
            </Badge>
            {memoryContext?.bank && (
              <Badge variant="secondary" className="text-[10px] font-mono">
                bank: {memoryContext.bank}
              </Badge>
            )}
            {memoryContext?.projectTag && (
              <Badge variant="secondary" className="text-[10px] font-mono">
                #{memoryContext.projectTag}
              </Badge>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close memory explorer"
            onClick={onClose}
            className="h-9 w-9 sm:h-7 sm:w-7"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <div className="p-3 border-b border-border bg-muted/20 flex flex-wrap items-center gap-2">
          <SearchableConfigSelect
            ariaLabel="Memory scope"
            optionName="Memory scope"
            choices={projects.map((p) => ({
              value: p.id,
              name: `Project: ${p.name}`,
            }))}
            value={selectedProjectId}
            emptyOptionLabel="Global memory"
            variant="compact"
            triggerClassName="w-full sm:w-auto sm:min-w-[140px] h-9 sm:h-8 px-2.5 rounded-md text-xs"
            onChange={setSelectedProjectId}
          />

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void load(searchQuery);
            }}
            className="flex-1 flex items-center gap-1.5 min-w-0 sm:min-w-[200px]"
          >
            <div className="relative flex-1">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
              <Input
                placeholder="Search memories..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                disabled={isDisabled}
                className="h-8 pl-8 text-xs"
              />
            </div>
            <Button type="submit" size="xs" variant="outline" disabled={isDisabled}>
              Search
            </Button>
          </form>

          {capabilities.supportsClear ? (
            confirmClear ? (
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  size="xs"
                  variant="destructive"
                  onClick={() => {
                    setConfirmClear(false);
                    void handleClear();
                  }}
                >
                  Confirm clear?
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setConfirmClear(false)}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                size="xs"
                variant="destructive"
                onClick={() => setConfirmClear(true)}
                disabled={isLoading || (!searchQuery.trim() && items.length === 0)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                {selectedProjectId ? "Clear project memories" : "Clear all"}
              </Button>
            )
          ) : memoryContext?.sharedBank ? (
            <span
              className="text-[11px] text-muted-foreground"
              title="Bank-wide clearing is disabled in Helix because Hindsight banks may be shared with other agents."
            >
              Shared bank (clear in Hindsight UI)
            </span>
          ) : null}
        </div>

        <div className="flex-1 overflow-auto p-4 space-y-4">
          {error && (
            <div className="p-2.5 rounded-md border border-destructive/40 bg-destructive/15 text-destructive text-xs">
              {error}
            </div>
          )}

          {!isDisabled && (
            <form
              onSubmit={handleAdd}
              className="border-b border-border/60 pb-4 space-y-2"
            >
              <div className="text-xs font-medium text-foreground">
                Add memory
              </div>
              <textarea
                rows={2}
                placeholder="Store a fact, preference, or architectural decision..."
                value={newContent}
                onChange={(e) => setNewContent(e.target.value)}
                className="w-full p-2 rounded-md border border-input bg-background text-xs resize-none focus:outline-none focus:ring-1 focus:ring-ring"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 flex-1">
                  <Input
                    placeholder="Tags (comma-separated)"
                    value={newTags}
                    onChange={(e) => setNewTags(e.target.value)}
                    className="h-7 text-xs max-w-xs"
                  />
                  {capabilities.supportsPin && (
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
                      <input
                        type="checkbox"
                        checked={newPinned}
                        onChange={(e) => setNewPinned(e.target.checked)}
                      />
                      <span>Pin</span>
                    </label>
                  )}
                </div>
                <Button
                  type="submit"
                  size="xs"
                  disabled={!newContent.trim() || isSaving}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {isSaving ? "Saving…" : "Save memory"}
                </Button>
              </div>
            </form>
          )}

          {!isDisabled && capabilities.supportsReflect && (
            <div className="border-b border-border/60 pb-4 space-y-2">
              <button
                type="button"
                aria-expanded={reflectOpen}
                onClick={() => setReflectOpen((v) => !v)}
                className="flex items-center gap-2 text-xs font-medium text-foreground hover:text-foreground/80 transition-colors cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5 text-primary" />
                Reflect over memories
                <ChevronDown
                  className={cn(
                    "h-3.5 w-3.5 text-muted-foreground transition-transform",
                    !reflectOpen && "-rotate-90",
                  )}
                />
              </button>
              {reflectOpen && (
                <form onSubmit={handleReflect} className="space-y-2">
                  <div className="flex gap-1.5">
                    <Input
                      placeholder="Ask what Helix remembers or infers..."
                      value={reflectQuery}
                      onChange={(e) => setReflectQuery(e.target.value)}
                      className="h-7 text-xs flex-1"
                    />
                    <Button
                      type="submit"
                      size="xs"
                      variant="outline"
                      disabled={!reflectQuery.trim() || isReflecting}
                    >
                      {isReflecting ? "Reflecting…" : "Reflect"}
                    </Button>
                  </div>
                  {reflectResult && (
                    <div className="rounded-md border border-border/60 bg-background/80 p-2.5 text-xs whitespace-pre-wrap space-y-1">
                      <p>{reflectResult.text}</p>
                      {reflectResult.basedOn.length > 0 && (
                        <p className="text-[11px] text-muted-foreground">
                          Sources: {reflectResult.basedOn.join(", ")}
                        </p>
                      )}
                    </div>
                  )}
                </form>
              )}
            </div>
          )}

          <div className="space-y-2">
            {isLoading ? (
              <p className="text-xs text-muted-foreground">Loading memories…</p>
            ) : items.length === 0 ? (
              <div className="text-center py-6 space-y-1">
                <p className="text-xs font-medium text-foreground">
                  {isDisabled
                    ? "Memory is disabled for this scope."
                    : "No memories stored in this scope yet."}
                </p>
                <p className="text-xs text-muted-foreground">
                  {emptyStateDescription}
                </p>
              </div>
            ) : (
              items.map((item) => {
                const isInheritedGlobal =
                  Boolean(selectedProjectId) && item.scope === "global";
                return (
                  <div
                    key={item.id}
                    className={cn(
                      "rounded-lg border p-3 text-xs space-y-1.5",
                      item.pinned
                        ? "border-primary/40 bg-primary/5"
                        : "border-border/70 bg-card/40",
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="whitespace-pre-wrap text-foreground flex-1">
                        {item.content}
                      </p>
                      <div className="flex items-center gap-1 shrink-0">
                        {capabilities.supportsPin && (
                          <button
                            type="button"
                            aria-label={
                              item.pinned ? "Unpin memory" : "Pin memory"
                            }
                            title={item.pinned ? "Unpin" : "Pin to always include"}
                            onClick={() => handleTogglePin(item)}
                            className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground cursor-pointer"
                          >
                            {item.pinned ? (
                              <PinOff className="h-3.5 w-3.5 text-primary" />
                            ) : (
                              <Pin className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}
                        {capabilities.supportsForget && (
                          <button
                            type="button"
                            aria-label="Forget memory"
                            title="Forget"
                            onClick={() => handleForget(item)}
                            className="p-1 rounded hover:bg-destructive/15 text-muted-foreground hover:text-destructive cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                      <span className="px-1.5 py-0.5 rounded bg-muted">
                        {item.source}
                      </span>
                      {isInheritedGlobal && (
                        <span className="px-1.5 py-0.5 rounded bg-secondary text-secondary-foreground">
                          Global
                        </span>
                      )}
                      {item.tags.map((t) => (
                        <span
                          key={t}
                          className="px-1.5 py-0.5 rounded bg-primary/10 text-primary"
                        >
                          #{t}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
