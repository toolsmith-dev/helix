import {
  type ChangeEvent,
  type DragEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ClipboardPaste,
  FileJson,
  GitBranch,
  Loader2,
  RotateCcw,
  Save,
  Server,
  Upload,
  Users,
  Workflow,
  X,
} from "lucide-react";
import type {
  AgentConnection,
  TeamPresetInput,
  TeamWorkflowMode,
  WorkerNode,
} from "../../types";
import { cn } from "../../lib/utils";
import SearchableConfigSelect, {
  type SelectChoice,
} from "../SearchableConfigSelect";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import type { TeamworkDraftConfig } from "./TeamworkComposerControl";
import { getRoleVisualMeta } from "./TeamworkSetupPanel";
import {
  parseAndResolvePortableTeam,
  type AgentMatchKind,
  type WorkerNodeMatchKind,
} from "./teamExport";

export interface TeamImportModalProps {
  isOpen: boolean;
  agents: AgentConnection[];
  workerNodes?: WorkerNode[];
  projectId?: string | null;
  onClose: () => void;
  onLoadIntoDraft: (draft: TeamworkDraftConfig) => void;
  onSaveAsPreset?: (input: TeamPresetInput) => Promise<void> | void;
}

const EMPTY_WORKER_NODES: WorkerNode[] = [];

function formatWorkflowModeLabel(mode: TeamWorkflowMode): string {
  switch (mode) {
    case "direct":
      return "Direct DAG";
    case "planner_hydrated":
      return "Planner Hydrated";
    default:
      return "Dynamic Planner";
  }
}

function getMatchBadge(
  matchKind: AgentMatchKind | WorkerNodeMatchKind,
  overridden: boolean,
): { label: string; className: string } {
  if (overridden) {
    return {
      label: "Remapped",
      className: "bg-sky-500/15 text-sky-400 border-sky-500/30",
    };
  }
  switch (matchKind) {
    case "exact_name":
    case "case_insensitive_name":
      return {
        label: "Matched",
        className: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
      };
    case "type_hint":
      return {
        label: "Type Match",
        className: "bg-emerald-500/15 text-emerald-400 border-emerald-500/30",
      };
    case "unmatched":
      return {
        label: "Fallback",
        className: "bg-amber-500/15 text-amber-400 border-amber-500/30",
      };
    default:
      return {
        label: "Default",
        className: "bg-muted text-muted-foreground border-border/60",
      };
  }
}

