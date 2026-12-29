import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import { DEFAULT_SETTINGS } from "../settings";
import * as api from "../api";
import type {
  AgentConnection,
  Project,
  Session,
  TeamPreset,
  WorkerNode,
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
    expect(chip.className).toContain("border-cyan-500/40");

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

  it("renders violet floating Teamwork chip with click-to-edit popover, click-× disable, and active Users icon + dot", async () => {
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

    // Floating strip and violet chip appear
    const strip = screen.getByTestId("composer-active-modifiers-strip");
    const teamChip = within(strip).getByTestId("composer-teamwork-active-chip");
    expect(teamChip).toHaveTextContent("Teamwork · Auto");
    expect(teamChip.className).toContain("border-violet-500/40");

    // Users icon stays icon-only, highlighted violet with corner dot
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
});
