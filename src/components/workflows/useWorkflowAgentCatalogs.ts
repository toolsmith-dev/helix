import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionConfigOption, WorkerNode } from "../../types";
import {
  probeAgentConfigOptions,
  probeWorkerAgentConfigOptions,
} from "../../api";

export interface CatalogProbeRequest {
  targetNodeId?: string | null;
  agentConnectionId?: string | null;
}

export interface CatalogProbeView {
  key: string;
  status: "loading" | "ready" | "error" | "unavailable";
  options: SessionConfigOption[];
  error: string | null;
  reason?: "node" | "agent";
}

interface ResolvedCatalogProbeTarget {
  key: string;
  kind: "local" | "remote" | "unavailable";
  nodeId: string | null;
  agentId: string | null;
  reason?: "node" | "agent";
}

interface CatalogProbeEntry {
  status: "loading" | "ready" | "error";
  options: SessionConfigOption[];
  error: string | null;
  attempt: number;
}

export interface WorkflowAgentCatalogs {
  getProbe: (
    targetNodeId?: string | null,
    agentConnectionId?: string | null,
  ) => CatalogProbeView;
  retry: (
    targetNodeId?: string | null,
    agentConnectionId?: string | null,
  ) => void;
}

export function resolveCatalogProbeTarget(
  targetNodeId: string | null | undefined,
  agentConnectionId: string | null | undefined,
  workerNodes: WorkerNode[] | undefined,
  defaultAgentConnectionId: string | null | undefined,
): ResolvedCatalogProbeTarget {
  const targetRef = targetNodeId?.trim() ?? "";
  const explicitAgent = agentConnectionId?.trim() ?? "";
  const defaultAgent = defaultAgentConnectionId?.trim() ?? "";

  if (targetRef && targetRef !== "local") {
    const node = (workerNodes ?? []).find(
      (candidate) =>
        candidate.id === targetRef || candidate.name === targetRef,
    );
    const nodeId = node?.id ?? targetRef;
    const remoteAgent =
      explicitAgent ||
      (node?.defaultAgentConnectionId ?? "").trim() ||
      defaultAgent;
    if (!remoteAgent) {
      return {
        key: `remote-missing-agent::${nodeId}`,
        kind: "unavailable",
        nodeId,
        agentId: null,
        reason: "agent",
      };
    }
    return {
      key: `remote::${nodeId}::${remoteAgent}`,
      kind: "remote",
      nodeId,
      agentId: remoteAgent,
    };
  }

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
    };
  }, []);

  const requestSignature = requests
    .map(
      (request) =>
        `${request.targetNodeId?.trim() ?? ""}::${request.agentConnectionId?.trim() ?? ""}`,
    )
    .join("|");

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const targets = new Map<string, ResolvedCatalogProbeTarget>();
    for (const request of requests) {
      const target = resolveCatalogProbeTarget(
        request.targetNodeId,
        request.agentConnectionId,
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
    defaultAgentConnectionId,
    retryTick,
  ]);

  const getProbe = useCallback(
    (
      targetNodeId?: string | null,
      agentConnectionId?: string | null,
    ): CatalogProbeView => {
      const target = resolveCatalogProbeTarget(
        targetNodeId,
        agentConnectionId,
        workerNodesRef.current,
        defaultAgentConnectionId,
      );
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
    [entries, workerNodesSignature, defaultAgentConnectionId],
  );

  const retry = useCallback(
    (
      targetNodeId?: string | null,
      agentConnectionId?: string | null,
    ) => {
      const target = resolveCatalogProbeTarget(
        targetNodeId,
        agentConnectionId,
        workerNodesRef.current,
        defaultAgentConnectionId,
      );
      if (target.kind === "unavailable") return;
      const key = target.key;
      retryAttemptRef.current[key] = (retryAttemptRef.current[key] ?? 0) + 1;
      setEntries((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
      setRetryTick((tick) => tick + 1);
    },
    [workerNodesSignature, defaultAgentConnectionId],
  );

  return { getProbe, retry };
}
