import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Brain,
  ChevronDown,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  clearMemories,
  forgetMemory,
  getMemoryContext,
  listMemories,
  reflectMemories,
  retainMemory,
  setMemoryPinned,
} from "../api";
import SearchableConfigSelect from "./SearchableConfigSelect";
import type {
  MemoryCapabilities,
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

const EMPTY_CAPABILITIES: MemoryCapabilities = {
  supportsReflect: false,
  supportsGraph: false,
  supportsList: false,
  supportsForget: false,
  supportsClear: false,
  supportsPin: false,
};

function normalizeMemoryContext(raw: unknown): MemoryContext | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const capsRaw =
    record.capabilities &&
    typeof record.capabilities === "object" &&
    !Array.isArray(record.capabilities)
      ? (record.capabilities as Record<string, unknown>)
      : {};
  return {
    provider: typeof record.provider === "string" ? record.provider : "none",
    providerName:
      typeof record.providerName === "string" ? record.providerName : "",
    enabled: Boolean(record.enabled),
    scope: typeof record.scope === "string" ? record.scope : "global",
    projectId: typeof record.projectId === "string" ? record.projectId : null,
    bankId: typeof record.bankId === "string" ? record.bankId : null,
    tags: Array.isArray(record.tags)
      ? record.tags.filter((tag): tag is string => typeof tag === "string")
      : [],
    tagsMatch: typeof record.tagsMatch === "string" ? record.tagsMatch : null,
    scoping: typeof record.scoping === "string" ? record.scoping : "tagged",
    retrievalMode:
      typeof record.retrievalMode === "string" ? record.retrievalMode : "manual",
    capabilities: {
      supportsReflect: Boolean(capsRaw.supportsReflect),
      supportsGraph: Boolean(capsRaw.supportsGraph),
      supportsList: Boolean(capsRaw.supportsList),
      supportsForget: Boolean(capsRaw.supportsForget),
      supportsClear: Boolean(capsRaw.supportsClear),
      supportsPin: Boolean(capsRaw.supportsPin),
    },
  };
}

function friendlyMemoryError(err: unknown, fallback: string): string {
  if (err instanceof TypeError) return fallback;
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (!message || /Cannot read properties|is not iterable/i.test(message)) {
    return fallback;
  }
  return message;
}

