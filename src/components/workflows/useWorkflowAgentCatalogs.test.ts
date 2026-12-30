import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import type {
  SessionConfigOption,
  WorkerAgentConnection,
  WorkerNode,
} from "../../types";
import {
  resolveRemoteProbeAgent,
  useWorkflowAgentCatalogs,
  type CatalogProbeRequest,
} from "./useWorkflowAgentCatalogs";

const probeAgentConfigOptionsMock = vi.fn();
const probeWorkerAgentConfigOptionsMock = vi.fn();
const listWorkerAgentConnectionsMock = vi.fn();

vi.mock("../../api", () => ({
  probeAgentConfigOptions: (...args: unknown[]) =>
    probeAgentConfigOptionsMock(...args),
  probeWorkerAgentConfigOptions: (...args: unknown[]) =>
    probeWorkerAgentConfigOptionsMock(...args),
  listWorkerAgentConnections: (...args: unknown[]) =>
    listWorkerAgentConnectionsMock(...args),
}));

function modelCatalog(value: string, label: string): SessionConfigOption[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: value,
      options: [{ value, name: label }],
    },
  ];
}

const linuxNode: WorkerNode = {
  id: "node-linux-1",
  name: "Linux Build Box",
  kind: "remote",
  url: "https://linux.local:7700",
  hasToken: true,
  os: "linux",
  arch: "x86_64",
  labels: ["linux"],
  defaultAgentConnectionId: null,
  configJson: "{}",
  enabled: true,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
};

const workerNodes: WorkerNode[] = [linuxNode];

const workerAgents: WorkerAgentConnection[] = [
  {
    id: "worker-omp",
    name: "OMP (Worker)",
    kind: "omp",
    isDefault: true,
  },
  {
    id: "worker-claude",
    name: "Claude Code (Worker)",
    kind: "claude-code",
    isDefault: false,
  },
];

