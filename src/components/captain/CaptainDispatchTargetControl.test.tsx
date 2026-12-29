import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import CaptainDispatchTargetControl, {
  CaptainDispatchTargetChip,
  type CaptainDispatchResolvedContext,
} from "./CaptainDispatchTargetControl";
import {
  buildDispatchTargetOverride,
  createDefaultDispatchTargetDraft,
  formatDispatchTargetSummary,
  isDispatchOverrideActive,
  type CaptainDispatchTargetDraft,
} from "../../utils/captainDispatchTarget";
import type {
  AgentConnection,
  HostResourceSnapshot,
  Project,
  SessionConfigOption,
  WorkerNode,
  WorkerNodeTelemetryStatus,
} from "../../types";

const getHostResourceSnapshotMock = vi.fn();
const getWorkerNodesTelemetryMock = vi.fn();
const probeAgentConfigOptionsMock = vi.fn();
const probeWorkerNodeMock = vi.fn();
const probeWorkerAgentConfigOptionsMock = vi.fn();

vi.mock("../../api", () => ({
  getHostResourceSnapshot: (...args: unknown[]) =>
    getHostResourceSnapshotMock(...args),
  getWorkerNodesTelemetry: (...args: unknown[]) =>
    getWorkerNodesTelemetryMock(...args),
  probeAgentConfigOptions: (...args: unknown[]) =>
    probeAgentConfigOptionsMock(...args),
  probeWorkerNode: (...args: unknown[]) => probeWorkerNodeMock(...args),
  probeWorkerAgentConfigOptions: (...args: unknown[]) =>
    probeWorkerAgentConfigOptionsMock(...args),
}));

