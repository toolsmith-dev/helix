import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowRightLeft,
  ChevronDown,
  FolderOpen,
  GitBranch,
  Loader2,
  RefreshCw,
  Server,
  X,
} from "lucide-react";
import type {
  ContextTransferMode,
  HandoffSessionWorkerInput,
  RemoteSyncMode,
  Session,
  WorkerNode,
} from "../types";
import { cn } from "../lib/utils";
import { useAnchoredPopoverPosition } from "../utils/useAnchoredPopoverPosition";
import SearchableConfigSelect, {
  type SelectChoice,
} from "./SearchableConfigSelect";
import RemotePathPickerModal from "./RemotePathPickerModal";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export type WorkerReachability = "online" | "offline" | "checking";

export function getWorkerKindLabel(kind?: string | null): string {
  switch (kind) {
    case "remote_helix":
      return "Remote Helix";
    case "ssh_remote":
      return "SSH";
    case "container_profile":
      return "Container";
    default:
      return "Remote";
  }
}

export interface WorkerKindVisualStyle {
  pill: string;
  kindTag: string;
  banner: string;
  sidebarBadge: string;
}

export function getWorkerKindStyle(kind?: string | null): WorkerKindVisualStyle {
  switch (kind) {
    case "ssh_remote":
      return {
        pill: "border-violet-500/40 bg-violet-500/15 text-violet-700 dark:text-violet-300 hover:bg-violet-500/20",
        kindTag: "bg-violet-500/20 text-violet-700 dark:text-violet-200",
        banner:
          "border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-300",
        sidebarBadge:
          "border-violet-500/30 bg-violet-500/15 text-violet-700 dark:text-violet-300",
      };
    case "container_profile":
      return {
        pill: "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300 hover:bg-amber-500/20",
        kindTag: "bg-amber-500/20 text-amber-700 dark:text-amber-200",
        banner:
          "border-amber-500/25 bg-amber-500/10 text-amber-700 dark:text-amber-300",
        sidebarBadge:
          "border-amber-500/30 bg-amber-500/15 text-amber-700 dark:text-amber-300",
      };
    case "remote_helix":
    default:
      return {
        pill: "border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-300 hover:bg-sky-500/20",
        kindTag: "bg-sky-500/20 text-sky-700 dark:text-sky-200",
        banner:
          "border-sky-500/25 bg-sky-500/10 text-sky-700 dark:text-sky-300",
        sidebarBadge:
          "border-sky-500/30 bg-sky-500/15 text-sky-700 dark:text-sky-300",
      };
  }
}

export function getWorkerEndpointDisplay(node?: WorkerNode | null): string {
  if (!node) return "Unknown endpoint";
  if (node.url && node.url.trim()) return node.url.trim();
  if (node.configJson) {
    try {
      const parsed = JSON.parse(node.configJson) as Record<string, unknown>;
      if (node.kind === "ssh_remote") {
        const host =
          typeof parsed.sshHost === "string"
            ? parsed.sshHost
            : typeof parsed.host === "string"
              ? parsed.host
              : "";
        const user =
          typeof parsed.sshUser === "string"
            ? parsed.sshUser
            : typeof parsed.user === "string"
              ? parsed.user
              : "";
        if (host) return user ? `${user}@${host}` : host;
      }
      if (node.kind === "container_profile") {
        const image = typeof parsed.image === "string" ? parsed.image : "";
        if (image) return image;
      }
    } catch {
      // ignore invalid config JSON
    }
  }
  return getWorkerKindLabel(node.kind);
}

export function formatRemoteSyncModeLabel(mode?: string | null): string {
  if (mode === "existing_path" || mode === "none") {
    return "Existing folder (no sync)";
  }
  if (mode === "git_bundle") {
    return "Auto-sync (git bundle)";
  }
  return "Default";
}

interface SessionWorkerPillProps {
  session: Session;
  workerNode: WorkerNode | null;
  workerNodes: WorkerNode[];
  remoteWorkingDir?: string | null;
  remoteSyncMode?: RemoteSyncMode | string | null;
  reachability: WorkerReachability;
  onRefreshReachability?: () => void;
  onHandoff: (input: HandoffSessionWorkerInput) => Promise<void>;
  compact?: boolean;
  openRequestToken?: number;
}

const LOCAL_TARGET_VALUE = "__local__";

const CONTEXT_MODE_CHOICES: SelectChoice[] = [
  {
    value: "recent",
    name: "Recent context",
    description: "Carry over recent conversation turns",
  },
  {
    value: "full",
    name: "Full context",
    description: "Transfer full conversation history",
  },
  {
    value: "compacted",
    name: "Compacted summary",
    description: "Summarize prior conversation before handing off",
  },
  {
    value: "fresh",
    name: "Fresh start",
    description: "Start clean on the target worker with no prior context",
  },
];