describe("useWorkflowAgentCatalogs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    probeAgentConfigOptionsMock.mockResolvedValue(
      modelCatalog("local-model", "Local Model"),
    );
    probeWorkerAgentConfigOptionsMock.mockResolvedValue(
      modelCatalog("remote-model", "Remote Model"),
    );
    listWorkerAgentConnectionsMock.mockResolvedValue(workerAgents);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("probes coordinator-local agents with probeAgentConfigOptions", async () => {
    const requests: CatalogProbeRequest[] = [
      { agentConnectionId: "agent-local-explicit" },
      { agentConnectionId: "agent-local-default" },
    ];
    const { result } = renderHook(() =>
      useWorkflowAgentCatalogs({
        enabled: true,
        requests,
        workerNodes,
        defaultAgentConnectionId: "agent-local-default",
      }),
    );

    await waitFor(() => {
      expect(
        result.current.getProbe({ agentConnectionId: "agent-local-explicit" })
          .status,
      ).toBe("ready");
    });
    expect(probeAgentConfigOptionsMock).toHaveBeenCalledWith(
      "agent-local-explicit",
    );
    expect(probeWorkerAgentConfigOptionsMock).not.toHaveBeenCalled();
    expect(listWorkerAgentConnectionsMock).not.toHaveBeenCalled();
    expect(
      result.current.getProbe({ agentConnectionId: "agent-local-explicit" }),
    ).toMatchObject({
      status: "ready",
      options: [{ id: "model" }],
    });

    // No explicit ref -> runtime default agent.
    await waitFor(() => {
      expect(result.current.getProbe({}).status).toBe("ready");
    });
    expect(probeAgentConfigOptionsMock).toHaveBeenCalledWith(
      "agent-local-default",
    );
  });

  it("resolves remote logical refs from the worker agent list and probes with the worker's own agent id", async () => {
    const request: CatalogProbeRequest = {
      targetNodeId: "node-linux-1",
      agentKind: "claude-code",
      agentName: "claude code (worker)",
    };
    const { result } = renderHook(() =>
      useWorkflowAgentCatalogs({
        enabled: true,
        requests: [request],
        workerNodes,
        // Coordinator-local default must never be sent to the worker.
        defaultAgentConnectionId: "agent-local-default",
      }),
    );

    await waitFor(() => {
      expect(listWorkerAgentConnectionsMock).toHaveBeenCalledWith(
        "node-linux-1",
      );
    });
    await waitFor(() => {
      expect(probeWorkerAgentConfigOptionsMock).toHaveBeenCalledWith(
        "node-linux-1",
        "worker-claude",
      );
    });
    expect(probeWorkerAgentConfigOptionsMock).not.toHaveBeenCalledWith(
      "node-linux-1",
      "agent-local-default",
    );
    expect(probeAgentConfigOptionsMock).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(result.current.getProbe(request)).toMatchObject({
        key: "remote::node-linux-1::worker-claude",
        status: "ready",
        options: [{ id: "model" }],
      });
    });
    expect(result.current.getWorkerAgents("node-linux-1")).toMatchObject({
      status: "ready",
      nodeId: "node-linux-1",
      nodeName: "Linux Build Box",
      agents: workerAgents,
      defaultAgentId: "worker-omp",
    });
  });

  it("resolves remote targets by node name, worker pin, kind disambiguation, and worker default", async () => {
    const pinRequest: CatalogProbeRequest = {
      targetNodeName: "Linux Build Box",
      agentConnectionId: "worker-claude",
    };
    const kindRequest: CatalogProbeRequest = {
      targetNodeId: "node-linux-1",
      agentKind: "OMP",
    };
    const defaultRequest: CatalogProbeRequest = {
      targetNodeId: "node-linux-1",
    };
    const coordinatorPinRequest: CatalogProbeRequest = {
      targetNodeId: "node-linux-1",
      agentConnectionId: "agent-local-coordinator",
    };
    const { result } = renderHook(() =>
      useWorkflowAgentCatalogs({
        enabled: true,
        requests: [
          pinRequest,
          kindRequest,
          defaultRequest,
          coordinatorPinRequest,
        ],
        workerNodes,
        defaultAgentConnectionId: "agent-local-default",
      }),
    );

    await waitFor(() => {
      expect(result.current.getProbe(pinRequest).status).toBe("ready");
      expect(result.current.getProbe(kindRequest).status).toBe("ready");
      expect(result.current.getProbe(defaultRequest).status).toBe("ready");
    });

    // Node name resolved to the node id; worker pin probed as-is; kind + default
    // both resolve to the default worker agent.
    expect(probeWorkerAgentConfigOptionsMock).toHaveBeenCalledWith(
      "node-linux-1",
      "worker-claude",
    );
    expect(probeWorkerAgentConfigOptionsMock).toHaveBeenCalledWith(
      "node-linux-1",
      "worker-omp",
    );
    // Coordinator-local id is never sent to the worker; it is an unresolved
    // worker pin instead.
    expect(probeWorkerAgentConfigOptionsMock).not.toHaveBeenCalledWith(
      "node-linux-1",
      "agent-local-coordinator",
    );
    expect(
      result.current.getProbe(coordinatorPinRequest),
    ).toMatchObject({ status: "unavailable", reason: "agent" });
  });

  it("returns unavailable when the worker has no matching kind or an unknown node", async () => {
    const unknownKind: CatalogProbeRequest = {
      targetNodeId: "node-linux-1",
      agentKind: "gemini-cli",
    };
    const unknownNode: CatalogProbeRequest = {
      targetNodeName: "Missing Node",
      agentKind: "omp",
    };
    const { result } = renderHook(() =>
      useWorkflowAgentCatalogs({
        enabled: true,
        requests: [unknownKind, unknownNode],
        workerNodes,
        defaultAgentConnectionId: "agent-local-default",
      }),
    );

    await waitFor(() => {
      expect(result.current.getWorkerAgents("node-linux-1").status).toBe(
        "ready",
      );
    });
    expect(result.current.getProbe(unknownKind)).toMatchObject({
      status: "unavailable",
      reason: "agent",
    });
    expect(
      result.current.getWorkerAgents(undefined, "Missing Node"),
    ).toMatchObject({ status: "unavailable", reason: "node" });
    expect(result.current.getProbe(unknownNode)).toMatchObject({
      status: "unavailable",
      reason: "node",
    });
    expect(probeWorkerAgentConfigOptionsMock).not.toHaveBeenCalled();
  });

  it("exposes loading/error states for worker agent listing and retries listing and probes", async () => {
    let rejectList: (err: unknown) => void = () => {};
    listWorkerAgentConnectionsMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectList = reject;
        }),
    );
    const request: CatalogProbeRequest = {
      targetNodeId: "node-linux-1",
      agentKind: "omp",
    };
    const { result } = renderHook(() =>
      useWorkflowAgentCatalogs({
        enabled: true,
        requests: [request],
        workerNodes,
      }),
    );

    expect(result.current.getWorkerAgents("node-linux-1").status).toBe(
      "loading",
    );
    expect(result.current.getProbe(request).status).toBe("loading");
    expect(listWorkerAgentConnectionsMock).toHaveBeenCalledTimes(1);

    rejectList(new Error("worker offline"));
    await waitFor(() => {
      expect(result.current.getWorkerAgents("node-linux-1")).toMatchObject({
        status: "error",
        error: "worker offline",
      });
    });
    expect(result.current.getProbe(request)).toMatchObject({
      status: "error",
      error: "worker offline",
    });
    expect(probeWorkerAgentConfigOptionsMock).not.toHaveBeenCalled();

    result.current.retryWorkerAgents("node-linux-1");
    await waitFor(() => {
      expect(listWorkerAgentConnectionsMock).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(result.current.getProbe(request).status).toBe("ready");
    });
    expect(probeWorkerAgentConfigOptionsMock).toHaveBeenCalledWith(
      "node-linux-1",
      "worker-omp",
    );

    // Probe failure is surfaced and retryable without re-listing worker agents.
    probeWorkerAgentConfigOptionsMock.mockRejectedValueOnce(
      new Error("probe failed"),
    );
    result.current.retry(request);
    await waitFor(() => {
      expect(result.current.getProbe(request)).toMatchObject({
        status: "error",
        error: "probe failed",
      });
    });
    const listCallsBeforeProbeRetry = listWorkerAgentConnectionsMock.mock.calls
      .length;
    result.current.retry(request);
    await waitFor(() => {
      expect(result.current.getProbe(request).status).toBe("ready");
    });
    expect(listWorkerAgentConnectionsMock.mock.calls.length).toBe(
      listCallsBeforeProbeRetry,
    );
  });

  it("resolves remote probe agents deterministically without mutating input", () => {
    const ambiguous = [
      { id: "a1", name: "OMP A", kind: "omp", isDefault: false },
      { id: "a2", name: "OMP B", kind: "omp", isDefault: false },
    ];
    expect(
      resolveRemoteProbeAgent(ambiguous, { agentKind: "omp" }, null),
    ).toBeNull();
    expect(
      resolveRemoteProbeAgent(
        [{ ...ambiguous[0], isDefault: true }, ambiguous[1]],
        { agentKind: "omp" },
        null,
      )?.id,
    ).toBe("a1");
    expect(
      resolveRemoteProbeAgent(
        ambiguous,
        { agentKind: "omp" },
        { ...linuxNode, defaultAgentConnectionId: "a2" },
      )?.id,
    ).toBe("a2");
    expect(
      resolveRemoteProbeAgent(
        workerAgents,
        { agentKind: "claude-code", agentName: "missing name" },
        null,
      ),
    ).toBeNull();
    expect(
      resolveRemoteProbeAgent(workerAgents, {}, linuxNode)?.id,
    ).toBe("worker-omp");
  });
});
