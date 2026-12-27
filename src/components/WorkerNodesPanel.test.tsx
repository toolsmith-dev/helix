import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import WorkerNodesPanel from "./WorkerNodesPanel";
import * as api from "../api";
import type {
  FleetNodeUpdateStatus,
  FleetUpdateProgressEvent,
  FleetUpdateRunResult,
  Project,
  WorkerNode,
} from "../types";

const fleetProgressListeners = new Set<
  (event: { payload: FleetUpdateProgressEvent }) => void
>();

vi.mock("../backend", async () => {
  const actual =
    await vi.importActual<typeof import("../backend")>("../backend");
  return {
    ...actual,
    backendListen: vi.fn(
      async (
        event: string,
        handler: (evt: { payload: FleetUpdateProgressEvent }) => void,
      ) => {
        if (event === "fleet:update-progress") {
          fleetProgressListeners.add(handler);
        }
        return () => {
          fleetProgressListeners.delete(handler);
        };
      },
    ),
  };
});

vi.mock("../api", () => ({
  listWorkerNodes: vi.fn(),
  createWorkerNode: vi.fn(),
  updateWorkerNode: vi.fn(),
  deleteWorkerNode: vi.fn(),
  probeWorkerNode: vi.fn(),
  getWorkerNodesTelemetry: vi.fn(),
  checkFleetUpdates: vi.fn(),
  runFleetUpdate: vi.fn(),
  listProjects: vi.fn(),
  listProjectNodeMappings: vi.fn(),
  upsertProjectNodeMapping: vi.fn(),
  deleteProjectNodeMapping: vi.fn(),
  getCoordinatorAdvertiseUrl: vi.fn(),
  setCoordinatorAdvertiseUrl: vi.fn(),
  setWorkerNodePropagateSkills: vi.fn(),
  syncSettingsToWorkerNode: vi.fn(),
}));

const sampleNode: WorkerNode = {
  id: "node-1",
  name: "Mac Mini",
  kind: "remote_helix",
  url: "http://100.64.0.10:7420",
  hasToken: true,
  os: "macos",
  arch: "aarch64",
  version: "0.1.0",
  labels: ["macos", "xcode"],
  defaultAgentConnectionId: null,
  configJson: "{}",
  enabled: true,
  lastSeenAt: "2026-12-18T22:00:00Z",
  createdAt: "2026-12-18T22:00:00Z",
  updatedAt: "2026-12-18T22:00:00Z",
};

const sampleProject: Project = {
  id: "proj-1",
  name: "Helix ACP",
  description: "",
  instructions: "",
  working_dir: "C:\\dev\\helix-acp",
  default_agent_connection_id: null,
  default_config_options: "{}",
  permission_policy: "ask",
  memory_provider: null,
  memory_bank_id: null,
  enabled_mcp_server_ids: "[]",
  created_at: "2026-12-18T22:00:00Z",
  updated_at: "2026-12-18T22:00:00Z",
};

