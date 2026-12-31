import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { listen } from "@tauri-apps/api/event";
import SessionComposer, { WorkflowActiveChip } from "./SessionComposer";
import SessionView from "./SessionView";
import type { VoiceInputHandle } from "./VoiceInputButton";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import type {
  AgentConnection,
  Project,
  Session,
  TeamPreset,
  WorkerNode,
  WorkflowSummary,
} from "../types";
import { resetSessionViewMocks } from "./sessionViewTestHelpers";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("../backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../backend")>();
  return {
    ...actual,
    isTauriEnv: vi.fn(() => true),
    getActiveBackendId: () => "local",
    getActiveRemoteBackend: () => null,
  };
});

vi.mock("../api", async () => {
  const { createSessionViewApiMock } = await import("./sessionViewTestHelpers");
  return {
    ...createSessionViewApiMock(),
    getHostResourceSnapshot: vi.fn(),
    getWorkerNodesTelemetry: vi.fn(),
    probeWorkerNode: vi.fn(),
    probeAgentConfigOptions: vi.fn().mockResolvedValue([]),
    probeWorkerAgentConfigOptions: vi.fn().mockResolvedValue([]),
    getVoiceStatus: vi.fn(),
    downloadVoiceModel: vi.fn(),
    cancelVoiceDownload: vi.fn().mockResolvedValue(undefined),
  };
});