export default function MemoryModal({
  projects,
  initialProjectId = null,
  onClose,
}: MemoryModalProps) {
  const { t } = useTranslation("workspace");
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
  const [memoryContext, setMemoryContext] = useState<MemoryContext | null>(
    null,
  );
  const [contextUnavailable, setContextUnavailable] = useState(false);
  const requestSeqRef = useRef(0);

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
  const capabilities = memoryContext?.capabilities ?? EMPTY_CAPABILITIES;
  const isDisabled = memoryContext !== null && !memoryContext.enabled;

  const scopeForItem = (item: MemoryItem): MemoryScope => {
    if (item.scope === "global") {
      return { scope: "global", projectId: null, bankId: null };
    }
    return {
      scope: "project",
      projectId: item.projectId ?? (selectedProjectId || null),
      bankId: memoryContext?.bankId ?? activeScope.bankId ?? null,
    };
  };

  const load = async (q?: string, projectIdOverride?: string) => {
    const seq = ++requestSeqRef.current;
    const scope = buildScope(projectIdOverride ?? selectedProjectId);
    setIsLoading(true);
    setError(null);
    try {
      const rawContext = await getMemoryContext(scope);
      if (seq !== requestSeqRef.current) return;
      const ctx = normalizeMemoryContext(rawContext);
      setMemoryContext(ctx);
      setContextUnavailable(ctx === null);
      if (!ctx || !ctx.enabled || !ctx.capabilities.supportsList) {
        setItems([]);
        return;
      }
      const rawItems = await listMemories(scope, q ?? searchQuery, 50);
      if (seq !== requestSeqRef.current) return;
      setItems(Array.isArray(rawItems) ? rawItems : []);
    } catch {
      if (seq !== requestSeqRef.current) return;
      setMemoryContext(null);
      setContextUnavailable(true);
      setItems([]);
    } finally {
      if (seq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  };

  useEffect(() => {
    setConfirmClear(false);
    setReflectResult(null);
    void load(searchQuery, selectedProjectId);
  }, [selectedProjectId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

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
      setError(friendlyMemoryError(err, t("memoryExplorer.genericError")));
    } finally {
      setIsSaving(false);
    }
  };

  const handleTogglePin = async (item: MemoryItem) => {
    if (!capabilities.supportsPin) return;
    try {
      const updated = await setMemoryPinned(
        item.id,
        !item.pinned,
        scopeForItem(item),
      );
      setItems((prev) => prev.map((m) => (m.id === item.id ? updated : m)));
    } catch (err) {
      setError(friendlyMemoryError(err, t("memoryExplorer.genericError")));
    }
  };

  const handleForget = async (item: MemoryItem) => {
    if (!capabilities.supportsForget) return;
    const isHindsight = memoryContext?.provider === "hindsight";
    const forgetId = isHindsight ? (item.documentId ?? item.id) : item.id;
    try {
      await forgetMemory(scopeForItem(item), forgetId);
      setItems((prev) => prev.filter((m) => m.id !== item.id));
    } catch (err) {
      setError(friendlyMemoryError(err, t("memoryExplorer.genericError")));
    }
  };

  const handleClear = async () => {
    if (!capabilities.supportsClear) return;
    try {
      await clearMemories(activeScope);
      setReflectResult(null);
      await load();
    } catch (err) {
      setError(friendlyMemoryError(err, t("memoryExplorer.genericError")));
    }
  };

  const handleReflect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !reflectQuery.trim() ||
      isReflecting ||
      !capabilities.supportsReflect ||
      isDisabled
    ) {
      return;
    }
    setIsReflecting(true);
    setError(null);
    try {
      const res = await reflectMemories(activeScope, reflectQuery.trim());
      setReflectResult(res);
    } catch (err) {
      setError(friendlyMemoryError(err, t("memoryExplorer.genericError")));
    } finally {
      setIsReflecting(false);
    }
  };

  const providerLabel = (() => {
    const p = memoryContext?.provider;
    if (p === "hindsight") return "Hindsight";
    if (p === "none" || p === "disabled") return "Disabled";
    if (p === "local") return "Local SQLite";
    return memoryContext?.providerName || "Memory";
  })();

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      data-testid="memory-modal"
      className="fixed inset-0 z-[60] bg-black/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Memory Explorer"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-3xl h-[92dvh] sm:h-[620px] max-h-[92dvh] sm:max-h-[88dvh] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card/60 gap-2">
          <div className="flex items-center gap-2 flex-wrap min-w-0">
            <Brain className="h-4 w-4 text-primary shrink-0" />
            <h2 className="text-sm font-semibold">Memory Explorer</h2>
            {memoryContext && (
              <>
                <Badge
                  variant={isDisabled ? "secondary" : "outline"}
                  className="text-[10px]"
                >
                  {providerLabel}
                </Badge>
                {memoryContext.bankId && (
                  <Badge
                    variant="outline"
                    className="text-[10px] font-mono text-muted-foreground"
                  >
                    bank: {memoryContext.bankId}
                  </Badge>
                )}
                {(memoryContext.tags ?? []).map((tag) => (
                  <Badge
                    key={tag}
                    variant="outline"
                    className="text-[10px] font-mono text-primary border-primary/30 bg-primary/5"
                  >
                    {tag}
                  </Badge>
                ))}
              </>
            )}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close memory explorer"
            onClick={onClose}
            className="h-9 w-9 sm:h-7 sm:w-7 shrink-0"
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

          {!isDisabled && !contextUnavailable && (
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
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <Button type="submit" size="xs" variant="outline">
                Search
              </Button>
            </form>
          )}

          {capabilities.supportsClear &&
            !isDisabled &&
            (confirmClear ? (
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
                disabled={items.length === 0}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear all
              </Button>
            ))}
        </div>

        <div className="flex-1 overflow-auto p-4 space-y-4">
          {error && (
            <div
              role="alert"
              className="p-2.5 rounded-md border border-destructive/40 bg-destructive/15 text-destructive text-xs"
            >
              {error}
            </div>
          )}

          {contextUnavailable ? (
            <div
              data-testid="memory-unavailable"
              className="text-center py-10 space-y-2"
            >
              <p className="text-sm font-medium text-foreground">
                {t("memoryExplorer.unavailableTitle")}
              </p>
              <p className="text-xs text-muted-foreground max-w-md mx-auto">
                {t("memoryExplorer.unavailableDescription")}
              </p>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void load(searchQuery)}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t("memoryExplorer.retry")}
              </Button>
            </div>
          ) : isDisabled ? (
            <div className="text-center py-10 space-y-1.5">
              <p className="text-sm font-medium text-foreground">
                Memory is disabled for this scope.
              </p>
              <p className="text-xs text-muted-foreground max-w-md mx-auto">
                Enable a memory provider in Settings → Memory or update this
                project&apos;s memory override to store and recall memories.
              </p>
            </div>
          ) : (
            <>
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

              {capabilities.supportsReflect && (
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
                  <p className="text-xs text-muted-foreground">
                    Loading memories…
                  </p>
                ) : items.length === 0 ? (
                  <div className="text-center py-6 space-y-1">
                    <p className="text-xs font-medium text-foreground">
                      No memories stored in this scope yet.
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Facts, preferences, and architectural decisions saved here
                      are recalled automatically in future sessions.
                    </p>
                  </div>
                ) : (
                  items.map((item) => {
                    const isInheritedGlobal =
                      Boolean(selectedProjectId) && item.scope === "global";
                    const isHindsight = memoryContext?.provider === "hindsight";
                    const forgetTarget = isHindsight
                      ? (item.documentId ?? item.id)
                      : item.id;
                    const canForget =
                      capabilities.supportsForget &&
                      (!isHindsight || forgetTarget.startsWith("helix-"));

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
                                title={
                                  item.pinned
                                    ? "Unpin"
                                    : "Pin to always include"
                                }
                                onClick={() => void handleTogglePin(item)}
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
                                disabled={!canForget}
                                title={
                                  canForget
                                    ? "Forget"
                                    : "Only Helix-owned documents can be forgotten"
                                }
                                onClick={() => void handleForget(item)}
                                className={cn(
                                  "p-1 rounded text-muted-foreground",
                                  canForget
                                    ? "hover:bg-destructive/15 hover:text-destructive cursor-pointer"
                                    : "opacity-40 cursor-not-allowed",
                                )}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                          {isInheritedGlobal && (
                            <Badge
                              variant="secondary"
                              className="text-[10px] px-1.5 py-0"
                            >
                              Global
                            </Badge>
                          )}
                          <span className="px-1.5 py-0.5 rounded bg-muted">
                            {item.source}
                          </span>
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
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
