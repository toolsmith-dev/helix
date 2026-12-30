import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  SessionConfigOption,
  WorkerAgentConnection,
  WorkerNode,
} from "../../types";
import {
  listWorkerAgentConnections,
  probeAgentConfigOptions,
  probeWorkerAgentConfigOptions,
} from "../../api";
import { isUuidShaped } from "./workflowAgentBinding";

export interface CatalogProbeRequest {
  targetNodeId?: string | null;
  targetNodeName?: string | null;
  /**
   * Local connection pin/name for local targets. For remote targets this is an
   * optional worker-side pin/name, never a coordinator-local connection id.
   */
  agentConnectionId?: string | null;
  agentKind?: string | null;
  agentName?: string | null;
}

export interface CatalogProbeView {
  key: string;
  status: "loading" | "ready" | "error" | "unavailable";
  options: SessionConfigOption[];
  error: string | null;
  reason?: "node" | "agent";
}

export interface WorkerAgentListView {
  status: "loading" | "ready" | "error" | "unavailable";
  nodeId: string | null;
  nodeName: string | null;
  agents: WorkerAgentConnection[];
  /** Worker/node default agent id used for disambiguation and fallback probing. */
  defaultAgentId: string | null;
  error: string | null;
  reason?: "node";
}

interface ResolvedProbeTarget {
  key: string;
  kind: "local" | "remote" | "unavailable" | "loading" | "error";
  nodeId: string | null;
  agentId: string | null;
  reason?: "node" | "agent";
  error?: string | null;
}

interface CatalogProbeEntry {
  status: "loading" | "ready" | "error";
  options: SessionConfigOption[];
  error: string | null;
  attempt: number;
}

interface WorkerAgentsEntry {
  status: "loading" | "ready" | "error";
  agents: WorkerAgentConnection[];
  error: string | null;
  attempt: number;
}

export interface ResolvedRemoteNode {
  nodeId: string;
  nodeName: string | null;
  node: WorkerNode | null;
}

export interface WorkflowAgentCatalogs {
  getProbe: (request?: CatalogProbeRequest | null) => CatalogProbeView;
  retry: (request?: CatalogProbeRequest | null) => void;
  getWorkerAgents: (
    targetNodeId?: string | null,
    targetNodeName?: string | null,
  ) => WorkerAgentListView;
  retryWorkerAgents: (
    targetNodeId?: string | null,
    targetNodeName?: string | null,
  ) => void;
}