const captainSession: Session = {
  id: "cap-hybrid-1",
  project_id: null,
  title: "Workspace Captain",
  agent_connection_id: "agent-claude",
  acp_session_id: null,
  session_kind: "captain",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const standardSession: Session = {
  id: "std-hybrid-1",
  project_id: "proj-helix",
  title: "Regular Session",
  agent_connection_id: "agent-claude",
  acp_session_id: null,
  session_kind: "standard",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const sampleProjects: Project[] = [
  {
    id: "proj-helix",
    name: "Helix",
    description: "",
    instructions: "",
    working_dir: "C:/dev/helix-acp",
    default_agent_connection_id: "agent-claude",
    default_config_options: "{}",
    permission_policy: "ask",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const sampleAgents: AgentConnection[] = [
  {
    id: "agent-claude",
    name: "Claude Code",
    transport: "stdio",
    config: "{}",
    is_default: true,
    default_config_options: "{}",
    created_at: "2026-01-01T00:00:00Z",
  },
];

const sampleWorkers: WorkerNode[] = [
  {
    id: "worker-linux",
    name: "Linux",
    kind: "remote_helix",
    url: "http://10.0.0.5:7777",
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

const samplePresets: TeamPreset[] = [
  {
    id: "preset-full-review",
    name: "Full Review",
    description: "Parallel review squad",
    roles_json: JSON.stringify([
      { role: "planner", label: "Planner", enabled: true },
      { role: "implementer", label: "Implementer", enabled: true },
      { role: "tester", label: "Tester", enabled: true },
      { role: "reviewer", label: "Reviewer", enabled: true },
    ]),
    max_parallel_workers: 4,
    max_retries: 2,
    auto_run_plan: false,
    auto_approve_workers: true,
    is_default: false,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const sampleWorkflows: WorkflowSummary[] = [
  {
    workflowId: "repo:feature-ship",
    slug: "feature-ship",
    name: "Feature Ship",
    description: "Spec -> Gate -> Parallel Impl -> Check -> Loop -> PR",
    category: "shipping",
    version: 1,
    mode: "strict",
    sourceKind: "repo",
    format: "yaml",
    isReadOnly: false,
    hasUncommittedChanges: false,
    stageCount: 6,
    stepCount: 8,
    agentCount: 4,
    checkCount: 2,
    gateCount: 1,
    loopCount: 1,
    valid: true,
    stages: [
      { id: "spec", name: "Spec", stepCount: 1, stepKinds: ["agent"] },
      { id: "gate", name: "Gate", stepCount: 1, stepKinds: ["human_gate"] },
      { id: "impl", name: "Impl", stepCount: 2, stepKinds: ["agent"] },
      { id: "check", name: "Check", stepCount: 1, stepKinds: ["check"] },
      { id: "loop", name: "Loop(3)", stepCount: 1, stepKinds: ["loop"] },
      { id: "pr", name: "PR", stepCount: 1, stepKinds: ["agent"] },
    ],
    inputs: {
      issue: {
        type: "string",
        label: "issue",
        default: "#364",
        required: true,
      },
      branch: {
        type: "enum",
        label: "branch",
        default: "main",
        required: true,
        values: ["main", "develop"],
      },
      gate: {
        type: "enum",
        label: "gate",
        default: "Before PR",
        values: ["Before PR", "After Spec", "None"],
      },
      goal: {
        type: "text",
        label: "Feature Goal",
        placeholder: "Describe what to ship...",
        required: true,
        primary: true,
      },
    },
  },
];

const originalMatchMedia = window.matchMedia;

function mockMobileViewport(isMobile: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("max-width: 767px") ? isMobile : false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

describe("SessionComposer Hybrid Layout (Option 1 + Option 5)", () => {
  beforeEach(() => {
    window.matchMedia = originalMatchMedia;
    resetSessionViewMocks(api, listen);
    vi.mocked(api.listAgentConnections).mockResolvedValue(sampleAgents);
    vi.mocked(api.listWorkerNodes).mockResolvedValue(sampleWorkers);
    vi.mocked(api.listTeamPresets).mockResolvedValue(samplePresets);
    vi.mocked(api.getHostResourceSnapshot).mockResolvedValue({
      cpuUsagePercent: 18,
      cpuCores: 8,
      ramUsedBytes: 8 * 1024 ** 3,
      ramAvailableBytes: 24 * 1024 ** 3,
      ramTotalBytes: 32 * 1024 ** 3,
      ramUsedGb: 8,
      ramAvailableGb: 24,
      ramTotalGb: 32,
      ramUsedPercent: 25,
      activeLocalWorkstreams: 0,
      queuedLocalWorkstreams: 0,
      maxConcurrentLocalWorkstreams: 4,
      resourceGuardMaxRamPercent: 85,
      resourceGuardMaxCpuPercent: 90,
      ramPressure: false,
      cpuPressure: false,
      sampledAt: "2026-12-29T11:00:00Z",
    });
    const linuxTelemetry = {
      cpuUsagePercent: 22,
      cpuCores: 8,
      ramUsedBytes: 4 * 1024 ** 3,
      ramTotalBytes: 16 * 1024 ** 3,
      ramUsedGb: 4,
      ramTotalGb: 16,
      ramUsedPercent: 25,
      activeSessions: 1,
      activeWorkstreams: 1,
      queuedWorkstreams: 0,
      collectedAt: "2026-12-29T11:00:00Z",
    };
    vi.mocked(api.getWorkerNodesTelemetry).mockResolvedValue([
      {
        nodeId: "worker-linux",
        online: true,
        activeWorkstreams: 1,
        queuedWorkstreams: 0,
        telemetry: linuxTelemetry,
        error: null,
      },
    ]);
    vi.mocked(api.probeWorkerNode).mockResolvedValue({
      node: sampleWorkers[0],
      online: true,
      capabilities: {
        os: "linux",
        arch: "x86_64",
        version: "0.1.140",
        gitAvailable: true,
        agents: [
          {
            id: "rem-claude",
            name: "Claude Code",
            transport: "stdio",
            isDefault: true,
          },
        ],
      },
      telemetry: linuxTelemetry,
    });
  });

  it("renders default state with 0px floating strip, compact single bottom row, Server icon, and top-right collapse on mobile", async () => {
    mockMobileViewport(true);
    try {
      render(
        <SessionView
          session={captainSession}
          projects={sampleProjects}
          settings={DEFAULT_SETTINGS}
          onBack={vi.fn()}
        />,
      );

      const textarea = await screen.findByRole("textbox");
      fireEvent.focus(textarea);

      // Zero floating chip strip when default Auto + Teamwork off
      expect(
        screen.queryByTestId("composer-active-modifiers-strip"),
      ).not.toBeInTheDocument();

      // Compact single-row bottom toolbar contains Attach, Teamwork icon, Server icon, and Model picker
      const toolbar = screen.getByTestId("composer-bottom-toolbar");
      expect(toolbar.className).toContain("flex-nowrap");
      expect(
        within(toolbar).getByRole("button", { name: "Attach files" }),
      ).toBeInTheDocument();

      const teamworkBtn = within(toolbar).getByTestId(
        "teamwork-composer-trigger",
      );
      expect(teamworkBtn).toHaveAttribute("data-active", "false");
      expect(teamworkBtn).toHaveTextContent("");

      const serverBtn = within(toolbar).getByTestId(
        "captain-dispatch-target-trigger",
      );
      expect(serverBtn).toHaveAttribute("data-active", "false");
      expect(serverBtn).toHaveAttribute(
        "aria-label",
        "Dispatch worker target: Auto route",
      );
      expect(serverBtn.querySelector("svg.lucide-server")).toBeInTheDocument();
      expect(serverBtn).toHaveTextContent("");

      // Collapse button lives in top-right corner actions beside textarea, NOT in bottom toolbar
      const cornerActions = screen.getByTestId("composer-corner-actions");
      const collapseBtn = within(cornerActions).getByTestId(
        "composer-collapse-btn",
      );
      expect(collapseBtn).toBeEnabled();
      expect(
        within(toolbar).queryByTestId("composer-collapse-btn"),
      ).not.toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("renders cyan floating Worker Target chip above textarea with click-to-edit, click-× reset, and active Server icon + dot", async () => {
    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const serverBtn = await screen.findByTestId(
      "captain-dispatch-target-trigger",
    );
    expect(
      screen.queryByTestId("composer-active-modifiers-strip"),
    ).not.toBeInTheDocument();

    // Activate Remote Linux worker
    fireEvent.click(serverBtn);
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    // Floating strip and cyan chip appear above textarea
    const strip = screen.getByTestId("composer-active-modifiers-strip");
    const chip = within(strip).getByTestId("captain-dispatch-target-active-chip");
    expect(chip).toHaveTextContent("Linux · Next only");
    expect(chip.className).toContain("border-info/40");

    // Server icon highlights cyan with corner dot
    expect(serverBtn).toHaveAttribute("data-active", "true");
    expect(
      screen.getByTestId("captain-dispatch-target-active-dot"),
    ).toBeInTheDocument();

    // Clicking chip body opens Dispatch Worker Target modal to edit
    fireEvent.click(screen.getByTestId("captain-dispatch-target-chip-edit"));
    expect(
      screen.getByTestId("captain-dispatch-target-popover"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("captain-dispatch-scope-pinned"));
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));
    expect(
      screen.getByTestId("captain-dispatch-target-active-chip"),
    ).toHaveTextContent("Linux · Pinned");

    // Clicking × on the chip resets to Auto without opening the modal
    fireEvent.click(screen.getByTestId("captain-dispatch-target-clear"));
    expect(
      screen.queryByTestId("captain-dispatch-target-popover"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("composer-active-modifiers-strip"),
    ).not.toBeInTheDocument();
    expect(serverBtn).toHaveAttribute("data-active", "false");
    expect(
      screen.queryByTestId("captain-dispatch-target-active-dot"),
    ).not.toBeInTheDocument();
  });

  it("renders themed floating Teamwork chip with click-to-edit popover, click-× disable, and active Users icon + dot", async () => {
    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const teamworkBtn = await screen.findByTestId("teamwork-composer-trigger");
    fireEvent.click(teamworkBtn);

    // Floating strip and semantic loop-toned chip appear
    const strip = screen.getByTestId("composer-active-modifiers-strip");
    const teamChip = within(strip).getByTestId("composer-teamwork-active-chip");
    expect(teamChip).toHaveTextContent("Teamwork · Auto");
    expect(teamChip.className).toContain("border-loop/40");

    // Users icon stays icon-only, highlighted with corner dot
    expect(teamworkBtn).toHaveAttribute("data-active", "true");
    expect(teamworkBtn).toHaveTextContent("");
    expect(screen.getByTestId("teamwork-active-dot")).toBeInTheDocument();

    // Clicking chip body opens preset menu and lets user pick a preset
    fireEvent.click(screen.getByTestId("composer-teamwork-chip-edit"));
    const menu = screen.getByRole("menu", { name: "Team preset menu" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Full Review/i }));
    expect(
      screen.getByTestId("composer-teamwork-active-chip"),
    ).toHaveTextContent("Teamwork · Full Review");

    // Clicking × turns Teamwork off
    fireEvent.click(screen.getByTestId("composer-teamwork-clear"));
    expect(
      screen.queryByTestId("composer-active-modifiers-strip"),
    ).not.toBeInTheDocument();
    expect(teamworkBtn).toHaveAttribute("data-active", "false");
    expect(
      screen.queryByTestId("teamwork-active-dot"),
    ).not.toBeInTheDocument();
  });

  it("renders both Remote Worker (cyan) and Teamwork (violet) chips simultaneously with independent edit and dismiss", async () => {
    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const serverBtn = await screen.findByTestId(
      "captain-dispatch-target-trigger",
    );
    const teamworkBtn = screen.getByTestId("teamwork-composer-trigger");

    // Activate Remote Linux worker
    fireEvent.click(serverBtn);
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    // Activate Teamwork + pick preset
    fireEvent.click(teamworkBtn);
    fireEvent.click(screen.getByTestId("composer-teamwork-chip-edit"));
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Full Review/i }),
    );

    // Both chips render together in the single unified flex-wrap strip
    const strip = screen.getByTestId("composer-active-modifiers-strip");
    expect(strip.className).toContain("flex-wrap");
    expect(
      within(strip).getByTestId("captain-dispatch-target-active-chip"),
    ).toHaveTextContent("Linux · Next only");
    expect(
      within(strip).getByTestId("composer-teamwork-active-chip"),
    ).toHaveTextContent("Teamwork · Full Review");
    expect(
      screen.getByTestId("captain-dispatch-target-active-dot"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("teamwork-active-dot")).toBeInTheDocument();

    // Dismissing Worker Target keeps Teamwork intact
    fireEvent.click(screen.getByTestId("captain-dispatch-target-clear"));
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("composer-teamwork-active-chip"),
    ).toHaveTextContent("Teamwork · Full Review");

    // Dismissing Teamwork removes the entire strip (0px at rest)
    fireEvent.click(screen.getByTestId("composer-teamwork-clear"));
    expect(
      screen.queryByTestId("composer-active-modifiers-strip"),
    ).not.toBeInTheDocument();
  });

  it("coexists cleanly with top-right [×] and [▾] when typing vs empty on mobile", async () => {
    mockMobileViewport(true);
    try {
      render(
        <SessionView
          session={captainSession}
          projects={sampleProjects}
          settings={DEFAULT_SETTINGS}
          onBack={vi.fn()}
        />,
      );

      const textarea = await screen.findByRole("textbox");
      fireEvent.focus(textarea);

      // Empty state: only [▾] in top-right corner actions, no [×]
      const cornerActions = screen.getByTestId("composer-corner-actions");
      expect(
        within(cornerActions).queryByRole("button", { name: "Clear message" }),
      ).not.toBeInTheDocument();
      expect(
        within(cornerActions).getByTestId("composer-collapse-btn"),
      ).toBeEnabled();

      // Typing state: [×] appears immediately left of [▾] in the same corner actions flex sibling
      fireEvent.change(textarea, {
        target: { value: "Coordinate a full PR review on Linux" },
      });
      const clearBtn = within(cornerActions).getByRole("button", {
        name: "Clear message",
      });
      const collapseBtn = within(cornerActions).getByTestId(
        "composer-collapse-btn",
      );
      expect(clearBtn).toBeInTheDocument();
      expect(collapseBtn).toBeDisabled();
      expect(clearBtn.nextElementSibling).toBe(collapseBtn);

      // Clicking Clear empties input and re-enables Collapse without collapsing
      fireEvent.click(clearBtn);
      await waitFor(() => {
        expect(textarea).toHaveValue("");
      });
      expect(
        within(cornerActions).queryByRole("button", { name: "Clear message" }),
      ).not.toBeInTheDocument();
      expect(collapseBtn).toBeEnabled();

      // Clicking Collapse collapses the mobile composer cleanly (e.stopPropagation prevents re-expand)
      fireEvent.click(collapseBtn);
      expect(textarea.closest("form")).toHaveAttribute(
        "data-composer-compact",
        "true",
      );
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("keeps mobile composer expanded and disables collapse while active modifiers (Pinned target or Teamwork) are set, including after blur and send", async () => {
    mockMobileViewport(true);
    try {
      vi.mocked(api.createMessage).mockResolvedValue({
        id: "msg-pinned-1",
        session_id: captainSession.id,
        role: "user",
        content: "Run tests on Linux",
        created_at: "2026-01-01T00:00:00Z",
      });
      vi.mocked(api.sendPrompt).mockResolvedValue(undefined);

      render(
        <SessionView
          session={captainSession}
          projects={sampleProjects}
          settings={DEFAULT_SETTINGS}
          onBack={vi.fn()}
        />,
      );

      const textarea = await screen.findByRole("textbox");
      const form = textarea.closest("form")!;
      fireEvent.focus(textarea);
      expect(form).toHaveAttribute("data-composer-compact", "false");

      // Activate Remote Linux worker with Pinned scope
      fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
      fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));
      fireEvent.click(screen.getByTestId("captain-dispatch-scope-pinned"));
      fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

      // Blur while empty: composer MUST stay expanded so Pinned chip stays visible
      fireEvent.blur(textarea, { relatedTarget: document.body });
      expect(form).toHaveAttribute("data-composer-compact", "false");
      expect(
        screen.getByTestId("captain-dispatch-target-active-chip"),
      ).toHaveTextContent("Linux · Pinned");

      // Collapse button must be disabled with clear modifier tooltip
      const collapseBtn = screen.getByTestId("composer-collapse-btn");
      expect(collapseBtn).toBeDisabled();
      expect(collapseBtn).toHaveAttribute(
        "title",
        "Clear active target or Teamwork to collapse composer",
      );

      // Sending a message with a Pinned target clears text but keeps mobile composer expanded + chip visible
      fireEvent.change(textarea, { target: { value: "Run tests on Linux" } });
      fireEvent.submit(form);
      await waitFor(() => {
        expect(api.sendPrompt).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(textarea).toHaveValue("");
      });
      expect(form).toHaveAttribute("data-composer-compact", "false");
      expect(
        screen.getByTestId("captain-dispatch-target-active-chip"),
      ).toHaveTextContent("Linux · Pinned");

      // Clearing the Pinned target after send lets the composer collapse cleanly since no draft/modifier remains
      fireEvent.click(screen.getByTestId("captain-dispatch-target-clear"));
      expect(form).toHaveAttribute("data-composer-compact", "true");

      // Re-expanding and enabling Teamwork keeps mobile composer expanded on blur and disables collapse
      fireEvent.focus(textarea);
      expect(form).toHaveAttribute("data-composer-compact", "false");
      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.blur(textarea, { relatedTarget: document.body });
      expect(form).toHaveAttribute("data-composer-compact", "false");
      expect(
        screen.getByTestId("composer-teamwork-active-chip"),
      ).toBeInTheDocument();
      expect(screen.getByTestId("composer-collapse-btn")).toBeDisabled();

      // Clearing Teamwork re-enables collapse and clicking it collapses cleanly
      fireEvent.click(screen.getByTestId("composer-teamwork-clear"));
      const enabledCollapse = screen.getByTestId("composer-collapse-btn");
      expect(enabledCollapse).toBeEnabled();
      fireEvent.click(enabledCollapse);
      expect(form).toHaveAttribute("data-composer-compact", "true");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("preserves w-auto on VoiceInputButton downloading progress pill inside SessionComposer", async () => {
    let voiceProgressHandler:
      | ((event: { payload: { status: string; percent: number } }) => void)
      | undefined;
    vi.mocked(listen).mockImplementation(async (eventName, cb) => {
      if (eventName === "voice-model-progress") {
        voiceProgressHandler = cb as (event: {
          payload: { status: string; percent: number };
        }) => void;
      }
      return () => {};
    });
    vi.mocked(api.getVoiceStatus).mockResolvedValue({
      modelId: "parakeet-tdt",
      modelName: "Parakeet",
      installed: false,
      loaded: false,
      downloading: false,
      downloadedBytes: 0,
      totalBytes: 1000,
      sizeOnDiskBytes: 0,
      modelDir: "/tmp/parakeet",
    });
    vi.mocked(api.downloadVoiceModel).mockImplementation(
      () => new Promise(() => {}),
    );

    const textareaRef = createRef<HTMLTextAreaElement>();
    const voiceInputRef = createRef<VoiceInputHandle>();

    render(
      <SessionComposer
        textareaRef={textareaRef}
        input=""
        placeholder="Type a message..."
        onInputChange={vi.fn()}
        onCursorChange={vi.fn()}
        onKeyDown={vi.fn()}
        onClearInput={vi.fn()}
        onSubmit={vi.fn()}
        attachments={[]}
        onAttachFiles={vi.fn()}
        onRemoveAttachment={vi.fn()}
        voiceSupported={true}
        voiceSessionId="s-voice"
        voiceInputRef={voiceInputRef}
        voiceState={{
          phase: "idle",
          levels: [],
          durationMs: 0,
          downloadPercent: 0,
          committedText: "",
          tentativeText: "",
          streaming: false,
        }}
        onVoiceTranscript={vi.fn()}
        onVoiceNotice={vi.fn()}
        onVoiceStateChange={vi.fn()}
        modelPickerProps={{
          agents: sampleAgents,
          selectedAgentId: "agent-claude",
          configOptions: [],
          open: false,
          onOpenChange: vi.fn(),
          onSelectAgent: vi.fn(),
          onChangeConfigOption: vi.fn(),
          onManageAgents: vi.fn(),
        }}
      />,
    );

    const micBtn = screen.getByRole("button", { name: "Voice input" });
    expect(micBtn.className).toContain("h-7");
    expect(micBtn.className).toContain("w-7");

    fireEvent.click(micBtn);

    const pill = await screen.findByTestId("voice-download-pill");
    act(() => {
      voiceProgressHandler?.({
        payload: { status: "downloading", percent: 42 },
      });
    });

    expect(pill).toHaveTextContent("Model 42%");
    expect(pill.className).toContain("h-7");
    expect(pill.className).toContain("w-auto");
    expect(pill.className).not.toContain("w-7");
  });

  it("renders regular non-Captain sessions with Attach, MCP, Teamwork (no Server icon), no phantom desktop corner actions, and floating Teamwork chip", async () => {
    mockMobileViewport(false);
    try {
      render(
        <SessionView
          session={standardSession}
          projects={sampleProjects}
          settings={{ ...DEFAULT_SETTINGS, uiMode: "advanced" }}
          onBack={vi.fn()}
        />,
      );

      const textarea = await screen.findByRole("textbox");

      // No phantom empty corner-actions wrapper on desktop when input is empty
      expect(
        screen.queryByTestId("composer-corner-actions"),
      ).not.toBeInTheDocument();

      // Single bottom row has Attach, MCP, Teamwork, and NO Captain Server icon
      const toolbar = screen.getByTestId("composer-bottom-toolbar");
      expect(toolbar.className).toContain("flex-nowrap");

      // Model picker sits in the right cluster, chevron-free, ahead of voice + send
      const rightCluster = within(toolbar).getByTestId(
        "composer-toolbar-right",
      );
      const modelCluster = within(rightCluster).getByTestId(
        "composer-model-cluster",
      );
      const pickerTrigger = within(modelCluster).getByTestId(
        "unified-model-picker-trigger",
      );
      expect(rightCluster.firstElementChild).toBe(modelCluster);
      expect(pickerTrigger.querySelector("svg.lucide-chevron-down")).toBeNull();

      const voiceBtn = within(rightCluster).getByRole("button", {
        name: "Voice input",
      });
      const sendBtn = within(rightCluster).getByRole("button", {
        name: "Send",
      });
      expect(
        pickerTrigger.compareDocumentPosition(voiceBtn) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(
        voiceBtn.compareDocumentPosition(sendBtn) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(rightCluster.lastElementChild).toContainElement(sendBtn);
      expect(
        within(toolbar).getByRole("button", { name: "Attach files" }),
      ).toBeInTheDocument();
      expect(
        within(toolbar).getByRole("button", { name: "Session MCP servers" }),
      ).toBeInTheDocument();
      const teamworkBtn = within(toolbar).getByTestId(
        "teamwork-composer-trigger",
      );
      expect(teamworkBtn).toHaveAttribute("data-active", "false");
      expect(
        within(toolbar).queryByTestId("captain-dispatch-target-trigger"),
      ).not.toBeInTheDocument();

      // Toggling Teamwork reveals the floating violet chip above textarea
      fireEvent.click(teamworkBtn);
      const strip = screen.getByTestId("composer-active-modifiers-strip");
      expect(
        within(strip).getByTestId("composer-teamwork-active-chip"),
      ).toHaveTextContent("Teamwork · Auto");

      fireEvent.click(screen.getByTestId("composer-teamwork-chip-edit"));
      const menu = screen.getByRole("menu", { name: "Team preset menu" });
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /Full Review/i }),
      );
      expect(
        screen.getByTestId("composer-teamwork-active-chip"),
      ).toHaveTextContent("Teamwork · Full Review");

      fireEvent.click(screen.getByTestId("composer-teamwork-clear"));
      expect(
        screen.queryByTestId("composer-active-modifiers-strip"),
      ).not.toBeInTheDocument();

      // Typing on desktop reveals composer-corner-actions with Clear button
      fireEvent.change(textarea, { target: { value: "Hello regular session" } });
      expect(screen.getByTestId("composer-corner-actions")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Clear message" }),
      ).toBeInTheDocument();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("re-exports WorkflowActiveChip from SessionComposer", () => {
    expect(typeof WorkflowActiveChip).toBe("function");
  });

  it("renders WorkflowActiveChip beside cyan CaptainDispatchTargetChip, enforces mutual exclusivity with TeamworkActiveChip, and maintains 0px rest state", async () => {
    vi.mocked(api.listWorkflows).mockResolvedValue(sampleWorkflows);

    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const serverBtn = await screen.findByTestId(
      "captain-dispatch-target-trigger",
    );
    const orchBtn = screen.getByTestId("teamwork-composer-trigger");

    // 0px rest state before any workflow or modifier is selected
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalled();
    });
    expect(
      screen.queryByTestId("composer-active-modifiers-strip"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("workflow-launch-bar")).not.toBeInTheDocument();

    // Pick workflow from unified orchestration picker
    fireEvent.click(orchBtn);
    const wfOption = await screen.findByTestId("workflow-option-feature-ship");
    fireEvent.click(wfOption);

    // Emerald/indigo WorkflowActiveChip + WorkflowLaunchBar appear; Teamwork chip does not
    const strip = screen.getByTestId("composer-active-modifiers-strip");
    const wfChip = within(strip).getByTestId("composer-workflow-active-chip");
    expect(wfChip).toHaveTextContent("Feature Ship · 6 stages");
    expect(
      within(strip).queryByTestId("composer-teamwork-active-chip"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("workflow-launch-bar")).toBeInTheDocument();
    expect(orchBtn).toHaveAttribute("data-orchestration-mode", "workflow");
    expect(screen.getByTestId("workflow-active-dot")).toBeInTheDocument();

    // Activate Remote Linux worker simultaneously -> both chips coexist cleanly
    fireEvent.click(serverBtn);
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    expect(
      within(strip).getByTestId("composer-workflow-active-chip"),
    ).toHaveTextContent("Feature Ship · 6 stages");
    expect(
      within(strip).getByTestId("captain-dispatch-target-active-chip"),
    ).toHaveTextContent("Linux · Next only");

    // Clearing Worker Target preserves Workflow chip and launch bar
    fireEvent.click(screen.getByTestId("captain-dispatch-target-clear"));
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByTestId("composer-workflow-active-chip"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("workflow-launch-bar")).toBeInTheDocument();

    // Switching to Auto Team clears Workflow chip & launch bar (mutual exclusivity)
    fireEvent.click(screen.getByTestId("composer-workflow-chip-edit"));
    fireEvent.click(screen.getByTestId("orchestration-tab-auto"));
    fireEvent.click(screen.getByTestId("orchestration-auto-action"));

    expect(
      screen.queryByTestId("composer-workflow-active-chip"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("workflow-launch-bar")).not.toBeInTheDocument();
    expect(
      screen.getByTestId("composer-teamwork-active-chip"),
    ).toHaveTextContent("Teamwork · Auto");

    // Clearing Teamwork returns to 0px rest state
    fireEvent.click(screen.getByTestId("composer-teamwork-clear"));
    expect(
      screen.queryByTestId("composer-active-modifiers-strip"),
    ).not.toBeInTheDocument();
  });

  it("disables mobile auto-collapse while a workflow is selected and re-enables collapse once cleared", async () => {
    mockMobileViewport(true);
    vi.mocked(api.listWorkflows).mockResolvedValue(sampleWorkflows);
    try {
      render(
        <SessionView
          session={captainSession}
          projects={sampleProjects}
          settings={DEFAULT_SETTINGS}
          onBack={vi.fn()}
        />,
      );

      const textarea = await screen.findByRole("textbox");
      const form = textarea.closest("form")!;
      fireEvent.focus(textarea);
      expect(form).toHaveAttribute("data-composer-compact", "false");

      await waitFor(() => {
        expect(api.listWorkflows).toHaveBeenCalled();
      });

      // Open mobile orchestration sheet and select workflow
      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      const wfOption = await screen.findByTestId("workflow-option-feature-ship");
      fireEvent.click(wfOption);

      // Compact mobile workflow chip + mobile launch bar appear
      const wfChip = screen.getByTestId("composer-workflow-active-chip");
      expect(wfChip).toHaveTextContent("Feature Ship");
      expect(wfChip).not.toHaveTextContent("6");
      expect(screen.getByTestId("workflow-launch-bar")).toHaveAttribute(
        "data-mobile",
        "true",
      );

      // Blur empty textarea: composer MUST stay expanded and collapse button MUST stay disabled
      fireEvent.blur(textarea, { relatedTarget: document.body });
      expect(form).toHaveAttribute("data-composer-compact", "false");
      expect(screen.getByTestId("composer-collapse-btn")).toBeDisabled();

      // Clearing workflow removes strip and re-enables collapse button
      fireEvent.click(screen.getByTestId("composer-workflow-clear"));
      expect(
        screen.queryByTestId("composer-active-modifiers-strip"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("workflow-launch-bar"),
      ).not.toBeInTheDocument();

      const collapseBtn = screen.getByTestId("composer-collapse-btn");
      expect(collapseBtn).toBeEnabled();
      fireEvent.click(collapseBtn);
      expect(form).toHaveAttribute("data-composer-compact", "true");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("coexists CaptainProjectTargetChip beside CaptainDispatchTargetChip and WorkflowActiveChip with zero nested buttons and independent clear", async () => {
    vi.mocked(api.listWorkflows).mockResolvedValue(sampleWorkflows);

    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalled();
    });

    // 1. Target Helix via /p
    fireEvent.change(textarea, { target: { value: "/p hel" } });
    fireEvent.click(
      await screen.findByTestId("slash-project-option-proj-helix"),
    );

    // 2. Activate Remote Linux worker
    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    // 3. Attach Feature Ship workflow
    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("workflow-option-feature-ship"));

    // All three chips coexist cleanly in the wrapping strip with zero nested <button> elements
    const strip = screen.getByTestId("composer-active-modifiers-strip");
    expect(strip.className).toContain("flex-wrap");
    expect(strip.className).toContain("max-w-full");

    const projectChip = within(strip).getByTestId("captain-project-target-chip");
    const dispatchChip = within(strip).getByTestId(
      "captain-dispatch-target-active-chip",
    );
    const workflowChip = within(strip).getByTestId(
      "composer-workflow-active-chip",
    );

    expect(projectChip).toHaveTextContent("Helix · Next only");
    expect(dispatchChip).toHaveTextContent("Linux · Next only");
    expect(workflowChip).toHaveTextContent("Feature Ship · 6 stages");
    expect(projectChip.querySelector("button button")).toBeNull();

    // Toggling persistence on project chip syncs to Pinned across chips
    fireEvent.click(screen.getByTestId("captain-project-target-scope-toggle"));
    expect(projectChip).toHaveTextContent("Helix · Pinned");
    expect(dispatchChip).toHaveTextContent("Linux · Pinned");

    // Clearing worker target keeps project chip + workflow chip intact
    fireEvent.click(screen.getByTestId("captain-dispatch-target-clear"));
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();
    expect(
      within(strip).getByTestId("captain-project-target-chip"),
    ).toHaveTextContent("Helix · Pinned");
    expect(
      within(strip).getByTestId("composer-workflow-active-chip"),
    ).toBeInTheDocument();

    // Clearing project chip keeps workflow chip intact
    fireEvent.click(screen.getByTestId("captain-project-target-clear"));
    expect(
      screen.queryByTestId("captain-project-target-chip"),
    ).not.toBeInTheDocument();
    expect(
      within(strip).getByTestId("composer-workflow-active-chip"),
    ).toBeInTheDocument();
  });

  it("keeps mobile compact composer expanded while a target project chip is active", async () => {
    mockMobileViewport(true);
    try {
      render(
        <SessionView
          session={captainSession}
          projects={sampleProjects}
          settings={DEFAULT_SETTINGS}
          onBack={vi.fn()}
        />,
      );

      const textarea = await screen.findByRole("textbox");
      const form = textarea.closest("form")!;
      fireEvent.focus(textarea);
      expect(form).toHaveAttribute("data-composer-compact", "false");

      fireEvent.change(textarea, { target: { value: "/p hel" } });
      fireEvent.click(
        await screen.findByTestId("slash-project-option-proj-helix"),
      );

      fireEvent.blur(textarea, { relatedTarget: document.body });
      expect(form).toHaveAttribute("data-composer-compact", "false");
      expect(screen.getByTestId("captain-project-target-chip")).toBeInTheDocument();
      expect(screen.getByTestId("composer-collapse-btn")).toBeDisabled();

      fireEvent.click(screen.getByTestId("captain-project-target-clear"));
      expect(
        screen.queryByTestId("composer-active-modifiers-strip"),
      ).not.toBeInTheDocument();
      const collapseBtn = screen.getByTestId("composer-collapse-btn");
      expect(collapseBtn).toBeEnabled();
      fireEvent.click(collapseBtn);
      expect(form).toHaveAttribute("data-composer-compact", "true");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});
