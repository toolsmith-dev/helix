import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Folder,
  FolderCheck,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitFork,
  Laptop,
  Loader2,
  Lock,
  MessageSquare,
  Search,
  Server,
  UploadCloud,
  X,
} from "lucide-react";
import { upsertProjectNodeMapping } from "../api";
import { cn } from "../lib/utils";
import type {
  Project,
  ProjectGitBranches,
  ProjectNodeMapping,
  RemoteSyncMode,
  WorkerNode,
} from "../types";
import RemotePathPickerModal from "./RemotePathPickerModal";

function formatWorkerKindShort(kind: string): string {
  switch (kind) {
    case "remote_helix":
      return "Remote Helix";
    case "ssh_remote":
      return "SSH";
    case "container_profile":
      return "Container";
    default:
      return kind;
  }
}

function projectSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "project";
}

export interface NewChatContextBarProps {
  projects: Project[];
  selectedProjectId: string | null;
  onSelectProject: (projectId: string | null) => Promise<void> | void;
  onRequestCreateProject?: () => void;
  gitBranches: ProjectGitBranches | null;
  loadingBranches?: boolean;
  useWorktree: boolean;
  onSelectBranch: (branch: string) => Promise<void> | void;
  onSelectWorktree: () => void;
  branchError?: string | null;
  onClearBranchError?: () => void;
  disabled?: boolean;
  switchingProject?: boolean;
  switchingBranch?: boolean;
  // Remote worker selection (Issue #29)
  workerNodes?: WorkerNode[];
  selectedWorkerNodeId?: string | null;
  onSelectWorkerNode?: (nodeId: string | null) => Promise<void> | void;
  workerLocked?: boolean;
  projectNodeMappings?: ProjectNodeMapping[];
  remoteWorkingDir?: string | null;
  remoteSyncMode?: RemoteSyncMode | null;
  onSelectRemoteExistingPath?: (
    path: string,
    savedMapping?: ProjectNodeMapping,
  ) => Promise<void> | void;
  onSelectRemoteSyncMode?: (mode: RemoteSyncMode) => void;
  loadingWorker?: boolean;
}

type OpenDropdown = "project" | "branch" | "worker" | null;