const projects: Project[] = [
  {
    id: "proj-helix",
    name: "Helix",
    description: "",
    instructions: "",
    working_dir: "C:/dev/helix-acp",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "proj-skyward",
    name: "Skyward Salvage",
    description: "",
    instructions: "",
    working_dir: "C:/dev/skyward",
    default_agent_connection_id: null,
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const agents: AgentConnection[] = [
  {
    id: "agent-claude",
    name: "Claude Code",
    transport: "stdio",
    config: "{}",
    is_default: true,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "agent-devin",
    name: "Devin",
    transport: "devin-cloud",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "agent-hermes",
    name: "Hermes",
    transport: "hermes-gateway",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
];

const workerNodes: WorkerNode[] = [
  {
    id: "worker-linux",
    name: "Linux",
    kind: "remote_helix",
    url: "http://10.0.0.42:4177",
    hasToken: true,
    os: "linux",
    arch: "x86_64",
    labels: ["linux"],
    configJson: "{}",
    enabled: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  },
];

const hostTelemetry: HostResourceSnapshot = {
  cpuUsagePercent: 24.4,
  cpuCores: 16,
  ramUsedBytes: 16 * 1024 ** 3,
  ramAvailableBytes: 16 * 1024 ** 3,
  ramTotalBytes: 32 * 1024 ** 3,
  ramUsedGb: 16,
  ramAvailableGb: 16,
  ramTotalGb: 32,
  ramUsedPercent: 52.1,
  activeLocalWorkstreams: 1,
  queuedLocalWorkstreams: 0,
  maxConcurrentLocalWorkstreams: 4,
  resourceGuardMaxRamPercent: 85,
  resourceGuardMaxCpuPercent: 90,
  ramPressure: false,
  cpuPressure: false,
  sampledAt: "2026-12-29T11:00:00Z",
};

const remoteTelemetry: WorkerNodeTelemetryStatus[] = [
  {
    nodeId: "worker-linux",
    online: true,
    activeWorkstreams: 2,
    queuedWorkstreams: 1,
    telemetry: {
      cpuUsagePercent: 31.2,
      cpuCores: 8,
      ramUsedBytes: 8 * 1024 ** 3,
      ramTotalBytes: 16 * 1024 ** 3,
      ramUsedGb: 8,
      ramTotalGb: 16,
      ramUsedPercent: 48.6,
      activeSessions: 2,
      activeWorkstreams: 2,
      queuedWorkstreams: 1,
      collectedAt: "2026-12-29T11:00:00Z",
    },
  },
];

const claudeOptions: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    type: "select",
    category: "model",
    currentValue: "claude-opus-5-5",
    options: [
      { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { value: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking",
    type: "select",
    category: "thought_level",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

const devinOptions: SessionConfigOption[] = [
  {
    id: "devin_version",
    name: "Devin Version",
    type: "select",
    category: "model",
    currentValue: "devin-2.1",
    options: [{ value: "devin-2.1", name: "Devin 2.1" }],
  },
  {
    id: "repos",
    name: "Repository",
    type: "select",
    currentValue: "",
    options: [{ value: "org/skyward-salvage", name: "SKYWARD SALVAGE" }],
  },
  {
    id: "max_acu_limit",
    name: "Max ACU",
    type: "select",
    currentValue: "",
    options: [{ value: "10", name: "10 ACU" }],
  },
];

function Harness(props: {
  initialDraft?: CaptainDispatchTargetDraft;
  isProjectScopedCaptain?: boolean;
  currentProjectId?: string | null;
  currentProjectName?: string | null;
  customAgents?: AgentConnection[];
  customWorkers?: WorkerNode[];
  teamworkEnabled?: boolean;
}) {
  const [draft, setDraft] = useState<CaptainDispatchTargetDraft>(
    () => props.initialDraft ?? createDefaultDispatchTargetDraft(),
  );
  const [open, setOpen] = useState(false);
  const [resolvedCtx, setResolvedCtx] = useState<CaptainDispatchResolvedContext>(
    { remoteAgents: [], configOptions: [] },
  );

  const effectiveAgents = props.customAgents ?? agents;
  const effectiveWorkers = props.customWorkers ?? workerNodes;
  const activeOverride = buildDispatchTargetOverride(draft, {
    projects,
    agents: effectiveAgents,
    workerNodes: effectiveWorkers.filter((n) => n.enabled !== false),
    remoteAgents: resolvedCtx.remoteAgents,
    configOptions: resolvedCtx.configOptions,
    isProjectScopedCaptain: Boolean(props.isProjectScopedCaptain),
  });
  const summaryInfo =
    isDispatchOverrideActive(draft) && activeOverride
      ? formatDispatchTargetSummary(activeOverride)
      : null;

  return (
    <div>
      {summaryInfo && (
        <CaptainDispatchTargetChip
          summary={summaryInfo.summary}
          tone={summaryInfo.tone}
          persistence={draft.persistence}
          open={open}
          onOpenEdit={() => setOpen((prev) => !prev)}
          onReset={() => {
            setDraft(createDefaultDispatchTargetDraft());
            setOpen(false);
          }}
        />
      )}
      <CaptainDispatchTargetControl
        draft={draft}
        onDraftChange={setDraft}
        onResolvedContextChange={setResolvedCtx}
        open={open}
        onOpenChange={setOpen}
        projects={projects}
        currentProjectId={props.currentProjectId ?? null}
        currentProjectName={props.currentProjectName ?? null}
        isProjectScopedCaptain={Boolean(props.isProjectScopedCaptain)}
        agents={effectiveAgents}
        workerNodes={effectiveWorkers}
        teamworkEnabled={Boolean(props.teamworkEnabled)}
        onManageAgents={vi.fn()}
      />
    </div>
  );
}

describe("CaptainDispatchTargetControl", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getHostResourceSnapshotMock.mockResolvedValue(hostTelemetry);
    getWorkerNodesTelemetryMock.mockResolvedValue(remoteTelemetry);
    probeAgentConfigOptionsMock.mockImplementation((agentId: string) => {
      if (agentId === "agent-devin") return Promise.resolve(devinOptions);
      return Promise.resolve(claudeOptions);
    });
    probeWorkerNodeMock.mockResolvedValue({
      node: workerNodes[0],
      online: true,
      capabilities: {
        os: "linux",
        arch: "x86_64",
        version: "0.1.136",
        gitAvailable: true,
        agents: [
          {
            id: "remote-gemini",
            name: "Gemini CLI",
            transport: "stdio",
            isDefault: true,
          },
        ],
      },
      telemetry: remoteTelemetry[0].telemetry,
    });
    probeWorkerAgentConfigOptionsMock.mockResolvedValue([
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: "gemini-neon",
        options: [{ value: "gemini-neon", name: "Gemini Neon" }],
      },
    ]);
  });

  it("starts in idle Auto route state and shows clarity note + Local live telemetry when opened", async () => {
    render(<Harness />);

    const trigger = screen.getByTestId("captain-dispatch-target-trigger");
    expect(trigger).toHaveAttribute(
      "aria-label",
      "Dispatch worker target: Auto route",
    );
    expect(trigger).toHaveAttribute("data-active", "false");
    expect(trigger.querySelector("svg.lucide-server")).toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-dispatch-target-active-dot"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-dispatch-target-clear"),
    ).not.toBeInTheDocument();

    fireEvent.click(trigger);

    expect(
      screen.getByTestId("captain-dispatch-target-popover"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("captain-dispatch-clarity-note")).toHaveTextContent(
      "Applies to workstreams Captain dispatches — separate from Captain's own model.",
    );

    // Switch to Local tab and verify live host telemetry from getHostResourceSnapshot
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-local"));

    await waitFor(() => {
      const localTel = screen.getByTestId("captain-dispatch-local-telemetry");
      expect(localTel).toHaveTextContent("1/4 slots");
      expect(localTel).toHaveTextContent("CPU 24% · RAM 52%");
    });

    // Select Claude Code agent + model + thinking level via embedded UnifiedModelPicker
    fireEvent.click(screen.getByRole("button", { name: "Agent Claude Code" }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Claude Opus 5.5" }),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Claude Opus 5.5" }));
    fireEvent.click(screen.getByRole("button", { name: "High" }));

    const activeChip = screen.getByTestId("captain-dispatch-target-active-chip");
    expect(activeChip).toHaveTextContent("Local · Claude Opus 5.5 (High) · Next only");
    expect(activeChip).toHaveAttribute("data-persistence", "once");
    expect(
      screen.getByTestId("captain-dispatch-target-trigger"),
    ).toHaveAttribute("data-active", "true");
    expect(
      screen.getByTestId("captain-dispatch-target-active-dot"),
    ).toBeInTheDocument();

    // 1-click clear resets back to idle Auto route
    fireEvent.click(screen.getByTestId("captain-dispatch-target-clear"));
    expect(
      screen.getByTestId("captain-dispatch-target-trigger"),
    ).toHaveAttribute("aria-label", "Dispatch worker target: Auto route");
    expect(
      screen.getByTestId("captain-dispatch-target-trigger"),
    ).toHaveAttribute("data-active", "false");
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();
  });

  it("supports Remote worker live telemetry, remote agent/model probing, Project override, and Pin scope", async () => {
    render(<Harness />);

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));

    await waitFor(() => {
      const workerCard = screen.getByTestId(
        "captain-dispatch-worker-card-worker-linux",
      );
      expect(workerCard).toHaveTextContent("Linux");
      expect(workerCard).toHaveTextContent("linux/x86_64");
      expect(workerCard).toHaveTextContent("2 active");
      expect(workerCard).toHaveTextContent("1 queued");
      expect(workerCard).toHaveTextContent("CPU 31% · RAM 49%");
    });

    // Wait for remote agents probe and select Gemini CLI -> Gemini Neon
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Agent Gemini CLI" }),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Agent Gemini CLI" }));
    await waitFor(() => {
      expect(screen.getByText("Gemini Neon")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText("Gemini Neon"));

    // Pick Project override (Workspace-Wide Captain)
    fireEvent.click(screen.getByTestId("captain-dispatch-project-select"));
    fireEvent.click(screen.getByRole("option", { name: /Helix/i }));

    // Switch scope to Pin until cleared
    fireEvent.click(screen.getByTestId("captain-dispatch-scope-pinned"));

    const activeChip = screen.getByTestId("captain-dispatch-target-active-chip");
    expect(activeChip).toHaveTextContent("Linux · Gemini Neon · Helix · Pinned");
    expect(activeChip).toHaveAttribute("data-persistence", "pinned");
  });

  it("supports Cloud ACP (Devin + Hermes) with provider options and handles empty states gracefully", async () => {
    render(<Harness />);

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-cloud_acp"));

    await waitFor(() => {
      expect(screen.getByText("Devin 2.1")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText("Devin 2.1"));
    expect(
      screen.getByTestId("captain-dispatch-target-active-chip"),
    ).toHaveTextContent("Devin · Devin 2.1");

    // Switch to Hermes sub-pill
    fireEvent.click(
      screen.getByTestId("captain-dispatch-cloud-agent-agent-hermes"),
    );
    expect(
      screen.getByTestId("captain-dispatch-target-active-chip"),
    ).toHaveTextContent("Hermes");
  });

  it("shows graceful empty states when no remote workers or Cloud ACP agents are configured and fixed project for Project-Scoped Captain", () => {
    render(
      <Harness
        isProjectScopedCaptain={true}
        currentProjectId="proj-helix"
        currentProjectName="Helix"
        customAgents={[agents[0]]}
        customWorkers={[]}
      />,
    );

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    expect(
      screen.queryByTestId("captain-dispatch-project-select"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("captain-dispatch-fixed-project"),
    ).toHaveTextContent("Helix");

    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));
    expect(
      screen.getByTestId("captain-dispatch-remote-empty"),
    ).toBeInTheDocument();
    // Browsing empty Remote (0) tab must NOT commit an active override chip
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("captain-dispatch-target-trigger"),
    ).toHaveAttribute("aria-label", "Dispatch worker target: Auto route");

    fireEvent.click(screen.getByTestId("captain-dispatch-tab-cloud_acp"));
    expect(
      screen.getByTestId("captain-dispatch-cloud-empty"),
    ).toBeInTheDocument();
    // Browsing empty Cloud ACP (0) tab must NOT commit an active override chip
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("captain-dispatch-target-trigger"),
    ).toHaveAttribute("aria-label", "Dispatch worker target: Auto route");
  });

  it("closes the Dispatch Target popover when pressing Escape inside embedded Search models input", async () => {
    render(<Harness />);

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-local"));
    fireEvent.click(screen.getByRole("button", { name: "Agent Claude Code" }));

    const searchInput = await screen.findByLabelText("Search models");
    fireEvent.keyDown(searchInput, { key: "Escape" });

    expect(
      screen.queryByTestId("captain-dispatch-target-popover"),
    ).not.toBeInTheDocument();
  });

  it("retries transient probe errors on popover reopen without permanently caching empty results", async () => {
    probeAgentConfigOptionsMock.mockRejectedValueOnce(
      new Error("Temporary probe failure"),
    );
    probeAgentConfigOptionsMock.mockResolvedValueOnce(claudeOptions);

    render(<Harness />);

    // Open -> select Local -> Claude Code (first probe fails)
    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-local"));
    fireEvent.click(screen.getByRole("button", { name: "Agent Claude Code" }));

    await waitFor(() => {
      expect(probeAgentConfigOptionsMock).toHaveBeenCalledTimes(1);
    });

    // Close and reopen -> probe retries and populates models
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));
    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));

    await waitFor(() => {
      expect(probeAgentConfigOptionsMock).toHaveBeenCalledTimes(2);
      expect(
        screen.getByRole("button", { name: "Claude Opus 5.5" }),
      ).toBeInTheDocument();
    });
  });

  it("disables Cloud ACP tab and displays hint when Teamwork is enabled", () => {
    render(<Harness teamworkEnabled={true} />);

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    const cloudTab = screen.getByTestId("captain-dispatch-tab-cloud_acp");
    expect(cloudTab).toBeDisabled();
    expect(cloudTab).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByTestId("captain-dispatch-teamwork-cloud-hint"),
    ).toHaveTextContent(
      "Cloud ACP (Devin / Hermes) is unavailable while Teamwork is enabled",
    );

    // Clicking disabled Cloud ACP tab must not switch away from Auto
    fireEvent.click(cloudTab);
    expect(screen.getByTestId("captain-dispatch-tab-auto")).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("keeps header and footer pinned around a scrollable body with a non-collapsing embedded model picker and 6+ agents on mobile", async () => {
    const sixRemoteAgents = [
      { id: "rem-codex", name: "Codex", transport: "stdio", isDefault: false },
      { id: "rem-devin", name: "Devin CLI", transport: "stdio", isDefault: false },
      { id: "rem-gemini", name: "Gemini CLI", transport: "stdio", isDefault: true },
      { id: "rem-hermes", name: "Hermes (Local)", transport: "stdio", isDefault: false },
      { id: "rem-omp", name: "Oh My Pi (OMP)", transport: "stdio", isDefault: false },
      { id: "rem-opencode", name: "OpenCode", transport: "stdio", isDefault: false },
    ];
    probeWorkerNodeMock.mockResolvedValue({
      node: workerNodes[0],
      online: true,
      capabilities: {
        os: "linux",
        arch: "x86_64",
        version: "0.1.140",
        gitAvailable: true,
        agents: sixRemoteAgents,
      },
      telemetry: remoteTelemetry[0].telemetry,
    });
    probeWorkerAgentConfigOptionsMock.mockResolvedValue([
      {
        id: "model",
        name: "Model",
        type: "select",
        category: "model",
        currentValue: "gpt-5.4",
        options: [
          { value: "gpt-5.4", name: "GPT-5.4", description: "Flagship coding model" },
          { value: "gpt-5.4-mini", name: "GPT-5.4 Mini", description: "Fast everyday edits" },
          { value: "o4-mini", name: "o4-mini", description: "Compact reasoning" },
          { value: "claude-opus-4-6", name: "Claude Opus 4.6", description: "Deep architecture" },
          { value: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", description: "Balanced speed" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Reasoning",
        type: "select",
        category: "reasoning",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ]);

    render(<Harness />);

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));

    const popover = screen.getByTestId("captain-dispatch-target-popover");
    const header = screen.getByTestId("captain-dispatch-target-header");
    const body = screen.getByTestId("captain-dispatch-target-body");
    const footer = screen.getByTestId("captain-dispatch-target-footer");

    // Adaptive dvh height + pinned header/footer + single smooth scrollable body
    expect(popover.className).toContain("max-h-[min(88dvh,720px)]");
    expect(header.className).toContain("shrink-0");
    expect(footer.className).toContain("shrink-0");
    expect(body.className).toContain("flex-1");
    expect(body.className).toContain("min-h-0");
    expect(body.className).toContain("overflow-y-auto");
    expect(body.className).toContain("overscroll-contain");

    // Wait for all 6 remote agents to render in compact single-row mobile horizontal strip
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Agent OpenCode" })).toBeInTheDocument();
    });
    for (const ag of sixRemoteAgents) {
      expect(screen.getByRole("button", { name: `Agent ${ag.name}` })).toBeInTheDocument();
    }

    const agentStrip = screen.getByTestId("model-picker-agent-strip");
    expect(agentStrip.className).toContain("flex-nowrap");
    expect(agentStrip.className).toContain("overflow-x-auto");
    expect(agentStrip.className).toContain("sm:flex-wrap");

    // Embedded picker & models pane must never collapse/shrink to a slit on mobile
    const embeddedRoot = screen.getByTestId("unified-model-picker-embedded");
    const modelsPane = screen.getByTestId("model-picker-models-pane");
    const modelsList = screen.getByTestId("model-picker-models-list");
    expect(embeddedRoot.className).toContain("shrink-0");
    expect(embeddedRoot.className).not.toContain("overflow-hidden");
    expect(modelsPane.className).toContain("shrink-0");
    expect(modelsPane.className).toContain("min-h-[220px]");
    expect(modelsList.className).toContain("min-h-[168px]");
    expect(modelsList.className).toContain("overflow-y-auto");

    // Select Codex -> search & filter models -> pick GPT-5.4 Mini + High reasoning -> Done
    fireEvent.click(screen.getByRole("button", { name: "Agent Codex" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^GPT-5\.4 Mini/ })).toBeInTheDocument();
    });

    const searchInput = screen.getByLabelText("Search models");
    fireEvent.change(searchInput, { target: { value: "Mini" } });
    expect(screen.getByRole("button", { name: /^GPT-5\.4 Mini/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^o4-mini/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Claude Opus 4\.6/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^GPT-5\.4 Mini/ }));
    fireEvent.click(screen.getByRole("button", { name: "High" }));

    expect(screen.getByTestId("captain-dispatch-target-active-chip")).toHaveTextContent(
      "Linux · GPT-5.4 Mini (High)",
    );

    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));
    expect(screen.queryByTestId("captain-dispatch-target-popover")).not.toBeInTheDocument();
  });

  it("closes an open Project dropdown on Escape without dismissing the Dispatch Target modal underneath", () => {
    render(<Harness />);

    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-project-select"));
    expect(screen.getByRole("option", { name: /Helix/i })).toBeInTheDocument();

    // First Escape closes only the portaled SearchableConfigSelect popover
    const projectOption = screen.getByRole("option", { name: /Helix/i });
    fireEvent.keyDown(projectOption, { key: "Escape" });

    expect(screen.queryByRole("option", { name: /Helix/i })).not.toBeInTheDocument();
    expect(screen.getByTestId("captain-dispatch-target-popover")).toBeInTheDocument();

    // Second Escape closes the Dispatch Target modal itself
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("captain-dispatch-target-popover")).not.toBeInTheDocument();
  });
});