export default function TeamImportModal({
  isOpen,
  agents,
  workerNodes = EMPTY_WORKER_NODES,
  projectId = null,
  onClose,
  onLoadIntoDraft,
  onSaveAsPreset,
}: TeamImportModalProps) {
  const [rawJson, setRawJson] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [teamName, setTeamName] = useState("");
  const [teamDescription, setTeamDescription] = useState("");
  const [roleAgentOverrides, setRoleAgentOverrides] = useState<
    Record<number, string>
  >({});
  const [roleNodeOverrides, setRoleNodeOverrides] = useState<
    Record<number, string>
  >({});
  const [stepAgentOverrides, setStepAgentOverrides] = useState<
    Record<string, string>
  >({});
  const [stepNodeOverrides, setStepNodeOverrides] = useState<
    Record<string, string>
  >({});
  const [savingPreset, setSavingPreset] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const parseResult = useMemo(
    () =>
      rawJson.trim()
        ? parseAndResolvePortableTeam(rawJson, agents, workerNodes)
        : null,
    [rawJson, agents, workerNodes],
  );

  const resolved = parseResult?.ok ? parseResult.resolved : undefined;

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Let open SearchableConfigSelect popovers handle Escape first.
        if (document.querySelector('[data-searchable-select-popover="true"]')) {
          return;
        }
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!resolved) {
      return;
    }
    setTeamName(resolved.name);
    setTeamDescription(resolved.description);
    setRoleAgentOverrides({});
    setRoleNodeOverrides({});
    setStepAgentOverrides({});
    setStepNodeOverrides({});
    setActionError(null);
  }, [resolved]);

  const agentChoices = useMemo<SelectChoice[]>(
    () =>
      agents.map((a) => ({
        value: a.id,
        name: a.name,
        description: a.is_default ? `${a.transport} · default` : a.transport,
      })),
    [agents],
  );

  const workerNodeChoices = useMemo<SelectChoice[]>(
    () =>
      workerNodes.map((n) => ({
        value: n.id,
        name: n.name,
        description: [n.os, n.kind].filter(Boolean).join(" · "),
      })),
    [workerNodes],
  );

  const showWorkerNodeSelectors = useMemo(() => {
    if (workerNodes.length > 0) return true;
    if (!resolved) return false;
    return (
      resolved.roleMatches.some((r) => Boolean(r.targetNodeNameHint)) ||
      resolved.nodeMatches.some((n) => Boolean(n.targetNodeNameHint))
    );
  }, [workerNodes.length, resolved]);

  const stepMatchesWithHints = useMemo(() => {
    if (!resolved) return [];
    return resolved.nodeMatches.filter(
      (m) =>
        Boolean(m.agentNameHint) ||
        Boolean(m.agentTypeHint) ||
        Boolean(m.targetNodeNameHint),
    );
  }, [resolved]);

  const handleLoadFile = (file: File) => {
    setFileName(file.name);
    setActionError(null);
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === "string" ? reader.result : "";
      setRawJson(content);
    };
    reader.onerror = () => {
      setActionError("Failed to read the selected file.");
    };
    reader.readAsText(file);
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      handleLoadFile(file);
    }
    e.target.value = "";
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      handleLoadFile(file);
    }
  };

  const handlePasteFromClipboard = async () => {
    setActionError(null);
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setRawJson(text);
        setFileName(null);
      }
    } catch {
      setActionError("Unable to read clipboard. Paste directly into the JSON box.");
    }
  };

  const buildFinalConfig = () => {
    if (!resolved) return null;

    const finalRoles = resolved.roles.map((role, idx) => {
      const agentOverride = roleAgentOverrides[idx];
      const nodeOverride = roleNodeOverrides[idx];
      return {
        ...role,
        agentConnectionId:
          agentOverride !== undefined
            ? agentOverride || null
            : role.agentConnectionId ?? null,
        targetNodeId:
          nodeOverride !== undefined
            ? nodeOverride || null
            : role.targetNodeId ?? null,
      };
    });

    const finalWorkflow = resolved.workflow
      ? {
          nodes: resolved.workflow.nodes.map((node) => {
            const agentOverride = stepAgentOverrides[node.nodeKey];
            const nodeOverride = stepNodeOverrides[node.nodeKey];
            return {
              ...node,
              agentConnectionId:
                agentOverride !== undefined
                  ? agentOverride || null
                  : node.agentConnectionId ?? null,
              targetNodeId:
                nodeOverride !== undefined
                  ? nodeOverride || null
                  : node.targetNodeId ?? null,
            };
          }),
          edges: resolved.workflow.edges.map((e) => ({ ...e })),
        }
      : null;

    return {
      name: teamName.trim() || resolved.name,
      description: teamDescription.trim(),
      roles: finalRoles,
      maxParallelWorkers: resolved.maxParallelWorkers,
      maxRetries: resolved.maxRetries,
      autoRunPlan: resolved.autoRunPlan,
      autoApproveWorkers: resolved.autoApproveWorkers,
      workflowMode: resolved.workflowMode,
      workflow: finalWorkflow,
    };
  };

  const handleLoadIntoDraft = () => {
    const finalConfig = buildFinalConfig();
    if (!finalConfig) return;
    onLoadIntoDraft({
      presetId: null,
      roles: finalConfig.roles,
      maxParallelWorkers: finalConfig.maxParallelWorkers,
      maxRetries: finalConfig.maxRetries,
      autoRunPlan: finalConfig.autoRunPlan,
      autoApproveWorkers: finalConfig.autoApproveWorkers,
      autoRoles: false,
      workflowMode: finalConfig.workflowMode,
      workflow: finalConfig.workflow,
    });
    onClose();
  };

  const handleSaveAsPreset = async () => {
    if (!onSaveAsPreset) return;
    const finalConfig = buildFinalConfig();
    if (!finalConfig) return;
    setSavingPreset(true);
    setActionError(null);
    try {
      await onSaveAsPreset({
        name: finalConfig.name,
        description: finalConfig.description,
        projectId,
        roles: finalConfig.roles,
        maxParallelWorkers: finalConfig.maxParallelWorkers,
        maxRetries: finalConfig.maxRetries,
        autoRunPlan: finalConfig.autoRunPlan,
        autoApproveWorkers: finalConfig.autoApproveWorkers,
        workflowMode: finalConfig.workflowMode,
        workflow: finalConfig.workflow,
      });
      onClose();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to save imported preset.",
      );
    } finally {
      setSavingPreset(false);
    }
  };

  if (!isOpen) return null;

  const modalContent = (
    <div
      data-testid="team-import-modal-backdrop"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Import Team Configuration"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[780px] max-h-[90dvh] flex flex-col rounded-xl border border-border bg-background text-foreground shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between gap-3 px-5 py-3.5 border-b border-border bg-card/60">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-8 w-8 rounded-lg border border-primary/30 bg-primary/15 text-primary flex items-center justify-center shrink-0">
              <FileJson className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground leading-tight">
                Import Team (.helix-team.json)
              </h2>
              <p className="text-[11px] text-muted-foreground truncate">
                Upload or paste a portable team configuration, preview its workflow DAG, and remap local agents.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close import modal"
            onClick={onClose}
            className="h-7 w-7 text-muted-foreground hover:text-foreground shrink-0"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {/* File Dropzone + Paste Controls */}
          <div className="space-y-2.5">
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              className={cn(
                "rounded-lg border border-dashed px-4 py-3 transition-colors flex flex-wrap items-center justify-between gap-3",
                isDragging
                  ? "border-primary bg-primary/10"
                  : "border-border bg-card/40 hover:border-primary/40",
              )}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <Upload className="h-4 w-4 text-muted-foreground shrink-0" />
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground truncate">
                    {fileName
                      ? `Loaded: ${fileName}`
                      : "Drop a .helix-team.json file here or browse"}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    Supports schemaVersion 1 portable team exports
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,.helix-team.json,application/json"
                  aria-label="Upload team JSON file"
                  onChange={handleFileInputChange}
                  className="hidden"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  className="h-7 px-2.5 text-xs gap-1.5"
                >
                  <Upload className="h-3.5 w-3.5" />
                  Choose File
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handlePasteFromClipboard}
                  className="h-7 px-2.5 text-xs gap-1.5"
                >
                  <ClipboardPaste className="h-3.5 w-3.5" />
                  Paste
                </Button>
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="team-import-json-input"
                  className="text-[11px] font-medium text-muted-foreground"
                >
                  Team JSON Payload
                </label>
                {rawJson && (
                  <button
                    type="button"
                    onClick={() => {
                      setRawJson("");
                      setFileName(null);
                      setActionError(null);
                    }}
                    className="text-[11px] text-muted-foreground hover:text-foreground transition-colors"
                  >
                    Clear
                  </button>
                )}
              </div>
              <Textarea
                id="team-import-json-input"
                aria-label="Team JSON payload"
                value={rawJson}
                onChange={(e) => {
                  setRawJson(e.target.value);
                  setActionError(null);
                }}
                placeholder='Paste .helix-team.json contents here (e.g. {"schemaVersion": 1, "team": { ... }})'
                rows={4}
                className="font-mono text-[11px] leading-relaxed resize-y bg-card/30"
              />
            </div>
          </div>

          {/* Validation Errors */}
          {parseResult && !parseResult.ok && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 space-y-1"
            >
              <div className="flex items-center gap-1.5 text-xs font-semibold text-destructive">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                Invalid team configuration
              </div>
              <ul className="list-disc pl-5 space-y-0.5 text-[11px] text-destructive/90">
                {parseResult.errors.map((err, i) => (
                  <li key={i}>{err}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Action Error */}
          {actionError && (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2 text-xs text-destructive flex items-center gap-2"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{actionError}</span>
            </div>
          )}

          {/* Valid Preview & Remapping */}
          {resolved && (
            <div className="space-y-4">
              {/* Warnings Banner */}
              {parseResult && parseResult.warnings.length > 0 && (
                <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 space-y-1">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-400">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                    Import notes ({parseResult.warnings.length})
                  </div>
                  <ul className="list-disc pl-5 space-y-0.5 text-[11px] text-amber-300/90">
                    {parseResult.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Summary & Rename Card */}
              <div className="rounded-lg border border-border bg-card/50 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-400">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    Valid Team Export (v1)
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-primary/30 bg-primary/10 text-primary font-medium">
                      <Workflow className="h-3 w-3" />
                      {formatWorkflowModeLabel(resolved.workflowMode)}
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-border bg-muted/60 text-muted-foreground">
                      <Users className="h-3 w-3" />
                      {resolved.roles.length} role
                      {resolved.roles.length === 1 ? "" : "s"}
                    </span>
                    {resolved.workflow && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-border bg-muted/60 text-muted-foreground">
                        {resolved.workflow.nodes.length} steps ·{" "}
                        {resolved.workflow.edges.length} edges
                      </span>
                    )}
                    <span className="inline-flex items-center px-2 py-0.5 rounded-full border border-border bg-muted/60 text-muted-foreground">
                      Max {resolved.maxParallelWorkers} parallel ·{" "}
                      {resolved.maxRetries < 0
                        ? "∞"
                        : resolved.maxRetries}{" "}
                      retries
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div className="space-y-1">
                    <label
                      htmlFor="team-import-name"
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      Team Name
                    </label>
                    <Input
                      id="team-import-name"
                      aria-label="Imported team name"
                      value={teamName}
                      onChange={(e) => setTeamName(e.target.value)}
                      placeholder="Team name"
                      className="h-8 text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      htmlFor="team-import-description"
                      className="text-[11px] font-medium text-muted-foreground"
                    >
                      Description
                    </label>
                    <Input
                      id="team-import-description"
                      aria-label="Imported team description"
                      value={teamDescription}
                      onChange={(e) => setTeamDescription(e.target.value)}
                      placeholder="Optional description"
                      className="h-8 text-xs"
                    />
                  </div>
                </div>
              </div>

              {/* Workflow Preview */}
              {resolved.workflow && resolved.workflow.nodes.length > 0 && (
                <div className="rounded-lg border border-border bg-card/40 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                      <Workflow className="h-3.5 w-3.5 text-primary" />
                      Workflow Preview ({resolved.workflow.nodes.length} steps)
                    </h3>
                    <span className="text-[11px] text-muted-foreground">
                      {resolved.workflow.edges.length} dependenc
                      {resolved.workflow.edges.length === 1 ? "y" : "ies"}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {resolved.workflow.nodes.map((node) => {
                      const visual = getRoleVisualMeta(node.role);
                      const deps = resolved.workflow!.edges
                        .filter((e) => e.target === node.nodeKey)
                        .map((e) => e.source);
                      return (
                        <div
                          key={node.nodeKey}
                          className="rounded-md border border-border/80 bg-background/70 px-2.5 py-2 space-y-1"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="font-mono text-[10px] font-semibold px-1.5 py-0.5 rounded bg-primary/15 text-primary shrink-0">
                                {node.nodeKey}
                              </span>
                              <span className="text-xs font-medium text-foreground truncate">
                                {node.title || node.nodeKey}
                              </span>
                            </div>
                            <span
                              className={cn(
                                "text-[10px] px-1.5 py-0.5 rounded border shrink-0",
                                visual.activePillClass,
                              )}
                            >
                              {node.role}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                            {deps.length > 0 ? (
                              <span className="inline-flex items-center gap-1">
                                <ArrowRight className="h-2.5 w-2.5" />
                                After {deps.join(", ")}
                              </span>
                            ) : (
                              <span>Entry step</span>
                            )}
                            {node.useWorktree && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-muted text-foreground/80">
                                <GitBranch className="h-2.5 w-2.5" />
                                Worktree
                              </span>
                            )}
                            {node.reworkTargetNodeKey && (
                              <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400">
                                <RotateCcw className="h-2.5 w-2.5" />
                                Rework → {node.reworkTargetNodeKey}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Role Agent & Worker Node Remapping */}
              <div className="rounded-lg border border-border bg-card/40 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                    <Users className="h-3.5 w-3.5 text-primary" />
                    Role Agent & Node Mapping
                  </h3>
                  <span className="text-[11px] text-muted-foreground">
                    Auto-matched to your local agents
                  </span>
                </div>
                <div className="space-y-2">
                  {resolved.roleMatches.map((match, idx) => {
                    const visual = getRoleVisualMeta(match.role);
                    const Icon = visual.Icon;
                    const currentAgentId =
                      roleAgentOverrides[idx] !== undefined
                        ? roleAgentOverrides[idx]
                        : match.matchedAgentId ?? "";
                    const currentNodeId =
                      roleNodeOverrides[idx] !== undefined
                        ? roleNodeOverrides[idx]
                        : match.matchedNodeId ?? "";
                    const agentBadge = getMatchBadge(
                      match.agentMatchKind,
                      roleAgentOverrides[idx] !== undefined,
                    );

                    return (
                      <div
                        key={`${match.role}-${idx}`}
                        className="rounded-md border border-border/70 bg-background/70 p-2.5 space-y-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={cn(
                                "h-6 w-6 rounded-md border flex items-center justify-center shrink-0",
                                visual.iconBgClass,
                              )}
                            >
                              <Icon className="h-3.5 w-3.5" />
                            </span>
                            <div className="min-w-0">
                              <div className="text-xs font-medium text-foreground truncate">
                                {match.label}
                              </div>
                              <div className="text-[10px] text-muted-foreground truncate">
                                {match.agentNameHint
                                  ? `Exported hint: ${match.agentNameHint}${match.agentTypeHint ? ` (${match.agentTypeHint})` : ""}`
                                  : "Uses Project / Session Default"}
                              </div>
                            </div>
                          </div>
                          <span
                            className={cn(
                              "text-[10px] font-medium px-2 py-0.5 rounded-full border",
                              agentBadge.className,
                            )}
                          >
                            {agentBadge.label}
                          </span>
                        </div>

                        <div
                          className={cn(
                            "grid gap-2",
                            showWorkerNodeSelectors
                              ? "grid-cols-1 sm:grid-cols-2"
                              : "grid-cols-1",
                          )}
                        >
                          <div className="space-y-1">
                            <span className="text-[10px] text-muted-foreground">
                              Local Agent
                            </span>
                            <SearchableConfigSelect
                              ariaLabel={`Agent for ${match.label}`}
                              optionName={`Agent for ${match.label}`}
                              choices={agentChoices}
                              value={currentAgentId}
                              onChange={(val) =>
                                setRoleAgentOverrides((prev) => ({
                                  ...prev,
                                  [idx]: val,
                                }))
                              }
                              emptyOptionLabel="Project / Session Default"
                              variant="compact"
                            />
                          </div>

                          {showWorkerNodeSelectors && (
                            <div className="space-y-1">
                              <span className="text-[10px] text-muted-foreground flex items-center gap-1">
                                <Server className="h-2.5 w-2.5" />
                                Worker Node
                                {match.targetNodeNameHint
                                  ? ` (hint: ${match.targetNodeNameHint})`
                                  : ""}
                              </span>
                              <SearchableConfigSelect
                                ariaLabel={`Worker node for ${match.label}`}
                                optionName={`Worker node for ${match.label}`}
                                choices={workerNodeChoices}
                                value={currentNodeId}
                                onChange={(val) =>
                                  setRoleNodeOverrides((prev) => ({
                                    ...prev,
                                    [idx]: val,
                                  }))
                                }
                                emptyOptionLabel="Local (This Machine)"
                                variant="compact"
                              />
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Step-level Override Remapping (only if exported steps had hints) */}
              {stepMatchesWithHints.length > 0 && (
                <div className="rounded-lg border border-border bg-card/40 p-3.5 space-y-2.5">
                  <h3 className="text-xs font-semibold text-foreground">
                    Workflow Step Overrides ({stepMatchesWithHints.length})
                  </h3>
                  <div className="space-y-2">
                    {stepMatchesWithHints.map((step) => {
                      const currentAgentId =
                        stepAgentOverrides[step.nodeKey] !== undefined
                          ? stepAgentOverrides[step.nodeKey]
                          : step.matchedAgentId ?? "";
                      const currentNodeId =
                        stepNodeOverrides[step.nodeKey] !== undefined
                          ? stepNodeOverrides[step.nodeKey]
                          : step.matchedNodeId ?? "";
                      return (
                        <div
                          key={step.nodeKey}
                          className="rounded-md border border-border/70 bg-background/70 p-2.5 space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <div className="font-medium text-foreground">
                              <span className="font-mono text-primary mr-1.5">
                                {step.nodeKey}
                              </span>
                              {step.title}
                            </div>
                            <span className="text-[10px] text-muted-foreground">
                              {step.agentNameHint || step.targetNodeNameHint}
                            </span>
                          </div>
                          <div
                            className={cn(
                              "grid gap-2",
                              showWorkerNodeSelectors
                                ? "grid-cols-1 sm:grid-cols-2"
                                : "grid-cols-1",
                            )}
                          >
                            <SearchableConfigSelect
                              ariaLabel={`Agent override for step ${step.nodeKey}`}
                              optionName={`Agent for ${step.nodeKey}`}
                              choices={agentChoices}
                              value={currentAgentId}
                              onChange={(val) =>
                                setStepAgentOverrides((prev) => ({
                                  ...prev,
                                  [step.nodeKey]: val,
                                }))
                              }
                              emptyOptionLabel="Inherit from Role"
                              variant="compact"
                            />
                            {showWorkerNodeSelectors && (
                              <SearchableConfigSelect
                                ariaLabel={`Worker node override for step ${step.nodeKey}`}
                                optionName={`Worker node for ${step.nodeKey}`}
                                choices={workerNodeChoices}
                                value={currentNodeId}
                                onChange={(val) =>
                                  setStepNodeOverrides((prev) => ({
                                    ...prev,
                                    [step.nodeKey]: val,
                                  }))
                                }
                                emptyOptionLabel="Inherit from Role"
                                variant="compact"
                              />
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-border bg-card/60">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="h-8 px-3 text-xs"
          >
            Cancel
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!resolved || savingPreset}
              onClick={handleLoadIntoDraft}
              className="h-8 px-3 text-xs"
            >
              Load into Draft
            </Button>
            {onSaveAsPreset && (
              <Button
                type="button"
                size="sm"
                disabled={!resolved || savingPreset}
                onClick={handleSaveAsPreset}
                className="h-8 px-3 text-xs gap-1.5"
              >
                {savingPreset ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                Save as Preset
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
}