export default function SessionWorkerPill({
  session,
  workerNode,
  workerNodes,
  remoteWorkingDir,
  remoteSyncMode,
  reachability,
  onRefreshReachability,
  onHandoff,
  compact = false,
  openRequestToken = 0,
}: SessionWorkerPillProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [handoffModalOpen, setHandoffModalOpen] = useState(false);
  const [targetWorkerValue, setTargetWorkerValue] =
    useState<string>(LOCAL_TARGET_VALUE);
  const [targetSyncMode, setTargetSyncMode] =
    useState<RemoteSyncMode>("existing_path");
  const [targetRemotePath, setTargetRemotePath] = useState("");
  const [contextMode, setContextMode] = useState<ContextTransferMode>("recent");
  const [showPathPicker, setShowPathPicker] = useState(false);
  const [submittingHandoff, setSubmittingHandoff] = useState(false);
  const [handoffError, setHandoffError] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const popoverPosition = useAnchoredPopoverPosition({
    open: popoverOpen,
    anchorRef: triggerRef,
    popoverRef,
    preferredWidth: 320,
    align: "end",
    offset: 6,
    margin: 8,
  });

  useEffect(() => {
    if (openRequestToken > 0) {
      setPopoverOpen(true);
    }
  }, [openRequestToken]);

  useEffect(() => {
    if (!popoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !containerRef.current?.contains(target) &&
        !popoverRef.current?.contains(target)
      ) {
        setPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPopoverOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popoverOpen]);

  const effectiveNodeId = session.worker_node_id ?? workerNode?.id ?? null;
  const kindLabel = getWorkerKindLabel(workerNode?.kind);
  const style = getWorkerKindStyle(workerNode?.kind);
  const displayName = workerNode?.name ?? "Remote worker";
  const endpointDisplay = getWorkerEndpointDisplay(workerNode);
  const effectiveWorkingDir =
    remoteWorkingDir ?? session.remote_working_dir ?? null;
  const effectiveSyncMode = remoteSyncMode ?? session.remote_sync_mode ?? null;

  const targetChoices = useMemo<SelectChoice[]>(() => {
    const choices: SelectChoice[] = [
      {
        value: LOCAL_TARGET_VALUE,
        name: "Local",
        description: "Run directly on this machine",
      },
    ];
    for (const node of workerNodes) {
      if (!node.enabled) continue;
      choices.push({
        value: node.id,
        name: node.name,
        description: `${getWorkerKindLabel(node.kind)}${node.id === effectiveNodeId ? " (current)" : ""}`,
      });
    }
    return choices;
  }, [workerNodes, effectiveNodeId]);

  const selectedTargetNode = useMemo(
    () =>
      targetWorkerValue !== LOCAL_TARGET_VALUE
        ? workerNodes.find((n) => n.id === targetWorkerValue) ?? null
        : null,
    [workerNodes, targetWorkerValue],
  );

  const openHandoffModal = () => {
    const otherNode = workerNodes.find(
      (n) => n.enabled && n.id !== effectiveNodeId,
    );
    setTargetWorkerValue(otherNode ? otherNode.id : LOCAL_TARGET_VALUE);
    setTargetSyncMode("existing_path");
    setTargetRemotePath("");
    setContextMode("recent");
    setHandoffError(null);
    setPopoverOpen(false);
    setHandoffModalOpen(true);
  };

  const handleConfirmHandoff = async () => {
    const isLocalTarget = targetWorkerValue === LOCAL_TARGET_VALUE;
    if (
      !isLocalTarget &&
      targetSyncMode === "existing_path" &&
      !targetRemotePath.trim()
    ) {
      setHandoffError(
        "Choose an existing remote folder or switch to Auto-sync via git bundle.",
      );
      return;
    }
    setSubmittingHandoff(true);
    setHandoffError(null);
    try {
      await onHandoff({
        sessionId: session.id,
        targetWorkerNodeId: isLocalTarget ? null : targetWorkerValue,
        remoteWorkingDir: isLocalTarget
          ? null
          : targetSyncMode === "existing_path"
            ? targetRemotePath.trim()
            : null,
        remoteSyncMode: isLocalTarget ? null : targetSyncMode,
        contextMode,
        saveProjectMapping:
          !isLocalTarget && targetSyncMode === "existing_path",
      });
      setHandoffModalOpen(false);
    } catch (err) {
      setHandoffError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingHandoff(false);
    }
  };

  const reachabilityDotClass =
    reachability === "online"
      ? "bg-emerald-500"
      : reachability === "offline"
        ? "bg-rose-500"
        : "bg-amber-400 animate-pulse";

  const reachabilityText =
    reachability === "online"
      ? "Online"
      : reachability === "offline"
        ? "Unreachable"
        : "Checking…";

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        ref={triggerRef}
        type="button"
        data-testid="session-worker-pill"
        aria-expanded={popoverOpen}
        aria-haspopup="dialog"
        onClick={() => setPopoverOpen((v) => !v)}
        title={`Remote worker: ${displayName} (${kindLabel}) — ${reachabilityText}`}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full border font-medium transition-colors cursor-pointer",
          compact ? "px-2 py-0.5 text-[10px]" : "px-2.5 py-0.5 text-[11px]",
          style.pill,
        )}
      >
        <span
          data-testid="session-worker-reachability-dot"
          data-status={reachability}
          aria-label={`Worker ${reachabilityText}`}
          className={cn("h-1.5 w-1.5 rounded-full shrink-0", reachabilityDotClass)}
        />
        <Server className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span className="truncate max-w-[110px] sm:max-w-[150px]">
          {displayName}
        </span>
        {!compact && (
          <span
            className={cn(
              "hidden sm:inline-flex items-center rounded px-1 py-0 text-[9px] font-semibold leading-tight",
              style.kindTag,
            )}
          >
            {kindLabel}
          </span>
        )}
        <ChevronDown className="h-3 w-3 opacity-70 shrink-0" aria-hidden="true" />
      </button>

      {popoverOpen &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Remote worker details"
            data-testid="session-worker-popover"
            style={{
              position: "fixed",
              left: popoverPosition?.left ?? 8,
              width: popoverPosition?.width ?? 320,
              maxHeight: popoverPosition?.maxHeight,
              ...(popoverPosition?.top !== undefined
                ? { top: popoverPosition.top }
                : popoverPosition?.bottom !== undefined
                  ? { bottom: popoverPosition.bottom }
                  : { top: 8 }),
            }}
            className="z-[90] flex flex-col rounded-xl border border-border bg-card text-card-foreground shadow-xl overflow-hidden"
          >
          <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-border/70 bg-muted/35">
            <div className="flex items-center gap-2 min-w-0">
              <Server className="h-3.5 w-3.5 text-primary shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-semibold truncate">
                  {displayName}
                </div>
                <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  <span>{kindLabel}</span>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1">
                    <span
                      className={cn(
                        "h-1.5 w-1.5 rounded-full",
                        reachabilityDotClass,
                      )}
                    />
                    {reachabilityText}
                  </span>
                </div>
              </div>
            </div>
            {onRefreshReachability && (
              <button
                type="button"
                aria-label="Refresh worker status"
                title="Refresh worker status"
                onClick={() => onRefreshReachability()}
                className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground transition-colors"
              >
                <RefreshCw
                  className={cn(
                    "h-3.5 w-3.5",
                    reachability === "checking" && "animate-spin",
                  )}
                />
              </button>
            )}
          </div>

          <div className="p-3 space-y-2 text-[11px]">
            <div className="flex items-start justify-between gap-2">
              <span className="text-muted-foreground shrink-0">Endpoint</span>
              <span
                className="font-mono text-right break-all text-foreground"
                title={endpointDisplay}
              >
                {endpointDisplay}
              </span>
            </div>
            <div className="flex items-start justify-between gap-2">
              <span className="text-muted-foreground shrink-0">Remote folder</span>
              <span
                className="font-mono text-right break-all text-foreground"
                title={effectiveWorkingDir ?? "Worker default"}
              >
                {effectiveWorkingDir || "Worker default"}
              </span>
            </div>
            <div className="flex items-start justify-between gap-2">
              <span className="text-muted-foreground shrink-0">Sync mode</span>
              <span className="text-right text-foreground">
                {formatRemoteSyncModeLabel(effectiveSyncMode)}
              </span>
            </div>
            <div className="flex items-start justify-between gap-2">
              <span className="text-muted-foreground shrink-0">
                Remote session
              </span>
              <span
                className="font-mono text-right break-all text-foreground/90"
                title={session.remote_session_id ?? "Pending first message"}
              >
                {session.remote_session_id || "Pending first message"}
              </span>
            </div>
          </div>

          <div className="px-3 py-2 border-t border-border/70 bg-muted/20 flex items-center justify-end">
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="handoff-worker-btn"
              onClick={openHandoffModal}
              className="w-full justify-center gap-1.5 text-xs"
            >
              <ArrowRightLeft className="h-3.5 w-3.5" />
              <span>Hand off to another worker</span>
            </Button>
          </div>
        </div>,
        document.body,
      )}

      {handoffModalOpen &&
        createPortal(
          <div
            className="fixed inset-0 z-[70] flex items-center justify-center bg-black/55 backdrop-blur-xs p-4"
            role="dialog"
            aria-modal="true"
            aria-label="Hand off session to another worker"
            data-testid="handoff-worker-modal"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !submittingHandoff) {
                setHandoffModalOpen(false);
              }
            }}
          >
            <div className="w-full max-w-md rounded-xl border border-border bg-card text-card-foreground shadow-2xl overflow-hidden">
              <div className="flex items-center justify-between px-4 py-3 border-b border-border/70">
                <div className="flex items-center gap-2">
                  <ArrowRightLeft className="h-4 w-4 text-primary" />
                  <h3 className="text-sm font-semibold">
                    Hand off to another worker
                  </h3>
                </div>
                <button
                  type="button"
                  aria-label="Close handoff dialog"
                  disabled={submittingHandoff}
                  onClick={() => setHandoffModalOpen(false)}
                  className="p-1 rounded hover:bg-accent text-muted-foreground hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="p-4 space-y-3.5 text-xs">
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-muted-foreground">
                    Target worker
                  </label>
                  <SearchableConfigSelect
                    ariaLabel="Target worker"
                    optionName="Target worker"
                    choices={targetChoices}
                    value={targetWorkerValue}
                    onChange={(val) => {
                      setTargetWorkerValue(val);
                      setHandoffError(null);
                    }}
                    disabled={submittingHandoff}
                  />
                </div>

                {targetWorkerValue !== LOCAL_TARGET_VALUE && (
                  <div className="space-y-2.5 rounded-lg border border-border/70 bg-muted/25 p-3">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      Remote workspace
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => setTargetSyncMode("existing_path")}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                          targetSyncMode === "existing_path"
                            ? "border-primary bg-primary/15 text-primary"
                            : "border-border bg-background text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <FolderOpen className="h-3 w-3" />
                        <span>Existing folder (no sync)</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setTargetSyncMode("git_bundle")}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors",
                          targetSyncMode === "git_bundle"
                            ? "border-primary bg-primary/15 text-primary"
                            : "border-border bg-background text-muted-foreground hover:text-foreground",
                        )}
                      >
                        <GitBranch className="h-3 w-3" />
                        <span>Auto-sync via git bundle</span>
                      </button>
                    </div>

                    {targetSyncMode === "existing_path" && (
                      <div className="flex items-center gap-1.5">
                        <Input
                          aria-label="Remote folder path"
                          placeholder="/path/to/remote/repo"
                          value={targetRemotePath}
                          onChange={(e) => {
                            setTargetRemotePath(e.target.value);
                            setHandoffError(null);
                          }}
                          className="h-8 text-xs font-mono"
                          disabled={submittingHandoff}
                        />
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => setShowPathPicker(true)}
                          disabled={submittingHandoff}
                          className="shrink-0 h-8"
                        >
                          Browse…
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                <div className="space-y-1.5">
                  <label className="block text-[11px] font-medium text-muted-foreground">
                    Conversation context
                  </label>
                  <SearchableConfigSelect
                    ariaLabel="Conversation context"
                    optionName="Conversation context"
                    choices={CONTEXT_MODE_CHOICES}
                    value={contextMode}
                    onChange={(val) =>
                      setContextMode(val as ContextTransferMode)
                    }
                    disabled={submittingHandoff}
                  />
                </div>

                {handoffError && (
                  <div
                    role="alert"
                    className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive"
                  >
                    {handoffError}
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-border/70 bg-muted/20">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={submittingHandoff}
                  onClick={() => setHandoffModalOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  data-testid="confirm-handoff-worker-btn"
                  disabled={submittingHandoff}
                  onClick={() => void handleConfirmHandoff()}
                  className="gap-1.5"
                >
                  {submittingHandoff && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  )}
                  <span>Hand off session</span>
                </Button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {showPathPicker && selectedTargetNode && (
        <RemotePathPickerModal
          mode="directory"
          initialPath={targetRemotePath || undefined}
          workerNodeId={selectedTargetNode.id}
          workerNodeName={selectedTargetNode.name}
          onSelect={(picked) => {
            setTargetRemotePath(picked);
            setShowPathPicker(false);
            setHandoffError(null);
          }}
          onClose={() => setShowPathPicker(false)}
        />
      )}
    </div>
  );
}
