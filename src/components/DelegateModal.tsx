import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, GitFork, Server, X, XCircle } from "lucide-react";
import { listWorkerNodes } from "../api";
import type {
  AgentConnection,
  DelegateRemoteTaskResult,
  WorkerNode,
} from "../types";
import SearchableConfigSelect from "./SearchableConfigSelect";
import { Button } from "./ui/button";

export interface DelegateTaskOptions {
  agentConnectionId: string;
  prompt: string;
  useWorktree: boolean;
  targetNodeId?: string | null;
  targetNodeIds?: string[];
  keepAlive?: boolean;
}

interface DelegateModalProps {
  agents: AgentConnection[];
  defaultAgentId?: string | null;
  hasProject: boolean;
  workerNodes?: WorkerNode[];
  onDelegate: (
    opts: DelegateTaskOptions,
  ) => Promise<DelegateRemoteTaskResult | void>;
  onClose: () => void;
}

function formatWorkerNodeKind(kind: string): string {
  switch (kind) {
    case "remote_helix":
      return "Remote Helix";
    case "ssh_remote":
      return "SSH Tunnel";
    case "container_profile":
      return "Container";
    default:
      return kind;
  }
}

export default function DelegateModal({
  agents,
  defaultAgentId,
  hasProject,
  workerNodes,
  onDelegate,
  onClose,
}: DelegateModalProps) {
  const { t } = useTranslation("modals");
  const initialAgent =
    defaultAgentId ?? agents.find((a) => a.is_default)?.id ?? agents[0]?.id ?? "";
  const [fetchedNodes, setFetchedNodes] = useState<WorkerNode[]>([]);
  const [targetNodeId, setTargetNodeId] = useState<string>("local");
  const [selectedRemoteNodeIds, setSelectedRemoteNodeIds] = useState<string[]>(
    [],
  );
  const [agentConnectionId, setAgentConnectionId] = useState(initialAgent);
  const [prompt, setPrompt] = useState("");
  const [useWorktree, setUseWorktree] = useState(hasProject);
  const [keepAlive, setKeepAlive] = useState(false);
  const [isLaunching, setIsLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remoteResult, setRemoteResult] =
    useState<DelegateRemoteTaskResult | null>(null);

  useEffect(() => {
    if (workerNodes !== undefined) return;
    let active = true;
    Promise.resolve(listWorkerNodes())
      .then((nodes) => {
        if (active && Array.isArray(nodes)) {
          setFetchedNodes(nodes);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [workerNodes]);

  const enabledWorkerNodes = useMemo(() => {
    const source = workerNodes ?? fetchedNodes;
    return source.filter((n) => n.enabled);
  }, [workerNodes, fetchedNodes]);

  const isRemote = targetNodeId !== "local";
  const selectedNode = useMemo(
    () => enabledWorkerNodes.find((n) => n.id === targetNodeId) ?? null,
    [enabledWorkerNodes, targetNodeId],
  );

  const handleTargetChange = (nextTarget: string) => {
    setTargetNodeId(nextTarget);
    if (nextTarget === "local") {
      setSelectedRemoteNodeIds([]);
      if (!agentConnectionId) {
        setAgentConnectionId(initialAgent);
      }
    } else {
      setSelectedRemoteNodeIds([nextTarget]);
      setAgentConnectionId("");
    }
  };

  const toggleRemoteNode = (nodeId: string) => {
    setSelectedRemoteNodeIds((prev) => {
      const exists = prev.includes(nodeId);
      const next = exists ? prev.filter((id) => id !== nodeId) : [...prev, nodeId];
      if (next.length > 0 && !next.includes(targetNodeId)) {
        setTargetNodeId(next[0]);
      }
      return next;
    });
  };

  const effectiveRemoteNodeIds = isRemote
    ? selectedRemoteNodeIds.length > 0
      ? selectedRemoteNodeIds
      : [targetNodeId]
    : [];

  const canSubmit =
    !isLaunching &&
    Boolean(prompt.trim()) &&
    (isRemote ? effectiveRemoteNodeIds.length > 0 : Boolean(agentConnectionId));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setIsLaunching(true);
    setError(null);
    try {
      const payload: DelegateTaskOptions = isRemote
        ? {
            agentConnectionId: agentConnectionId || "",
            prompt: prompt.trim(),
            useWorktree,
            targetNodeId: effectiveRemoteNodeIds[0],
            ...(effectiveRemoteNodeIds.length > 1
              ? { targetNodeIds: effectiveRemoteNodeIds }
              : {}),
            keepAlive,
          }
        : {
            agentConnectionId,
            prompt: prompt.trim(),
            useWorktree: hasProject && useWorktree,
          };
      const result = await onDelegate(payload);
      if (
        result &&
        typeof result === "object" &&
        "remoteTaskId" in result &&
        result.status !== "running"
      ) {
        setRemoteResult(result);
        setIsLaunching(false);
      } else {
        onClose();
      }
    } catch (err) {
      setError(String(err));
      setIsLaunching(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("delegate.dialogAria")}
    >
      <div className="w-full max-w-lg max-h-[92dvh] rounded-xl border border-border bg-background shadow-2xl overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-border bg-card/60 shrink-0">
          <div className="flex items-center gap-2">
            {isRemote ? (
              <Server className="h-4 w-4 text-primary" />
            ) : (
              <GitFork className="h-4 w-4 text-primary" />
            )}
            <h2 className="text-sm font-semibold">{t("delegate.title")}</h2>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("delegate.closeAria")}
            onClick={onClose}
            className="h-9 w-9 sm:h-7 sm:w-7"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        {remoteResult ? (
          <div
            className="flex-1 overflow-y-auto p-4 space-y-3 text-xs"
            data-testid="remote-delegate-result"
          >
            <div className="flex items-center gap-2">
              {remoteResult.status === "completed" ? (
                <CheckCircle2 className="h-4 w-4 text-emerald-500 shrink-0" />
              ) : (
                <XCircle className="h-4 w-4 text-destructive shrink-0" />
              )}
              <div className="font-medium text-foreground">
                {t("delegate.remoteTaskStatus", { status: remoteResult.status })}{" "}
                <span className="font-semibold">{remoteResult.nodeName}</span>{" "}
                <span className="text-muted-foreground">
                  ({formatWorkerNodeKind(remoteResult.nodeKind)})
                </span>
              </div>
            </div>

            {remoteResult.error && (
              <div className="p-2.5 rounded-md border border-destructive/40 bg-destructive/15 text-destructive">
                {remoteResult.error}
              </div>
            )}

            <div className="rounded-md border border-border bg-card/50 p-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  {t("delegate.remoteTaskId")}
                </span>
                <code className="font-mono text-[11px] text-foreground break-all">
                  {remoteResult.remoteTaskId}
                </code>
              </div>

              {remoteResult.remoteSessionId && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {t("delegate.remoteSessionId")}
                  </span>
                  <code
                    data-testid="remote-session-id"
                    className="font-mono text-[11px] text-emerald-500 break-all"
                  >
                    {remoteResult.remoteSessionId}
                  </code>
                </div>
              )}

              {remoteResult.remoteWorkingDir && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">
                    {t("delegate.remoteWorkingDir")}
                  </span>
                  <code
                    data-testid="remote-working-dir"
                    className="font-mono text-[11px] text-foreground break-all"
                  >
                    {remoteResult.remoteWorkingDir}
                  </code>
                </div>
              )}
            </div>

            {remoteResult.keepAlive && remoteResult.remoteSessionId && (
              <p className="text-[11px] text-muted-foreground">
                {t("delegate.keptAliveNotice", {
                  nodeName: remoteResult.nodeName,
                })}
              </p>
            )}

            {remoteResult.output.trim() && (
              <div className="space-y-1">
                <div className="font-medium text-foreground">
                  {t("delegate.output")}
                </div>
                <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] text-foreground">
                  {remoteResult.output}
                </pre>
              </div>
            )}

            <div className="flex justify-end pt-2">
              <Button type="button" size="sm" onClick={onClose}>
                {t("delegate.done")}
              </Button>
            </div>
          </div>
        ) : (
          <form
            onSubmit={handleSubmit}
            className="flex-1 overflow-y-auto p-4 space-y-3 text-xs"
          >
            {error && (
              <div className="p-2.5 rounded-md border border-destructive/40 bg-destructive/15 text-destructive">
                {error}
              </div>
            )}

            <div className="space-y-1">
              <label
                htmlFor="delegate-target-select"
                className="block font-medium text-foreground"
              >
                {t("delegate.executionTarget")}
              </label>
              <SearchableConfigSelect
                id="delegate-target-select"
                ariaLabel={t("delegate.executionTarget")}
                optionName={t("delegate.executionTarget")}
                choices={[
                  { value: "local", name: t("delegate.localMachine") },
                  ...enabledWorkerNodes.map((n) => ({
                    value: n.id,
                    name: `${n.name} (${formatWorkerNodeKind(n.kind)})`,
                  })),
                ]}
                value={targetNodeId}
                variant="compact"
                triggerClassName="h-8 px-2.5 rounded-md text-xs"
                onChange={handleTargetChange}
              />
            </div>

            {isRemote && enabledWorkerNodes.length > 1 && (
              <div
                className="rounded-md border border-border/80 bg-card/40 p-2.5 space-y-1.5"
                data-testid="remote-multi-target-list"
              >
                <div className="text-[11px] font-medium text-foreground">
                  {t("delegate.remoteWorkersHeader", {
                    count: selectedRemoteNodeIds.length,
                  })}
                </div>
                <div className="space-y-1">
                  {enabledWorkerNodes.map((n) => {
                    const checked = selectedRemoteNodeIds.includes(n.id);
                    const meta = [
                      formatWorkerNodeKind(n.kind),
                      n.os,
                      ...(n.labels ?? []),
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <label
                        key={n.id}
                        className="flex items-center justify-between gap-2 text-xs text-foreground cursor-pointer select-none"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleRemoteNode(n.id)}
                            aria-label={t("delegate.selectRemoteWorkerAria", {
                              name: n.name,
                            })}
                            className="rounded border-border"
                          />
                          <span className="truncate font-medium">{n.name}</span>
                        </span>
                        <span className="text-[10px] text-muted-foreground shrink-0">
                          {meta}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="space-y-1">
              <label
                htmlFor="delegate-agent-select"
                className="block font-medium text-foreground"
              >
                {t("delegate.targetAcpAgent")}
              </label>
              <SearchableConfigSelect
                id="delegate-agent-select"
                ariaLabel={t("delegate.targetAcpAgent")}
                optionName={t("delegate.targetAcpAgent")}
                choices={
                  isRemote
                    ? [
                        {
                          value: "",
                          name: selectedNode
                            ? t("delegate.nodeDefaultAgent", {
                                name: selectedNode.name,
                              })
                            : t("delegate.workerDefaultAgent"),
                        },
                        ...agents.map((a) => ({
                          value: a.id,
                          name: `${a.name} (${a.transport})`,
                        })),
                      ]
                    : agents.map((a) => ({
                        value: a.id,
                        name: `${a.name} (${a.transport})`,
                      }))
                }
                value={agentConnectionId}
                variant="compact"
                triggerClassName="h-8 px-2.5 rounded-md text-xs"
                onChange={setAgentConnectionId}
              />
            </div>

            <div className="space-y-1">
              <label
                htmlFor="delegate-prompt"
                className="block font-medium text-foreground"
              >
                {t("delegate.taskPrompt")}
              </label>
              <textarea
                id="delegate-prompt"
                aria-label={t("delegate.taskPrompt")}
                rows={4}
                placeholder={t("delegate.taskPromptPlaceholder")}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                className="w-full p-2.5 rounded-md border border-input bg-background text-xs resize-none focus:outline-none focus:ring-1 focus:ring-ring"
              />
            </div>

            {(hasProject || isRemote) && (
              <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={useWorktree}
                  onChange={(e) => setUseWorktree(e.target.checked)}
                  className="rounded border-border"
                />
                <span>{t("delegate.isolateWorktree")}</span>
              </label>
            )}

            {isRemote && (
              <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={keepAlive}
                  onChange={(e) => setKeepAlive(e.target.checked)}
                  className="rounded border-border"
                />
                <span>{t("delegate.keepRemoteSessionAlive")}</span>
              </label>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onClose}
                disabled={isLaunching}
              >
                {t("delegate.cancel")}
              </Button>
              <Button type="submit" size="sm" disabled={!canSubmit}>
                {isLaunching
                  ? isRemote
                    ? t("delegate.dispatching")
                    : t("delegate.launching")
                  : isRemote
                    ? effectiveRemoteNodeIds.length > 1
                      ? t("delegate.dispatchToMultiple", {
                          count: effectiveRemoteNodeIds.length,
                        })
                      : t("delegate.dispatchToRemote")
                    : t("delegate.launchDelegatedSession")}
              </Button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