describe("WorkerNodesPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fleetProgressListeners.clear();
    vi.mocked(api.listProjects).mockResolvedValue([sampleProject]);
    vi.mocked(api.listProjectNodeMappings).mockResolvedValue([]);
    vi.mocked(api.checkFleetUpdates).mockReset();
    vi.mocked(api.checkFleetUpdates).mockResolvedValue([]);
    vi.mocked(api.getWorkerNodesTelemetry).mockReset();
    vi.mocked(api.getWorkerNodesTelemetry).mockResolvedValue([]);
    vi.mocked(api.runFleetUpdate).mockReset();
    vi.mocked(api.runFleetUpdate).mockResolvedValue({
      runId: "run-default",
      scope: "all",
      nodes: [],
      totalNodes: 0,
      succeededNodes: 0,
      upToDateNodes: 0,
      skippedNodes: 0,
      failedNodes: 0,
      startedAt: "2026-12-22T20:00:00Z",
      finishedAt: "2026-12-22T20:00:01Z",
    });
    vi.mocked(api.getCoordinatorAdvertiseUrl).mockResolvedValue(null);
    vi.mocked(api.setCoordinatorAdvertiseUrl).mockImplementation(async (u) => u);
    vi.mocked(api.setWorkerNodePropagateSkills).mockImplementation(
      async (id, propagateSkills) => ({
        ...sampleNode,
        id,
        propagateSkills,
      }),
    );
    vi.mocked(api.syncSettingsToWorkerNode).mockResolvedValue({
      ok: true,
      nodeId: sampleNode.id,
      nodeName: sampleNode.name,
      appliedDomains: ["uiSettings", "uiAppearance"],
      warnings: [],
      syncedAt: "2026-12-22T19:00:00Z",
    });
  });

  it("renders empty state and creates a worker node via modal", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listWorkerNodes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([sampleNode]);
    vi.mocked(api.createWorkerNode).mockResolvedValue(sampleNode);

    render(<WorkerNodesPanel />);

    expect(
      await screen.findByText("No worker nodes configured"),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /add node/i }));
    expect(
      screen.getByRole("dialog", { name: "Add Worker Node" }),
    ).toBeInTheDocument();

    await user.type(screen.getByLabelText("Name"), "Mac Mini");
    await user.type(
      screen.getByLabelText("Server URL"),
      "http://100.64.0.10:7420",
    );
    await user.type(
      screen.getByPlaceholderText(/6-digit pairing code/i),
      "123456",
    );
    await user.click(screen.getByRole("button", { name: "Add Worker Node" }));

    await waitFor(() => {
      expect(api.createWorkerNode).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Mac Mini",
          kind: "remote_helix",
          url: "http://100.64.0.10:7420",
          pairingCode: "123456",
        }),
      );
    });

    expect(await screen.findByText("Mac Mini")).toBeInTheDocument();
    expect(screen.getByText("macos / aarch64")).toBeInTheDocument();
  });

  it("probes a worker node and displays discovered capabilities", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listWorkerNodes).mockResolvedValue([sampleNode]);
    vi.mocked(api.probeWorkerNode).mockResolvedValue({
      node: sampleNode,
      online: true,
      capabilities: {
        os: "macos",
        arch: "aarch64",
        version: "0.1.0",
        gitAvailable: true,
        agents: [
          { id: "ag-1", name: "Claude", transport: "stdio", isDefault: true },
        ],
      },
      error: null,
    });

    render(<WorkerNodesPanel />);
    await screen.findByText("Mac Mini");

    await user.click(screen.getByRole("button", { name: /test/i }));

    expect(
      await screen.findByText(/Online • 1 agent\(s\) • git ready/i),
    ).toBeInTheDocument();
  });

  it("loads and saves Coordinator Advertise URL", async () => {
    const user = userEvent.setup();
    vi.mocked(api.listWorkerNodes).mockResolvedValue([]);
    vi.mocked(api.getCoordinatorAdvertiseUrl).mockResolvedValue(
      "http://192.168.1.50:7420",
    );
    vi.mocked(api.setCoordinatorAdvertiseUrl).mockResolvedValue(
      "http://192.168.1.99:7420",
    );

    render(<WorkerNodesPanel />);
    const input = await screen.findByLabelText("Coordinator Advertise URL");
    expect(input).toHaveValue("http://192.168.1.50:7420");

    await user.clear(input);
    await user.type(input, "http://192.168.1.99:7420");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => {
      expect(api.setCoordinatorAdvertiseUrl).toHaveBeenCalledWith(
        "http://192.168.1.99:7420",
      );
    });
    expect(await screen.findByText("Saved")).toBeInTheDocument();
  });

  it(
    "creates and edits a container_profile worker node via modal",
    async () => {
      const user = userEvent.setup({ delay: null });
    const createdContainerNode: WorkerNode = {
      id: "node-container-1",
      name: "Linux Docker Worker",
      kind: "container_profile",
      url: "",
      hasToken: false,
      os: null,
      arch: null,
      version: null,
      labels: ["linux", "ephemeral"],
      defaultAgentConnectionId: null,
      configJson: JSON.stringify({
        runtime: "podman",
        image: "helix-worker:latest",
        port: 7900,
        env: { RUST_LOG: "info" },
        volumes: ["/host/cache:/root/.cargo"],
        network: "helix-net",
        extraArgs: ["--cpus=4"],
      }),
      enabled: true,
      lastSeenAt: null,
      createdAt: "2026-12-18T22:00:00Z",
      updatedAt: "2026-12-18T22:00:00Z",
    };

    const updatedContainerNode: WorkerNode = {
      ...createdContainerNode,
      name: "Linux Podman Worker",
      configJson: JSON.stringify({
        runtime: "podman",
        image: "helix-worker:v2",
        port: 7900,
        env: { RUST_LOG: "info" },
        volumes: ["/host/cache:/root/.cargo"],
        network: "helix-net",
        extraArgs: ["--cpus=4"],
      }),
    };

    vi.mocked(api.listWorkerNodes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([createdContainerNode])
      .mockResolvedValueOnce([updatedContainerNode]);
    vi.mocked(api.createWorkerNode).mockResolvedValue(createdContainerNode);
    vi.mocked(api.updateWorkerNode).mockResolvedValue(updatedContainerNode);

    render(<WorkerNodesPanel />);
    await screen.findByText("No worker nodes configured");

    // Open Add Node modal and select container_profile via SearchableConfigSelect
    await user.click(screen.getByRole("button", { name: /add node/i }));
    await user.type(screen.getByLabelText("Name"), "Linux Docker Worker");
    await user.click(screen.getByRole("button", { name: "Node Type" }));
    await user.click(
      screen.getByRole("option", {
        name: "Ephemeral Container Profile (Docker / Podman)",
      }),
    );

    await user.click(screen.getByRole("button", { name: "Container Runtime" }));
    await user.click(screen.getByRole("option", { name: "Podman" }));
    await user.clear(screen.getByLabelText("Container Port"));
    await user.type(screen.getByLabelText("Container Port"), "7900");
    await user.type(
      screen.getByLabelText("Container Image"),
      "helix-worker:latest",
    );
    await user.type(screen.getByLabelText("Network (optional)"), "helix-net");
    await user.type(
      screen.getByLabelText(/Environment Variables/i),
      "RUST_LOG=info",
    );
    await user.type(
      screen.getByLabelText(/Volumes/i),
      "/host/cache:/root/.cargo",
    );
    await user.type(screen.getByLabelText(/Extra Args/i), "--cpus=4");
    await user.type(screen.getByLabelText(/Labels/i), "linux, ephemeral");

    await user.click(screen.getByRole("button", { name: "Add Worker Node" }));

    await waitFor(() => {
      expect(api.createWorkerNode).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Linux Docker Worker",
          kind: "container_profile",
          url: "",
          labels: ["linux", "ephemeral"],
          configJson: JSON.stringify({
            runtime: "podman",
            image: "helix-worker:latest",
            port: 7900,
            env: { RUST_LOG: "info" },
            volumes: ["/host/cache:/root/.cargo"],
            network: "helix-net",
            extraArgs: ["--cpus=4"],
          }),
        }),
      );
    });

    // Verify rendered container card shows image + runtime badge (not "No token")
    expect(await screen.findByText("Linux Docker Worker")).toBeInTheDocument();
    expect(
      screen.getByText(/helix-worker:latest • net:helix-net/i),
    ).toBeInTheDocument();
    expect(screen.getByText("podman")).toBeInTheDocument();
    expect(screen.queryByText("No token")).not.toBeInTheDocument();

    // Open Edit modal and verify existing container config is hydrated
    await user.click(
      screen.getByRole("button", { name: "Edit Linux Docker Worker" }),
    );
    expect(
      screen.getByRole("button", { name: "Container Runtime" }),
    ).toHaveTextContent("Podman");
    expect(screen.getByLabelText("Container Image")).toHaveValue(
      "helix-worker:latest",
    );
    expect(screen.getByLabelText("Network (optional)")).toHaveValue(
      "helix-net",
    );

    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Linux Podman Worker");
    await user.clear(screen.getByLabelText("Container Image"));
    await user.type(screen.getByLabelText("Container Image"), "helix-worker:v2");
    await user.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() => {
      expect(api.updateWorkerNode).toHaveBeenCalledWith(
        "node-container-1",
        expect.objectContaining({
          name: "Linux Podman Worker",
          kind: "container_profile",
          configJson: JSON.stringify({
            runtime: "podman",
            image: "helix-worker:v2",
            port: 7900,
            env: { RUST_LOG: "info" },
            volumes: ["/host/cache:/root/.cargo"],
            network: "helix-net",
            extraArgs: ["--cpus=4"],
          }),
        }),
      );
    });

    expect(await screen.findByText("Linux Podman Worker")).toBeInTheDocument();
    },
    15000,
  );

  it(
    "creates and edits an ssh_remote worker node via modal",
    async () => {
      const user = userEvent.setup({ delay: null });
    const createdSshNode: WorkerNode = {
      id: "node-ssh-1",
      name: "Proxmox Linux Runner",
      kind: "ssh_remote",
      url: "",
      hasToken: false,
      os: null,
      arch: null,
      version: null,
      labels: ["linux", "ssh"],
      defaultAgentConnectionId: null,
      configJson: JSON.stringify({
        destination: "dev@proxmox-worker",
        port: 2222,
        identityFile: "~/.ssh/id_ed25519",
        remoteBinary: "/usr/local/bin/helix-server",
        remotePort: 7901,
        workingDir: "/home/dev/repo",
        autoStartServer: true,
      }),
      enabled: true,
      lastSeenAt: null,
      createdAt: "2026-12-19T00:00:00Z",
      updatedAt: "2026-12-19T00:00:00Z",
    };

    const updatedSshNode: WorkerNode = {
      ...createdSshNode,
      name: "Proxmox Runner v2",
      configJson: JSON.stringify({
        destination: "dev@proxmox-worker-2",
        port: 2222,
        identityFile: "~/.ssh/id_ed25519",
        remoteBinary: "/usr/local/bin/helix-server",
        remotePort: 7901,
        workingDir: "/home/dev/repo",
        autoStartServer: false,
      }),
    };

    vi.mocked(api.listWorkerNodes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([createdSshNode])
      .mockResolvedValueOnce([updatedSshNode]);
    vi.mocked(api.createWorkerNode).mockResolvedValue(createdSshNode);
    vi.mocked(api.updateWorkerNode).mockResolvedValue(updatedSshNode);

    render(<WorkerNodesPanel />);
    await screen.findByText("No worker nodes configured");

    await user.click(screen.getByRole("button", { name: /add node/i }));
    await user.type(screen.getByLabelText("Name"), "Proxmox Linux Runner");
    await user.click(screen.getByRole("button", { name: "Node Type" }));
    await user.click(
      screen.getByRole("option", { name: "SSH Remote Tunnel (Auto-Tunnel)" }),
    );

    await user.type(
      screen.getByLabelText("SSH Destination"),
      "dev@proxmox-worker",
    );
    await user.type(screen.getByLabelText("SSH Port (optional)"), "2222");
    await user.clear(screen.getByLabelText("Remote Server Port"));
    await user.type(screen.getByLabelText("Remote Server Port"), "7901");
    await user.type(
      screen.getByLabelText("Identity File (optional)"),
      "~/.ssh/id_ed25519",
    );
    await user.type(
      screen.getByLabelText("Remote Binary Path (optional)"),
      "/usr/local/bin/helix-server",
    );
    await user.type(
      screen.getByLabelText("Default Remote Working Dir (optional)"),
      "/home/dev/repo",
    );
    await user.type(screen.getByLabelText(/Labels/i), "linux, ssh");

    await user.click(screen.getByRole("button", { name: "Add Worker Node" }));

    await waitFor(() => {
      expect(api.createWorkerNode).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Proxmox Linux Runner",
          kind: "ssh_remote",
          url: "",
          labels: ["linux", "ssh"],
          configJson: JSON.stringify({
            destination: "dev@proxmox-worker",
            port: 2222,
            identityFile: "~/.ssh/id_ed25519",
            remoteBinary: "/usr/local/bin/helix-server",
            remotePort: 7901,
            workingDir: "/home/dev/repo",
            autoStartServer: true,
          }),
        }),
      );
    });

    // Verify rendered SSH node card shows SSH Tunnel badge, destination, and Test button
    expect(
      await screen.findByText("Proxmox Linux Runner"),
    ).toBeInTheDocument();
    expect(screen.getByText("SSH Tunnel")).toBeInTheDocument();
    expect(
      screen.getByText("ssh://dev@proxmox-worker:2222 → 127.0.0.1:7901"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /test/i })).toBeInTheDocument();

    // Open Edit modal and verify existing SSH config is hydrated
    await user.click(
      screen.getByRole("button", { name: "Edit Proxmox Linux Runner" }),
    );
    expect(screen.getByLabelText("SSH Destination")).toHaveValue(
      "dev@proxmox-worker",
    );
    expect(screen.getByLabelText("SSH Port (optional)")).toHaveValue(2222);
    expect(screen.getByLabelText("Remote Server Port")).toHaveValue(7901);
    expect(screen.getByLabelText("Identity File (optional)")).toHaveValue(
      "~/.ssh/id_ed25519",
    );
    expect(screen.getByLabelText("Remote Binary Path (optional)")).toHaveValue(
      "/usr/local/bin/helix-server",
    );
    expect(
      screen.getByLabelText("Default Remote Working Dir (optional)"),
    ).toHaveValue("/home/dev/repo");
    expect(
      screen.getByLabelText(/Auto-start remote helix-server/i),
    ).toBeChecked();

    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Proxmox Runner v2");
    await user.clear(screen.getByLabelText("SSH Destination"));
    await user.type(
      screen.getByLabelText("SSH Destination"),
      "dev@proxmox-worker-2",
    );
    await user.click(screen.getByLabelText(/Auto-start remote helix-server/i));
    await user.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() => {
      expect(api.updateWorkerNode).toHaveBeenCalledWith(
        "node-ssh-1",
        expect.objectContaining({
          name: "Proxmox Runner v2",
          kind: "ssh_remote",
          configJson: JSON.stringify({
            destination: "dev@proxmox-worker-2",
            port: 2222,
            identityFile: "~/.ssh/id_ed25519",
            remoteBinary: "/usr/local/bin/helix-server",
            remotePort: 7901,
            workingDir: "/home/dev/repo",
            autoStartServer: false,
          }),
        }),
      );
    });

    expect(await screen.findByText("Proxmox Runner v2")).toBeInTheDocument();
    },
    15000,
  );

  it("displays worker version badge and updates it when probed", async () => {
    const user = userEvent.setup();
    const updatedNode: WorkerNode = { ...sampleNode, version: "0.2.4" };
    vi.mocked(api.listWorkerNodes)
      .mockResolvedValueOnce([sampleNode])
      .mockResolvedValueOnce([updatedNode]);
    vi.mocked(api.probeWorkerNode).mockResolvedValue({
      node: updatedNode,
      online: true,
      capabilities: {
        os: "macos",
        arch: "aarch64",
        version: "0.2.4",
        gitAvailable: true,
        agents: [],
      },
      error: null,
    });

    render(<WorkerNodesPanel />);

    expect(await screen.findByText("v0.1.0")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /test/i }));

    expect(await screen.findByText("v0.2.4")).toBeInTheDocument();
  });

  it("uses SearchableConfigSelect for Project Paths modal dropdowns and saves mapping", async () => {
    const user = userEvent.setup({ delay: null });
    const secondProject: Project = {
      ...sampleProject,
      id: "proj-2",
      name: "Sproutshield",
    };
    vi.mocked(api.listWorkerNodes).mockResolvedValue([sampleNode]);
    vi.mocked(api.listProjects).mockResolvedValue([
      sampleProject,
      secondProject,
    ]);
    vi.mocked(api.upsertProjectNodeMapping).mockResolvedValue({
      id: "map-1",
      projectId: "proj-2",
      nodeId: sampleNode.id,
      remoteWorkingDir: "~/projects/sproutshield",
      syncStrategy: "git_bundle",
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    });

    render(<WorkerNodesPanel />);
    await screen.findByText("Mac Mini");

    await user.click(screen.getByRole("button", { name: /paths/i }));
    const dialog = screen.getByRole("dialog", {
      name: "Project Paths for Mac Mini",
    });
    expect(dialog.querySelector("select")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Project" }));
    await user.click(screen.getByRole("option", { name: "Sproutshield" }));

    await user.click(screen.getByRole("button", { name: "Sync Strategy" }));
    await user.click(
      screen.getByRole("option", { name: "Coordinator Git Bundle" }),
    );

    await user.type(
      screen.getByLabelText("Remote Repository Path"),
      "~/projects/sproutshield",
    );
    await user.click(screen.getByRole("button", { name: "Save Mapping" }));

    await waitFor(() => {
      expect(api.upsertProjectNodeMapping).toHaveBeenCalledWith({
        projectId: "proj-2",
        nodeId: sampleNode.id,
        remoteWorkingDir: "~/projects/sproutshield",
        syncStrategy: "git_bundle",
      });
    });
  });

  it("toggles skills propagation on a worker node card", async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(api.listWorkerNodes).mockResolvedValue([
      { ...sampleNode, propagateSkills: false },
    ]);
    vi.mocked(api.setWorkerNodePropagateSkills).mockResolvedValue({
      ...sampleNode,
      propagateSkills: true,
    });

    render(<WorkerNodesPanel />);
    await screen.findByText("Mac Mini");

    const toggleBtn = screen.getByRole("button", {
      name: "Propagate skills to Mac Mini",
    });
    expect(toggleBtn).toHaveAttribute("aria-pressed", "false");

    await user.click(toggleBtn);

    await waitFor(() => {
      expect(api.setWorkerNodePropagateSkills).toHaveBeenCalledWith(
        "node-1",
        true,
      );
    });
    expect(await screen.findByText("Skills sync")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Propagate skills to Mac Mini" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("pushes coordinator settings to a worker node via the Sync Settings modal", async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(api.listWorkerNodes).mockResolvedValue([sampleNode]);
    vi.mocked(api.syncSettingsToWorkerNode).mockResolvedValue({
      ok: true,
      nodeId: "node-1",
      nodeName: "Mac Mini",
      appliedDomains: ["uiSettings", "customThemes"],
      warnings: ["No matching local agent connection found for default preferences"],
      syncedAt: "2026-12-22T19:00:00Z",
    });

    render(<WorkerNodesPanel />);
    await screen.findByText("Mac Mini");

    await user.click(
      screen.getByRole("button", { name: "Sync settings to Mac Mini" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Sync Settings to Mac Mini",
    });
    expect(dialog).toBeInTheDocument();

    // Uncheck Appearance before pushing
    await user.click(
      screen.getByLabelText(/Appearance \(color mode, presets/i),
    );
    await user.click(screen.getByRole("button", { name: "Push Settings" }));

    await waitFor(() => {
      expect(api.syncSettingsToWorkerNode).toHaveBeenCalledWith("node-1", {
        includeUiSettings: true,
        includeAppearance: false,
        includeCustomThemes: true,
        includeFeatureFlags: true,
        includeDefaultAgentPreferences: true,
      });
    });

    expect(
      await screen.findByText(/Synced uiSettings, customThemes to Mac Mini/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/No matching local agent connection found/i),
    ).toBeInTheDocument();
  });

  it("supports enabling skills propagation and syncing settings immediately after adding a node", async () => {
    const user = userEvent.setup({ delay: null });
    const createdNode: WorkerNode = {
      ...sampleNode,
      id: "node-new",
      name: "Ubuntu Builder",
      propagateSkills: true,
    };
    vi.mocked(api.listWorkerNodes)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([createdNode]);
    vi.mocked(api.createWorkerNode).mockResolvedValue(createdNode);
    vi.mocked(api.syncSettingsToWorkerNode).mockResolvedValue({
      ok: true,
      nodeId: "node-new",
      nodeName: "Ubuntu Builder",
      appliedDomains: ["uiSettings", "uiAppearance", "customThemes"],
      warnings: [],
      syncedAt: "2026-12-22T19:00:00Z",
    });

    render(<WorkerNodesPanel />);
    await screen.findByText("No worker nodes configured");

    await user.click(screen.getByRole("button", { name: /add node/i }));
    await user.type(screen.getByLabelText("Name"), "Ubuntu Builder");
    await user.type(
      screen.getByLabelText("Server URL"),
      "http://100.64.0.22:7420",
    );
    await user.click(screen.getByLabelText(/Propagate local agent skills/i));
    await user.click(
      screen.getByLabelText(/Push coordinator settings & defaults after adding/i),
    );
    await user.click(screen.getByRole("button", { name: "Add Worker Node" }));

    await waitFor(() => {
      expect(api.createWorkerNode).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Ubuntu Builder",
          propagateSkills: true,
        }),
      );
    });
    await waitFor(() => {
      expect(api.syncSettingsToWorkerNode).toHaveBeenCalledWith("node-new");
    });

    expect(
      await screen.findByText(/Settings synced \(uiSettings, uiAppearance, customThemes\)/i),
    ).toBeInTheDocument();
  });

  it("displays unauthorized/offline sync errors and disables Push Settings when no domains are selected", async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(api.listWorkerNodes).mockResolvedValue([sampleNode]);
    vi.mocked(api.syncSettingsToWorkerNode).mockRejectedValue(
      new Error("Worker node 'Mac Mini' rejected settings sync (HTTP 403): forbidden"),
    );

    render(<WorkerNodesPanel />);
    await screen.findByText("Mac Mini");

    await user.click(
      screen.getByRole("button", { name: "Sync settings to Mac Mini" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Sync Settings to Mac Mini",
    });
    const pushBtn = within(dialog).getByRole("button", { name: "Push Settings" });
    expect(pushBtn).toBeEnabled();

    // Unchecking all 5 domains disables Push Settings
    const checkboxes = within(dialog).getAllByRole("checkbox");
    for (const cb of checkboxes) {
      await user.click(cb);
    }
    expect(pushBtn).toBeDisabled();

    // Re-enable one domain and push -> error is displayed cleanly in the modal
    await user.click(checkboxes[0]);
    expect(pushBtn).toBeEnabled();
    await user.click(pushBtn);

    expect(
      await within(dialog).findByText(/rejected settings sync \(HTTP 403\)/i),
    ).toBeInTheDocument();
  });

  it("checks fleet updates and displays outdated server and ACP provider badges", async () => {
    const user = userEvent.setup({ delay: null });
    const sshNode: WorkerNode = {
      ...sampleNode,
      id: "node-ssh",
      name: "Linux SSH Box",
      kind: "ssh_remote",
      url: "",
      hasToken: false,
      os: "linux",
      arch: "x86_64",
      version: "0.2.0",
      configJson: JSON.stringify({
        destination: "dev@linux-box",
        remotePort: 7878,
        autoStartServer: true,
      }),
    };
    const statuses: FleetNodeUpdateStatus[] = [
      {
        nodeId: "node-1",
        nodeName: "Mac Mini",
        kind: "remote_helix",
        online: true,
        eligible: true,
        serverUpdate: {
          currentVersion: "0.1.0",
          latestVersion: "0.2.0",
          updateAvailable: true,
          selfUpdateSupported: true,
        },
        providers: [
          {
            presetId: "claude-code",
            label: "Claude Code",
            command: "claude-agent-acp",
            source: "binary",
            installedVersion: "0.1.0",
            latestVersion: "0.2.0",
            status: "update_available",
            updateAvailable: true,
            canAutoUpdate: true,
            strategy: "npm_global",
            checkedAt: "2026-12-22T20:00:00Z",
          },
        ],
        checkedAt: "2026-12-22T20:00:00Z",
      },
      {
        nodeId: "node-ssh",
        nodeName: "Linux SSH Box",
        kind: "ssh_remote",
        online: true,
        eligible: true,
        serverUpdate: {
          currentVersion: "0.2.0",
          latestVersion: "0.2.0",
          updateAvailable: false,
          selfUpdateSupported: true,
        },
        providers: [],
        checkedAt: "2026-12-22T20:00:00Z",
      },
    ];

    vi.mocked(api.listWorkerNodes).mockResolvedValue([sampleNode, sshNode]);
    vi.mocked(api.checkFleetUpdates).mockResolvedValue(statuses);

    render(<WorkerNodesPanel />);
    await screen.findByText("Mac Mini");

    await user.click(
      screen.getByRole("button", { name: /check fleet updates/i }),
    );

    await waitFor(() => {
      expect(api.checkFleetUpdates).toHaveBeenCalledWith(null);
    });

    expect(
      await screen.findByText(/Server v0\.2\.0 available/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/1 provider outdated/i)).toBeInTheDocument();
    expect(screen.getByText("Up to date")).toBeInTheDocument();
  });

  it("opens portaled fleet updater modal (z-[70]), streams live progress, and retries failed nodes", async () => {
    const user = userEvent.setup({ delay: null });
    const sshNode: WorkerNode = {
      ...sampleNode,
      id: "node-ssh",
      name: "Linux SSH Box",
      kind: "ssh_remote",
      url: "",
      hasToken: false,
      os: "linux",
      arch: "x86_64",
      version: "0.1.0",
      configJson: JSON.stringify({
        destination: "dev@linux-box",
        remotePort: 7878,
        autoStartServer: true,
      }),
    };
    const statuses: FleetNodeUpdateStatus[] = [
      {
        nodeId: "node-1",
        nodeName: "Mac Mini",
        kind: "remote_helix",
        online: true,
        eligible: true,
        serverUpdate: {
          currentVersion: "0.1.0",
          latestVersion: "0.2.0",
          updateAvailable: true,
          selfUpdateSupported: true,
        },
        providers: [
          {
            presetId: "claude-code",
            label: "Claude Code",
            command: "claude-agent-acp",
            source: "binary",
            installedVersion: "0.1.0",
            latestVersion: "0.2.0",
            status: "update_available",
            updateAvailable: true,
            canAutoUpdate: true,
            strategy: "npm_global",
            checkedAt: "2026-12-22T20:00:00Z",
          },
          {
            presetId: "codex",
            label: "Codex",
            command: "codex-acp",
            source: "binary",
            installedVersion: "0.3.0",
            latestVersion: "0.3.0",
            status: "up_to_date",
            updateAvailable: false,
            canAutoUpdate: true,
            strategy: "npm_global",
            checkedAt: "2026-12-22T20:00:00Z",
          },
        ],
        checkedAt: "2026-12-22T20:00:00Z",
      },
      {
        nodeId: "node-ssh",
        nodeName: "Linux SSH Box",
        kind: "ssh_remote",
        online: true,
        eligible: true,
        serverUpdate: {
          currentVersion: "0.1.0",
          latestVersion: "0.2.0",
          updateAvailable: true,
          selfUpdateSupported: true,
        },
        providers: [],
        checkedAt: "2026-12-22T20:00:00Z",
      },
    ];

    vi.mocked(api.listWorkerNodes).mockResolvedValue([sampleNode, sshNode]);
    vi.mocked(api.checkFleetUpdates).mockResolvedValue(statuses);

    let resolveRun!: (value: FleetUpdateRunResult) => void;
    const firstRunPromise = new Promise<FleetUpdateRunResult>((res) => {
      resolveRun = res;
    });
    vi.mocked(api.runFleetUpdate)
      .mockReturnValueOnce(firstRunPromise)
      .mockResolvedValueOnce({
        runId: "run-2",
        scope: "all",
        nodes: [
          {
            nodeId: "node-ssh",
            nodeName: "Linux SSH Box",
            stage: "completed",
            ok: true,
            serverUpdated: true,
            previousServerVersion: "0.1.0",
            newServerVersion: "0.2.0",
            providerResults: [],
            startedAt: "2026-12-22T20:02:00Z",
            finishedAt: "2026-12-22T20:02:10Z",
          },
        ],
        totalNodes: 1,
        succeededNodes: 1,
        upToDateNodes: 0,
        skippedNodes: 0,
        failedNodes: 0,
        startedAt: "2026-12-22T20:02:00Z",
        finishedAt: "2026-12-22T20:02:10Z",
      });

    render(<WorkerNodesPanel />);
    await screen.findByText("Mac Mini");

    await user.click(screen.getByRole("button", { name: /update fleet/i }));
    const dialog = await screen.findByRole("dialog", {
      name: "Fleet Worker Updater",
    });
    expect(dialog.className).toContain("z-[70]");
    expect(dialog.querySelector("select")).toBeNull();

    await waitFor(() => {
      expect(api.checkFleetUpdates).toHaveBeenCalledWith(null);
    });

    // Change Parallelism via SearchableConfigSelect
    await user.click(within(dialog).getByRole("button", { name: "Parallelism" }));
    await user.click(
      screen.getByRole("option", { name: "2 nodes in parallel" }),
    );

    // Filter out Codex so only Claude Code is passed in presetIds
    await user.click(within(dialog).getByRole("button", { name: "Codex" }));

    await user.click(
      within(dialog).getByRole("button", { name: /start fleet update \(2\)/i }),
    );

    expect(api.runFleetUpdate).toHaveBeenCalledWith({
      nodeIds: ["node-1", "node-ssh"],
      scope: "all",
      presetIds: ["claude-code"],
      maxConcurrency: 2,
    });

    // Emit live progress event
    act(() => {
      for (const listener of fleetProgressListeners) {
        listener({
          payload: {
            runId: "run-1",
            nodeId: "node-1",
            nodeName: "Mac Mini",
            stage: "updating_providers",
            percent: 85,
            message: "Updating Claude Code…",
            currentProvider: "claude-code",
          },
        });
      }
    });

    expect(
      await within(dialog).findByText("Updating ACP providers"),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("85%")).toBeInTheDocument();
    expect(within(dialog).getByText("claude-code")).toBeInTheDocument();

    // Resolve first run with 1 succeeded and 1 failed
    act(() => {
      resolveRun({
        runId: "run-1",
        scope: "all",
        nodes: [
          {
            nodeId: "node-1",
            nodeName: "Mac Mini",
            stage: "completed",
            ok: true,
            serverUpdated: true,
            previousServerVersion: "0.1.0",
            newServerVersion: "0.2.0",
            providerResults: [
              {
                presetId: "claude-code",
                label: "Claude Code",
                ok: true,
                previousVersion: "0.1.0",
                newVersion: "0.2.0",
                strategy: "npm_global",
                stdout: "",
                stderr: "",
                finishedAt: "2026-12-22T20:01:00Z",
              },
            ],
            startedAt: "2026-12-22T20:00:00Z",
            finishedAt: "2026-12-22T20:01:00Z",
          },
          {
            nodeId: "node-ssh",
            nodeName: "Linux SSH Box",
            stage: "failed",
            ok: false,
            serverUpdated: false,
            providerResults: [],
            error: "SSH tunnel dropped during restart",
            startedAt: "2026-12-22T20:00:00Z",
            finishedAt: "2026-12-22T20:01:00Z",
          },
        ],
        totalNodes: 2,
        succeededNodes: 1,
        upToDateNodes: 0,
        skippedNodes: 0,
        failedNodes: 1,
        startedAt: "2026-12-22T20:00:00Z",
        finishedAt: "2026-12-22T20:01:00Z",
      });
    });

    expect(
      await within(dialog).findByText("SSH tunnel dropped during restart"),
    ).toBeInTheDocument();
    expect(within(dialog).getByText("1 updated")).toBeInTheDocument();
    expect(within(dialog).getByText("1 failed")).toBeInTheDocument();

    // Retry failed node
    await user.click(
      within(dialog).getByRole("button", { name: "Retry Linux SSH Box" }),
    );

    await waitFor(() => {
      expect(api.runFleetUpdate).toHaveBeenLastCalledWith({
        nodeIds: ["node-ssh"],
        scope: "all",
        presetIds: ["claude-code"],
        maxConcurrency: 2,
      });
    });
  });

  it("opens single-node update modal from per-node Update button and supports scope selection", async () => {
    const user = userEvent.setup({ delay: null });
    vi.mocked(api.listWorkerNodes).mockResolvedValue([sampleNode]);
    vi.mocked(api.checkFleetUpdates).mockResolvedValue([
      {
        nodeId: "node-1",
        nodeName: "Mac Mini",
        kind: "remote_helix",
        online: true,
        eligible: true,
        serverUpdate: {
          currentVersion: "0.1.0",
          latestVersion: "0.2.0",
          updateAvailable: true,
          selfUpdateSupported: true,
        },
        providers: [],
        checkedAt: "2026-12-22T20:00:00Z",
      },
    ]);
    vi.mocked(api.runFleetUpdate).mockResolvedValue({
      runId: "run-single",
      scope: "server_only",
      nodes: [
        {
          nodeId: "node-1",
          nodeName: "Mac Mini",
          stage: "completed",
          ok: true,
          serverUpdated: true,
          previousServerVersion: "0.1.0",
          newServerVersion: "0.2.0",
          providerResults: [],
          startedAt: "2026-12-22T20:00:00Z",
          finishedAt: "2026-12-22T20:00:15Z",
        },
      ],
      totalNodes: 1,
      succeededNodes: 1,
      upToDateNodes: 0,
      skippedNodes: 0,
      failedNodes: 0,
      startedAt: "2026-12-22T20:00:00Z",
      finishedAt: "2026-12-22T20:00:15Z",
    });

    render(<WorkerNodesPanel />);
    await screen.findByText("Mac Mini");

    await user.click(screen.getByRole("button", { name: "Update Mac Mini" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Update Worker — Mac Mini",
    });

    await waitFor(() => {
      expect(api.checkFleetUpdates).toHaveBeenCalledWith(["node-1"]);
    });

    await user.click(
      within(dialog).getByRole("button", { name: "Update Target" }),
    );
    await user.click(
      screen.getByRole("option", { name: /Helix Server Only/i }),
    );

    await user.click(
      within(dialog).getByRole("button", { name: "Update Mac Mini" }),
    );

    await waitFor(() => {
      expect(api.runFleetUpdate).toHaveBeenCalledWith({
        nodeIds: ["node-1"],
        scope: "server_only",
        presetIds: null,
        maxConcurrency: 3,
      });
    });

    expect(
      await within(dialog).findByText(/helix-server upgraded:/i),
    ).toBeInTheDocument();
  });

  it("displays live CPU, RAM, Disk, and Active/Queued telemetry pills and saves per-node resource guard overrides", async () => {
    const user = userEvent.setup({ delay: null });
    const nodeWithGuards: WorkerNode = {
      ...sampleNode,
      maxConcurrentWorkstreams: 4,
      resourceGuardMaxRamPercent: 80,
      resourceGuardMaxCpuPercent: 85,
      resourceGuardMinFreeDiskGb: 15,
    };
    vi.mocked(api.listWorkerNodes).mockResolvedValue([nodeWithGuards]);
    vi.mocked(api.getWorkerNodesTelemetry).mockResolvedValue([
      {
        nodeId: "node-1",
        online: true,
        telemetry: {
          cpuUsagePercent: 18,
          cpuCores: 8,
          ramUsedBytes: 4_402_341_478,
          ramTotalBytes: 17_179_869_184,
          ramUsedGb: 4.1,
          ramTotalGb: 16.0,
          ramUsedPercent: 26,
          diskFreeGb: 82.4,
          diskTotalGb: 250.0,
          diskMount: "/",
          activeSessions: 1,
          activeWorkstreams: 1,
          queuedWorkstreams: 2,
          collectedAt: "2026-12-27T14:50:00Z",
        },
        activeWorkstreams: 1,
        queuedWorkstreams: 2,
        effectiveMaxConcurrent: 4,
        effectiveMaxRamPercent: 80,
        effectiveMaxCpuPercent: 85,
        effectiveMinFreeDiskGb: 15,
      },
    ]);
    vi.mocked(api.updateWorkerNode).mockResolvedValue({
      ...nodeWithGuards,
      maxConcurrentWorkstreams: 6,
      resourceGuardMaxRamPercent: 75,
    });

    render(<WorkerNodesPanel />);
    await screen.findByText("Mac Mini");

    expect(
      await screen.findByTestId("worker-telemetry-cpu-node-1"),
    ).toHaveTextContent("CPU 18%");
    expect(
      screen.getByTestId("worker-telemetry-ram-node-1"),
    ).toHaveTextContent("RAM 4.1/16.0 GB (26%)");
    expect(
      screen.getByTestId("worker-telemetry-disk-node-1"),
    ).toHaveTextContent("82.4 GB free");
    expect(
      screen.getByTestId("worker-telemetry-workstreams-node-1"),
    ).toHaveTextContent("1/4 active · 2 queued");
    expect(
      screen.getByTestId("worker-custom-guards-badge-node-1"),
    ).toBeInTheDocument();

    // Open Edit modal and verify per-node guard fields are hydrated & saved
    await user.click(screen.getByRole("button", { name: "Edit Mac Mini" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Edit Worker Node",
    });
    const maxConcurrentInput = within(dialog).getByLabelText("Max Concurrent");
    const maxRamInput = within(dialog).getByLabelText("Max RAM %");
    expect(maxConcurrentInput).toHaveValue(4);
    expect(maxRamInput).toHaveValue(80);

    await user.clear(maxConcurrentInput);
    await user.type(maxConcurrentInput, "6");
    await user.clear(maxRamInput);
    await user.type(maxRamInput, "75");

    await user.click(within(dialog).getByRole("button", { name: "Save Changes" }));

    await waitFor(() => {
      expect(api.updateWorkerNode).toHaveBeenCalledWith(
        "node-1",
        expect.objectContaining({
          maxConcurrentWorkstreams: 6,
          resourceGuardMaxRamPercent: 75,
          resourceGuardMaxCpuPercent: 85,
          resourceGuardMinFreeDiskGb: 15,
        }),
      );
    });
  });
});