export default function NewChatContextBar({
  projects,
  selectedProjectId,
  onSelectProject,
  onRequestCreateProject,
  gitBranches,
  loadingBranches = false,
  useWorktree,
  onSelectBranch,
  onSelectWorktree,
  branchError,
  onClearBranchError,
  disabled = false,
  switchingProject = false,
  switchingBranch = false,
  workerNodes = [],
  selectedWorkerNodeId = null,
  onSelectWorkerNode,
  workerLocked = false,
  projectNodeMappings = [],
  remoteWorkingDir = null,
  remoteSyncMode = null,
  onSelectRemoteExistingPath,
  onSelectRemoteSyncMode,
  loadingWorker = false,
}: NewChatContextBarProps) {
  const [openDropdown, setOpenDropdown] = useState<OpenDropdown>(null);
  const [projectQuery, setProjectQuery] = useState("");
  const [branchQuery, setBranchQuery] = useState("");
  const [workerQuery, setWorkerQuery] = useState("");
  const [showRemotePathPicker, setShowRemotePathPicker] = useState(false);
  const [savingMapping, setSavingMapping] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [localSavedMapping, setLocalSavedMapping] =
    useState<ProjectNodeMapping | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const projectSearchRef = useRef<HTMLInputElement>(null);
  const branchSearchRef = useRef<HTMLInputElement>(null);
  const workerSearchRef = useRef<HTMLInputElement>(null);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );

  const enabledWorkerNodes = useMemo(
    () => workerNodes.filter((n) => n.enabled),
    [workerNodes],
  );

  const selectedWorkerNode = useMemo(
    () =>
      selectedWorkerNodeId
        ? enabledWorkerNodes.find((n) => n.id === selectedWorkerNodeId) ??
          workerNodes.find((n) => n.id === selectedWorkerNodeId) ??
          null
        : null,
    [enabledWorkerNodes, workerNodes, selectedWorkerNodeId],
  );

  const filteredWorkers = useMemo(() => {
    const q = workerQuery.trim().toLowerCase();
    if (!q) return enabledWorkerNodes;
    return enabledWorkerNodes.filter(
      (n) =>
        n.name.toLowerCase().includes(q) ||
        n.kind.toLowerCase().includes(q) ||
        (n.os && n.os.toLowerCase().includes(q)) ||
        (n.labels ?? []).some((l) => l.toLowerCase().includes(q)),
    );
  }, [enabledWorkerNodes, workerQuery]);

  const activeProjectMapping = useMemo(() => {
    if (!selectedProject || !selectedWorkerNode) return null;
    if (
      localSavedMapping &&
      localSavedMapping.projectId === selectedProject.id &&
      localSavedMapping.nodeId === selectedWorkerNode.id
    ) {
      return localSavedMapping;
    }
    return (
      projectNodeMappings.find(
        (m) =>
          m.projectId === selectedProject.id &&
          m.nodeId === selectedWorkerNode.id,
      ) ?? null
    );
  }, [
    selectedProject,
    selectedWorkerNode,
    projectNodeMappings,
    localSavedMapping,
  ]);

  useEffect(() => {
    setMappingError(null);
    setShowRemotePathPicker(false);
  }, [selectedProjectId, selectedWorkerNodeId]);

  const effectiveMappedPath =
    remoteWorkingDir || activeProjectMapping?.remoteWorkingDir || null;
  const isMappedProject = Boolean(activeProjectMapping);

  const handlePickRemoteFolder = async (pickedPath: string) => {
    setShowRemotePathPicker(false);
    if (!selectedProject || !selectedWorkerNode) return;
    setSavingMapping(true);
    setMappingError(null);
    try {
      const saved = await upsertProjectNodeMapping({
        projectId: selectedProject.id,
        nodeId: selectedWorkerNode.id,
        remoteWorkingDir: pickedPath,
        syncStrategy: "none",
      });
      setLocalSavedMapping(saved);
      onSelectRemoteSyncMode?.("existing_path");
      await onSelectRemoteExistingPath?.(pickedPath, saved);
    } catch (err) {
      setMappingError(`Failed to save remote folder mapping: ${String(err)}`);
    } finally {
      setSavingMapping(false);
    }
  };

  const filteredProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.working_dir.toLowerCase().includes(q),
    );
  }, [projects, projectQuery]);

  const branchList = useMemo(() => {
    if (!gitBranches) return [];
    const seen = new Set<string>();
    const list: string[] = [];
    if (gitBranches.currentBranch) {
      seen.add(gitBranches.currentBranch);
      list.push(gitBranches.currentBranch);
    }
    for (const b of gitBranches.branches) {
      if (!seen.has(b)) {
        seen.add(b);
        list.push(b);
      }
    }
    return list;
  }, [gitBranches]);

  const filteredBranches = useMemo(() => {
    const q = branchQuery.trim().toLowerCase();
    if (!q) return branchList;
    return branchList.filter((b) => b.toLowerCase().includes(q));
  }, [branchList, branchQuery]);

  const showBranchPicker =
    !selectedWorkerNode &&
    Boolean(selectedProject) &&
    (loadingBranches ||
      Boolean(gitBranches?.currentBranch) ||
      (gitBranches?.branches?.length ?? 0) > 0);

  const activeBranchLabel = useWorktree
    ? "New Worktree"
    : gitBranches?.currentBranch ||
      gitBranches?.defaultBranch ||
      branchList[0] ||
      "Branch";

  useEffect(() => {
    if (!openDropdown) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpenDropdown(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenDropdown(null);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [openDropdown]);

  useEffect(() => {
    if (openDropdown === "project") {
      setProjectQuery("");
      requestAnimationFrame(() => projectSearchRef.current?.focus());
    } else if (openDropdown === "branch") {
      setBranchQuery("");
      requestAnimationFrame(() => branchSearchRef.current?.focus());
    } else if (openDropdown === "worker") {
      setWorkerQuery("");
      requestAnimationFrame(() => workerSearchRef.current?.focus());
    }
  }, [openDropdown]);

  return (
    <div
      ref={containerRef}
      data-testid="new-chat-context-bar"
      className="flex flex-col border-b border-border/50 bg-muted/20 px-3 py-1.5 rounded-t-xl"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {/* Project selector */}
        <div className="relative">
          <button
            type="button"
            disabled={disabled || switchingProject}
            aria-label="Select project"
            aria-expanded={openDropdown === "project"}
            onClick={() =>
              setOpenDropdown((prev) => (prev === "project" ? null : "project"))
            }
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50",
              openDropdown === "project"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
            )}
          >
            {switchingProject ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
            ) : selectedProject ? (
              <Folder className="h-3.5 w-3.5 shrink-0 text-foreground/80" />
            ) : (
              <MessageSquare className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="max-w-[180px] truncate text-foreground/90">
              {selectedProject ? selectedProject.name : "No Project"}
            </span>
            <ChevronDown className="h-3 w-3 opacity-60 shrink-0" />
          </button>

          {openDropdown === "project" && (
            <div
              role="menu"
              aria-label="Projects"
              className="absolute bottom-full left-0 mb-1.5 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card text-card-foreground shadow-xl z-50 overflow-hidden"
            >
              <div className="flex items-center gap-2 border-b border-border/60 px-2.5 py-2">
                <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                <input
                  ref={projectSearchRef}
                  type="text"
                  value={projectQuery}
                  onChange={(e) => setProjectQuery(e.target.value)}
                  placeholder="Search projects..."
                  className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
              </div>

              <div className="max-h-56 overflow-y-auto py-1">
                {filteredProjects.length === 0 ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    {projects.length === 0
                      ? "No projects yet"
                      : "No matching projects"}
                  </div>
                ) : (
                  filteredProjects.map((project) => {
                    const isSelected = project.id === selectedProjectId;
                    return (
                      <button
                        key={project.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        onClick={() => {
                          setOpenDropdown(null);
                          if (!isSelected) {
                            void onSelectProject(project.id);
                          }
                        }}
                        className={cn(
                          "w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors cursor-pointer",
                          isSelected
                            ? "bg-accent/70 text-foreground font-medium"
                            : "text-foreground/90 hover:bg-accent/50",
                        )}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <Folder className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                          <span className="truncate">{project.name}</span>
                        </span>
                        {isSelected && (
                          <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                        )}
                      </button>
                    );
                  })
                )}
              </div>

              {onRequestCreateProject && (
                <div className="border-t border-border/60 py-1">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenDropdown(null);
                      onRequestCreateProject();
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-xs text-foreground/90 hover:bg-accent/50 transition-colors cursor-pointer"
                  >
                    <FolderPlus className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span>New Project</span>
                  </button>
                </div>
              )}

              <div className="border-t border-border/60 py-1">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={selectedProjectId === null}
                  onClick={() => {
                    setOpenDropdown(null);
                    if (selectedProjectId !== null) {
                      void onSelectProject(null);
                    }
                  }}
                  className={cn(
                    "w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors cursor-pointer",
                    selectedProjectId === null
                      ? "bg-accent/70 text-foreground font-medium"
                      : "text-foreground/90 hover:bg-accent/50",
                  )}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <MessageSquare className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span className="truncate">No Project</span>
                    <span className="text-[10px] text-muted-foreground">
                      Quick chat
                    </span>
                  </span>
                  {selectedProjectId === null && (
                    <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                  )}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Git Branch / Worktree selector */}
        {showBranchPicker && (
          <div className="relative">
            <button
              type="button"
              disabled={disabled || loadingBranches || switchingBranch}
              aria-label="Select git branch or worktree"
              aria-expanded={openDropdown === "branch"}
              onClick={() =>
                setOpenDropdown((prev) => (prev === "branch" ? null : "branch"))
              }
              className={cn(
                "inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50",
                openDropdown === "branch"
                  ? "bg-accent text-foreground"
                  : useWorktree
                    ? "bg-primary/10 text-primary hover:bg-primary/15"
                    : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
              )}
            >
              {loadingBranches || switchingBranch ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
              ) : useWorktree ? (
                <GitFork className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <GitBranch className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="max-w-[160px] truncate">{activeBranchLabel}</span>
              <ChevronDown className="h-3 w-3 opacity-60 shrink-0" />
            </button>

            {openDropdown === "branch" && (
              <div
                role="menu"
                aria-label="Git branches"
                className="absolute bottom-full left-0 mb-1.5 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card text-card-foreground shadow-xl z-50 overflow-hidden"
              >
                <div className="flex items-center gap-2 border-b border-border/60 px-2.5 py-2">
                  <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <input
                    ref={branchSearchRef}
                    type="text"
                    value={branchQuery}
                    onChange={(e) => setBranchQuery(e.target.value)}
                    placeholder="Search branches..."
                    className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                  />
                </div>

                {selectedProject && (
                  <div className="flex items-center gap-2 px-3 pt-2 pb-1 text-[11px] text-muted-foreground">
                    <Folder className="h-3 w-3 shrink-0" />
                    <span className="truncate">{selectedProject.name}</span>
                  </div>
                )}

                <div className="max-h-52 overflow-y-auto py-1">
                  {filteredBranches.length === 0 ? (
                    <div className="px-3 py-2 text-xs text-muted-foreground">
                      No matching branches
                    </div>
                  ) : (
                    filteredBranches.map((branch) => {
                      const isCurrent =
                        !useWorktree && branch === gitBranches?.currentBranch;
                      return (
                        <button
                          key={branch}
                          type="button"
                          role="menuitemradio"
                          aria-checked={isCurrent}
                          onClick={() => {
                            setOpenDropdown(null);
                            void onSelectBranch(branch);
                          }}
                          className={cn(
                            "w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors cursor-pointer",
                            isCurrent
                              ? "bg-accent/70 text-foreground font-medium"
                              : "text-foreground/90 hover:bg-accent/50",
                          )}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <GitBranch className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                            <span className="truncate">{branch}</span>
                          </span>
                          {isCurrent && (
                            <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                          )}
                        </button>
                      );
                    })
                  )}
                </div>

                <div className="border-t border-border/60 py-1">
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={useWorktree}
                    onClick={() => {
                      setOpenDropdown(null);
                      onSelectWorktree();
                    }}
                    className={cn(
                      "w-full flex items-center justify-between gap-2 px-3 py-2 text-left transition-colors cursor-pointer",
                      useWorktree
                        ? "bg-primary/10 text-foreground"
                        : "text-foreground/90 hover:bg-accent/50",
                    )}
                  >
                    <span className="flex items-start gap-2 min-w-0">
                      <GitFork className="h-3.5 w-3.5 text-muted-foreground shrink-0 mt-0.5" />
                      <span className="min-w-0">
                        <span className="block text-xs font-medium leading-tight">
                          Work in a New Worktree
                        </span>
                        <span className="block text-[11px] text-muted-foreground leading-tight mt-0.5">
                          Keeps your checkout untouched
                        </span>
                      </span>
                    </span>
                    {useWorktree && (
                      <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                    )}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Execution Worker selector (defaults to Local) */}
        <div className="relative">
          <button
            type="button"
            disabled={
              disabled ||
              workerLocked ||
              loadingWorker ||
              !onSelectWorkerNode
            }
            aria-label="Select execution worker"
            aria-expanded={openDropdown === "worker"}
            title={
              workerLocked
                ? "Worker binding is locked after the first message"
                : selectedWorkerNode
                  ? `Running on ${selectedWorkerNode.name} (${formatWorkerKindShort(selectedWorkerNode.kind)})`
                  : "Execution worker: Local (this machine)"
            }
            onClick={() => {
              if (workerLocked || !onSelectWorkerNode) return;
              setOpenDropdown((prev) => (prev === "worker" ? null : "worker"));
            }}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed",
              openDropdown === "worker"
                ? "bg-accent text-foreground"
                : selectedWorkerNode
                  ? "bg-info/15 text-info border border-info/30 hover:bg-info/20"
                  : "text-muted-foreground hover:bg-accent/70 hover:text-foreground",
            )}
          >
            {loadingWorker ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
            ) : selectedWorkerNode ? (
              <Server className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <Laptop className="h-3.5 w-3.5 shrink-0 opacity-80" />
            )}
            <span className="max-w-[180px] truncate">
              Worker: {selectedWorkerNode ? selectedWorkerNode.name : "Local"}
            </span>
            {workerLocked ? (
              <Lock className="h-3 w-3 opacity-70 shrink-0" />
            ) : (
              <ChevronDown className="h-3 w-3 opacity-60 shrink-0" />
            )}
          </button>

          {openDropdown === "worker" && !workerLocked && (
            <div
              role="menu"
              aria-label="Execution workers"
              className="absolute bottom-full left-0 mb-1.5 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-card text-card-foreground shadow-xl z-50 overflow-hidden"
            >
              {enabledWorkerNodes.length > 0 && (
                <div className="flex items-center gap-2 border-b border-border/60 px-2.5 py-2">
                  <Search className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                  <input
                    ref={workerSearchRef}
                    type="text"
                    value={workerQuery}
                    onChange={(e) => setWorkerQuery(e.target.value)}
                    placeholder="Search workers..."
                    className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                  />
                </div>
              )}

              <div className="max-h-56 overflow-y-auto py-1">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={!selectedWorkerNodeId}
                  onClick={() => {
                    setOpenDropdown(null);
                    if (selectedWorkerNodeId !== null) {
                      void onSelectWorkerNode?.(null);
                    }
                  }}
                  className={cn(
                    "w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors cursor-pointer",
                    !selectedWorkerNodeId
                      ? "bg-accent/70 text-foreground font-medium"
                      : "text-foreground/90 hover:bg-accent/50",
                  )}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <Laptop className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span className="truncate">Local</span>
                    <span className="text-[10px] text-muted-foreground">
                      This machine
                    </span>
                  </span>
                  {!selectedWorkerNodeId && (
                    <Check className="h-3.5 w-3.5 text-primary shrink-0" />
                  )}
                </button>

                {enabledWorkerNodes.length > 0 && (
                  <div className="my-1 border-t border-border/60" />
                )}

                {enabledWorkerNodes.length === 0 ? (
                  <div className="px-3 py-2 text-[11px] text-muted-foreground">
                    No remote workers configured yet. Add nodes in Settings &rarr; Worker Nodes.
                  </div>
                ) : filteredWorkers.length === 0 ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    No matching workers
                  </div>
                ) : (
                  filteredWorkers.map((node) => {
                    const isSelected = node.id === selectedWorkerNodeId;
                    const meta = [
                      formatWorkerKindShort(node.kind),
                      node.os,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <button
                        key={node.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        onClick={() => {
                          setOpenDropdown(null);
                          if (!isSelected) {
                            void onSelectWorkerNode?.(node.id);
                          }
                        }}
                        className={cn(
                          "w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors cursor-pointer",
                          isSelected
                            ? "bg-info/15 text-foreground font-medium"
                            : "text-foreground/90 hover:bg-accent/50",
                        )}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <Server className="h-3.5 w-3.5 text-info shrink-0" />
                          <span className="min-w-0">
                            <span className="block truncate">{node.name}</span>
                            {meta && (
                              <span className="block text-[10px] text-muted-foreground truncate">
                                {meta}
                              </span>
                            )}
                          </span>
                        </span>
                        {isSelected && (
                          <Check className="h-3.5 w-3.5 text-info shrink-0" />
                        )}
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Remote folder / sync choice bar when a remote worker + project are selected */}
      {selectedWorkerNode && selectedProject && (
        <div className="mt-1.5 pt-1.5 border-t border-border/40 text-[11px]">
          {isMappedProject && remoteSyncMode !== "git_bundle" ? (
            <div
              data-testid="remote-mapped-path-bar"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-success/10 border border-success/25 px-2.5 py-1.5"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <FolderCheck className="h-3.5 w-3.5 text-success shrink-0" />
                <span className="text-muted-foreground shrink-0">
                  Remote folder:
                </span>
                <code className="font-mono text-foreground truncate">
                  {effectiveMappedPath}
                </code>
                <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10px] font-medium text-success shrink-0">
                  No sync
                </span>
              </div>
              {!workerLocked && !disabled && (
                <button
                  type="button"
                  disabled={savingMapping}
                  onClick={() => setShowRemotePathPicker(true)}
                  className="text-[11px] font-medium text-primary hover:underline cursor-pointer shrink-0 disabled:opacity-50"
                >
                  Change folder
                </button>
              )}
            </div>
          ) : (
            <div
              data-testid="remote-unmapped-choice-bar"
              className="flex flex-col gap-1.5 rounded-lg bg-info/[0.06] border border-info/25 px-2.5 py-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-muted-foreground">
                  Choose how <span className="font-medium text-foreground">{selectedProject.name}</span> runs on{" "}
                  <span className="font-medium text-foreground">{selectedWorkerNode.name}</span>:
                </span>
                {savingMapping && (
                  <span className="inline-flex items-center gap-1 text-[10px] text-primary">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Saving mapping…
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={disabled || workerLocked || savingMapping}
                  aria-pressed={remoteSyncMode === "existing_path"}
                  onClick={() => setShowRemotePathPicker(true)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50",
                    remoteSyncMode === "existing_path"
                      ? "border-success/50 bg-success/15 text-success"
                      : "border-border bg-background/70 text-foreground hover:bg-accent/70",
                  )}
                >
                  <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                  <span>Use existing remote folder (no sync)</span>
                </button>
                <button
                  type="button"
                  disabled={disabled || workerLocked || savingMapping}
                  aria-pressed={remoteSyncMode === "git_bundle"}
                  onClick={() => onSelectRemoteSyncMode?.("git_bundle")}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50",
                    remoteSyncMode === "git_bundle"
                      ? "border-info/50 bg-info/15 text-info"
                      : "border-border bg-background/70 text-foreground hover:bg-accent/70",
                  )}
                >
                  <UploadCloud className="h-3.5 w-3.5 shrink-0" />
                  <span>Auto-sync via git bundle</span>
                </button>
              </div>
              {remoteSyncMode === "git_bundle" && (
                <div className="text-[10px] text-muted-foreground">
                  Bundles the local git repo into{" "}
                  <code className="font-mono text-foreground/80">
                    ~/helix-workspaces/{projectSlug(selectedProject.name)}
                  </code>{" "}
                  on first prompt.
                </div>
              )}
              {remoteSyncMode === "existing_path" && effectiveMappedPath && (
                <div className="flex items-center gap-1.5 text-[10px] text-success">
                  <FolderCheck className="h-3 w-3 shrink-0" />
                  <span className="font-mono truncate">{effectiveMappedPath}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {mappingError && (
        <div
          role="alert"
          className="mt-1.5 flex items-start justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          <span className="flex items-start gap-1.5 min-w-0">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <span className="break-words">{mappingError}</span>
          </span>
          <button
            type="button"
            aria-label="Dismiss remote folder error"
            onClick={() => setMappingError(null)}
            className="shrink-0 opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {showRemotePathPicker && selectedWorkerNode && (
        <RemotePathPickerModal
          mode="directory"
          workerNodeId={selectedWorkerNode.id}
          workerNodeName={selectedWorkerNode.name}
          initialPath={effectiveMappedPath ?? undefined}
          title={`Select Remote Folder on ${selectedWorkerNode.name}`}
          onSelect={(picked) => {
            void handlePickRemoteFolder(picked);
          }}
          onClose={() => setShowRemotePathPicker(false)}
        />
      )}

      {branchError && (
        <div
          role="alert"
          className="mt-1.5 flex items-start justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
        >
          <span className="flex items-start gap-1.5 min-w-0">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <span className="break-words">{branchError}</span>
          </span>
          {onClearBranchError && (
            <button
              type="button"
              aria-label="Dismiss branch error"
              onClick={onClearBranchError}
              className="shrink-0 opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