function trimmedOrNull(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeRef(raw: string | null | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

export function isRemoteProbeRequest(
  request: CatalogProbeRequest | null | undefined,
): boolean {
  if (!request) return false;
  const ref =
    trimmedOrNull(request.targetNodeId) ?? trimmedOrNull(request.targetNodeName);
  return Boolean(ref && ref !== "local");
}

/**
 * Resolves a remote target node ref (id or case-insensitive unique name).
 * Returns null when only a name was provided and no worker node matches it.
 */
export function resolveRemoteNodeRef(
  targetNodeId: string | null | undefined,
  targetNodeName: string | null | undefined,
  workerNodes: WorkerNode[] | undefined,
): ResolvedRemoteNode | null {
  const idRef = trimmedOrNull(targetNodeId);
  const nameRef = trimmedOrNull(targetNodeName);
  if (!idRef && !nameRef) return null;
  if ((idRef === "local" || !idRef) && nameRef === "local") return null;
  const list = workerNodes ?? [];
  let node: WorkerNode | null = null;
  if (idRef) {
    node = list.find((candidate) => candidate.id === idRef) ?? null;
  }
  if (!node) {
    const lookupRef = nameRef ?? idRef;
    if (lookupRef) {
      const normalized = normalizeRef(lookupRef);
      const matches = list.filter(
        (candidate) => normalizeRef(candidate.name) === normalized,
      );
      node = matches.length === 1 ? matches[0] : null;
      if (!node) {
        const byId = list.find((candidate) => candidate.id === lookupRef) ?? null;
        node = byId;
      }
    }
  }
  if (node) {
    return { nodeId: node.id, nodeName: node.name, node };
  }
  // A direct id ref can still be attempted against the peer RPC even if the
  // local worker snapshot is stale. Name-only refs need a matching node.
  if (idRef) {
    return { nodeId: idRef, nodeName: nameRef, node: null };
  }
  return null;
}

export function resolveWorkerDefaultAgent(
  agents: WorkerAgentConnection[],
  node: WorkerNode | null | undefined,
): WorkerAgentConnection | null {
  const nodeDefault = trimmedOrNull(node?.defaultAgentConnectionId);
  if (nodeDefault) {
    const fromNode = agents.find((agent) => agent.id === nodeDefault);
    if (fromNode) return fromNode;
  }
  const defaults = agents.filter((agent) => agent.isDefault);
  if (defaults.length === 1) return defaults[0];
  if (defaults.length > 1) return null;
  return agents.length === 1 ? agents[0] : null;
}

/**
 * Resolves a remote probe target from the worker's own agent list and logical
 * refs (worker pin id -> non-UUID name -> agentKind(+agentName) -> agentName ->
 * worker/node default). Never returns a coordinator-local agent id.
 */
export function resolveRemoteProbeAgent(
  agents: WorkerAgentConnection[],
  request: Pick<
    CatalogProbeRequest,
    "agentConnectionId" | "agentKind" | "agentName"
  >,
  node: WorkerNode | null | undefined,
): WorkerAgentConnection | null {
  const rawId = trimmedOrNull(request.agentConnectionId);
  if (rawId) {
    const byId = agents.find((agent) => agent.id === rawId);
    if (byId) return byId;
    if (!isUuidShaped(rawId)) {
      const normalized = normalizeRef(rawId);
      const matches = agents.filter(
        (agent) => normalizeRef(agent.name) === normalized,
      );
      if (matches.length === 1) return matches[0];
    }
    return null;
  }

  const rawKind = normalizeRef(request.agentKind);
  const rawName = normalizeRef(request.agentName);
  if (rawKind) {
    const candidates = agents.filter(
      (agent) => normalizeRef(agent.kind) === rawKind,
    );
    if (candidates.length === 0) return null;
    if (rawName) {
      const named = candidates.filter(
        (agent) => normalizeRef(agent.name) === rawName,
      );
      return named.length === 1 ? named[0] : null;
    }
    if (candidates.length === 1) return candidates[0];
    const nodeDefault = trimmedOrNull(node?.defaultAgentConnectionId);
    if (nodeDefault) {
      const fromNode = candidates.find((agent) => agent.id === nodeDefault);
      if (fromNode) return fromNode;
    }
    const defaults = candidates.filter((agent) => agent.isDefault);
    if (defaults.length === 1) return defaults[0];
    return null;
  }

  if (rawName) {
    const matches = agents.filter(
      (agent) => normalizeRef(agent.name) === rawName,
    );
    return matches.length === 1 ? matches[0] : null;
  }

  return resolveWorkerDefaultAgent(agents, node);
}

function resolveProbeTarget(
  request: CatalogProbeRequest,
  workerAgents: Record<string, WorkerAgentsEntry>,
  workerNodes: WorkerNode[] | undefined,
  defaultAgentConnectionId: string | null | undefined,
): ResolvedProbeTarget {
  if (isRemoteProbeRequest(request)) {
    const resolvedNode = resolveRemoteNodeRef(
      request.targetNodeId,
      request.targetNodeName,
      workerNodes,
    );
    if (!resolvedNode) {
      return {
        key: `remote-node-missing::${normalizeRef(request.targetNodeName) || normalizeRef(request.targetNodeId)}`,
        kind: "unavailable",
        nodeId: null,
        agentId: null,
        reason: "node",
      };
    }
    const state = workerAgents[resolvedNode.nodeId];
    if (!state || state.status === "loading") {
      return {
        key: `remote-agents::${resolvedNode.nodeId}`,
        kind: "loading",
        nodeId: resolvedNode.nodeId,
        agentId: null,
        reason: "agent",
      };
    }
    if (state.status === "error") {
      return {
        key: `remote-agents::${resolvedNode.nodeId}`,
        kind: "error",
        nodeId: resolvedNode.nodeId,
        agentId: null,
        reason: "agent",
        error: state.error,
      };
    }
    const agent = resolveRemoteProbeAgent(
      state.agents,
      request,
      resolvedNode.node,
    );
    if (!agent) {
      return {
        key: `remote-unavailable::${resolvedNode.nodeId}`,
        kind: "unavailable",
        nodeId: resolvedNode.nodeId,
        agentId: null,
        reason: "agent",
      };
    }
    return {
      key: `remote::${resolvedNode.nodeId}::${agent.id}`,
      kind: "remote",
      nodeId: resolvedNode.nodeId,
      agentId: agent.id,
    };
  }

  const explicitAgent = trimmedOrNull(request.agentConnectionId);
  const defaultAgent = trimmedOrNull(defaultAgentConnectionId);
  const agentId = explicitAgent || defaultAgent;
  if (!agentId) {
    return {
      key: "local-missing-agent",
      kind: "unavailable",
      nodeId: null,
      agentId: null,
      reason: "agent",
    };
  }
  return {
    key: `local::${agentId}`,
    kind: "local",
    nodeId: null,
    agentId,
  };
}

export function useWorkflowAgentCatalogs(options: {
  enabled: boolean;
  requests: CatalogProbeRequest[];
  workerNodes?: WorkerNode[];
  defaultAgentConnectionId?: string | null;
}): WorkflowAgentCatalogs {
  const { enabled, requests, workerNodes, defaultAgentConnectionId } =
    options;
  const [entries, setEntries] = useState<Record<string, CatalogProbeEntry>>({});
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const [retryTick, setRetryTick] = useState(0);
  const retryAttemptRef = useRef<Record<string, number>>({});
  const seqRef = useRef<Record<string, number>>({});

  const [workerAgentsState, setWorkerAgentsState] = useState<
    Record<string, WorkerAgentsEntry>
  >({});
  const workerAgentsStateRef = useRef(workerAgentsState);
  workerAgentsStateRef.current = workerAgentsState;
  const [workerRetryTick, setWorkerRetryTick] = useState(0);
  const workerRetryAttemptRef = useRef<Record<string, number>>({});
  const workerSeqRef = useRef<Record<string, number>>({});

  const mountedRef = useRef(true);
  const workerNodesRef = useRef(workerNodes);
  workerNodesRef.current = workerNodes;

  const workerNodesSignature = (workerNodes ?? [])
    .map(
      (node) =>
        `${node.id}::${node.name}::${node.defaultAgentConnectionId ?? ""}`,
    )
    .join("|");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const key of Object.keys(seqRef.current)) {
        seqRef.current[key] = (seqRef.current[key] ?? 0) + 1;
      }
      for (const key of Object.keys(workerSeqRef.current)) {
        workerSeqRef.current[key] = (workerSeqRef.current[key] ?? 0) + 1;
      }
    };
  }, []);

  const requestSignature = requests
    .map(
      (request) =>
        `${request.targetNodeId?.trim() ?? ""}::${request.targetNodeName?.trim() ?? ""}::${request.agentConnectionId?.trim() ?? ""}::${request.agentKind?.trim() ?? ""}::${request.agentName?.trim() ?? ""}`,
    )
    .join("|");

  const neededNodeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const request of requests) {
      if (!isRemoteProbeRequest(request)) continue;
      const resolved = resolveRemoteNodeRef(
        request.targetNodeId,
        request.targetNodeName,
        workerNodes,
      );
      if (resolved?.nodeId) ids.add(resolved.nodeId);
    }
    return Array.from(ids).sort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestSignature, workerNodesSignature]);

  const neededNodeSignature = neededNodeIds.join("|");

  // Fetch worker-host agent lists for remote-target actors.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    for (const nodeId of neededNodeIds) {
      const existing = workerAgentsStateRef.current[nodeId];
      const attempt = workerRetryAttemptRef.current[nodeId] ?? 0;
      if (existing?.status === "ready") continue;
      if (existing?.status === "error" && existing.attempt === attempt) {
        continue;
      }
      const seq = (workerSeqRef.current[nodeId] ?? 0) + 1;
      workerSeqRef.current[nodeId] = seq;
      setWorkerAgentsState((prev) => ({
        ...prev,
        [nodeId]: { status: "loading", agents: [], error: null, attempt },
      }));

      const listPromise =
        typeof listWorkerAgentConnections === "function"
          ? listWorkerAgentConnections(nodeId)
          : Promise.reject(new Error("Worker agent listing is unavailable."));

      Promise.resolve(listPromise)
        .then((agents) => {
          if (
            cancelled ||
            !mountedRef.current ||
            workerSeqRef.current[nodeId] !== seq
          ) {
            return;
          }
          setWorkerAgentsState((prev) => ({
            ...prev,
            [nodeId]: {
              status: "ready",
              agents: Array.isArray(agents) ? agents : [],
              error: null,
              attempt,
            },
          }));
        })
        .catch((err: unknown) => {
          if (
            cancelled ||
            !mountedRef.current ||
            workerSeqRef.current[nodeId] !== seq
          ) {
            return;
          }
          const message =
            err instanceof Error && err.message.trim()
              ? err.message.trim()
              : String(err ?? "Failed to load worker agents");
          setWorkerAgentsState((prev) => ({
            ...prev,
            [nodeId]: {
              status: "error",
              agents: [],
              error: message,
              attempt,
            },
          }));
        });
    }
    return () => {
      cancelled = true;
      for (const nodeId of neededNodeIds) {
        const entry = workerAgentsStateRef.current[nodeId];
        if (entry?.status === "loading") {
          workerSeqRef.current[nodeId] =
            (workerSeqRef.current[nodeId] ?? 0) + 1;
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, neededNodeSignature, workerNodesSignature, workerRetryTick]);

  const workerAgentsSignature = Object.keys(workerAgentsState)
    .sort()
    .map((nodeId) => {
      const entry = workerAgentsState[nodeId];
      return `${nodeId}:${entry.status}:${entry.agents
        .map(
          (agent) =>
            `${agent.id}/${agent.name}/${agent.kind ?? ""}/${agent.isDefault ? 1 : 0}`,
        )
        .join(",")}`;
    })
    .join("|");

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const targets = new Map<string, ResolvedProbeTarget>();
    for (const request of requests) {
      const target = resolveProbeTarget(
        request,
        workerAgentsStateRef.current,
        workerNodesRef.current,
        defaultAgentConnectionId,
      );
      if (target.kind === "local" || target.kind === "remote") {
        targets.set(target.key, target);
      }
    }

    const started: Array<{ key: string; seq: number }> = [];
    for (const target of targets.values()) {
      const key = target.key;
      const existing = entriesRef.current[key];
      const attempt = retryAttemptRef.current[key] ?? 0;
      if (existing?.status === "ready") continue;
      if (existing?.status === "error" && existing.attempt === attempt) {
        continue;
      }
      const seq = (seqRef.current[key] ?? 0) + 1;
      seqRef.current[key] = seq;
      started.push({ key, seq });
      setEntries((prev) => ({
        ...prev,
        [key]: { status: "loading", options: [], error: null, attempt },
      }));

      const probePromise =
        target.kind === "remote"
          ? typeof probeWorkerAgentConfigOptions === "function" &&
            target.nodeId &&
            target.agentId
            ? probeWorkerAgentConfigOptions(target.nodeId, target.agentId)
            : Promise.reject(
                new Error("Remote model probing is unavailable."),
              )
          : typeof probeAgentConfigOptions === "function" && target.agentId
            ? probeAgentConfigOptions(target.agentId)
            : Promise.reject(new Error("Model probing is unavailable."));

      Promise.resolve(probePromise)
        .then((opts) => {
          if (
            cancelled ||
            !mountedRef.current ||
            seqRef.current[key] !== seq
          ) {
            return;
          }
          setEntries((prev) => ({
            ...prev,
            [key]: {
              status: "ready",
              options: Array.isArray(opts) ? opts : [],
              error: null,
              attempt,
            },
          }));
        })
        .catch((err: unknown) => {
          if (
            cancelled ||
            !mountedRef.current ||
            seqRef.current[key] !== seq
          ) {
            return;
          }
          const message =
            err instanceof Error && err.message.trim()
              ? err.message.trim()
              : String(err ?? "Failed to load models");
          setEntries((prev) => ({
            ...prev,
            [key]: {
              status: "error",
              options: [],
              error: message,
              attempt,
            },
          }));
        });
    }

    return () => {
      cancelled = true;
      for (const { key, seq } of started) {
        if (seqRef.current[key] === seq) {
          seqRef.current[key] = seq + 1;
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    enabled,
    requestSignature,
    workerNodesSignature,
    workerAgentsSignature,
    defaultAgentConnectionId,
    retryTick,
  ]);

  const getWorkerAgents = useCallback(
    (
      targetNodeId?: string | null,
      targetNodeName?: string | null,
    ): WorkerAgentListView => {
      if (!isRemoteProbeRequest({ targetNodeId, targetNodeName })) {
        return {
          status: "unavailable",
          nodeId: null,
          nodeName: null,
          agents: [],
          defaultAgentId: null,
          error: null,
          reason: "node",
        };
      }
      const resolved = resolveRemoteNodeRef(
        targetNodeId,
        targetNodeName,
        workerNodesRef.current,
      );
      if (!resolved) {
        return {
          status: "unavailable",
          nodeId: null,
          nodeName: trimmedOrNull(targetNodeName) ?? trimmedOrNull(targetNodeId),
          agents: [],
          defaultAgentId: null,
          error: null,
          reason: "node",
        };
      }
      const state = workerAgentsState[resolved.nodeId];
      if (!state) {
        return {
          status: "loading",
          nodeId: resolved.nodeId,
          nodeName: resolved.nodeName,
          agents: [],
          defaultAgentId: null,
          error: null,
        };
      }
      if (state.status === "loading") {
        return {
          status: "loading",
          nodeId: resolved.nodeId,
          nodeName: resolved.nodeName,
          agents: [],
          defaultAgentId: null,
          error: null,
        };
      }
      if (state.status === "error") {
        return {
          status: "error",
          nodeId: resolved.nodeId,
          nodeName: resolved.nodeName,
          agents: [],
          defaultAgentId: null,
          error: state.error,
        };
      }
      return {
        status: "ready",
        nodeId: resolved.nodeId,
        nodeName: resolved.nodeName,
        agents: state.agents,
        defaultAgentId:
          resolveWorkerDefaultAgent(state.agents, resolved.node)?.id ?? null,
        error: null,
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [workerAgentsState, workerNodesSignature],
  );

  const getProbe = useCallback(
    (request?: CatalogProbeRequest | null): CatalogProbeView => {
      const target = resolveProbeTarget(
        request ?? {},
        workerAgentsStateRef.current,
        workerNodesRef.current,
        defaultAgentConnectionId,
      );
      if (target.kind === "loading" || target.kind === "error") {
        return {
          key: target.key,
          status: target.kind,
          options: [],
          error: target.error ?? null,
          reason: target.reason,
        };
      }
      if (target.kind === "unavailable") {
        return {
          key: target.key,
          status: "unavailable",
          options: [],
          error: null,
          reason: target.reason,
        };
      }
      const entry = entries[target.key];
      if (!entry) {
        return {
          key: target.key,
          status: "loading",
          options: [],
          error: null,
        };
      }
      return {
        key: target.key,
        status: entry.status,
        options: entry.options,
        error: entry.error,
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [entries, workerAgentsState, workerNodesSignature, defaultAgentConnectionId],
  );

  const clearEntry = useCallback((key: string) => {
    retryAttemptRef.current[key] = (retryAttemptRef.current[key] ?? 0) + 1;
    setEntries((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const retry = useCallback(
    (request?: CatalogProbeRequest | null) => {
      const req = request ?? {};
      if (isRemoteProbeRequest(req)) {
        const resolved = resolveRemoteNodeRef(
          req.targetNodeId,
          req.targetNodeName,
          workerNodesRef.current,
        );
        if (!resolved) return;
        const state = workerAgentsStateRef.current[resolved.nodeId];
        if (!state || state.status === "error") {
          workerRetryAttemptRef.current[resolved.nodeId] =
            (workerRetryAttemptRef.current[resolved.nodeId] ?? 0) + 1;
          setWorkerAgentsState((prev) => {
            if (!(resolved.nodeId in prev)) return prev;
            const next = { ...prev };
            delete next[resolved.nodeId];
            return next;
          });
          setWorkerRetryTick((tick) => tick + 1);
          return;
        }
        if (state.status !== "ready") return;
        const agent = resolveRemoteProbeAgent(state.agents, req, resolved.node);
        if (!agent) return;
        clearEntry(`remote::${resolved.nodeId}::${agent.id}`);
        setRetryTick((tick) => tick + 1);
        return;
      }
      const explicitAgent = trimmedOrNull(req.agentConnectionId);
      const defaultAgent = trimmedOrNull(defaultAgentConnectionId);
      const agentId = explicitAgent || defaultAgent;
      if (!agentId) return;
      clearEntry(`local::${agentId}`);
      setRetryTick((tick) => tick + 1);
    },
    [workerNodesSignature, defaultAgentConnectionId, clearEntry],
  );

  const retryWorkerAgents = useCallback(
    (targetNodeId?: string | null, targetNodeName?: string | null) => {
      if (!isRemoteProbeRequest({ targetNodeId, targetNodeName })) return;
      const resolved = resolveRemoteNodeRef(
        targetNodeId,
        targetNodeName,
        workerNodesRef.current,
      );
      if (!resolved) return;
      workerRetryAttemptRef.current[resolved.nodeId] =
        (workerRetryAttemptRef.current[resolved.nodeId] ?? 0) + 1;
      setWorkerAgentsState((prev) => {
        if (!(resolved.nodeId in prev)) return prev;
        const next = { ...prev };
        delete next[resolved.nodeId];
        return next;
      });
      setWorkerRetryTick((tick) => tick + 1);
    },
    [workerNodesSignature],
  );

  return { getProbe, retry, getWorkerAgents, retryWorkerAgents };
}
