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
  };
});

const projectSession: Session = {
  id: "sess-wf-1",
  project_id: "proj-helix",
  title: "Workflow Wiring Test",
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

const featureShipWorkflow: WorkflowSummary = {
  workflowId: "repo:feature-ship",
  slug: "feature-ship",
  name: "Feature Ship Pipeline",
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
  team: { preset: "preset-default" },
  stages: [
    { id: "spec", name: "Spec", stepCount: 1, stepKinds: ["agent"] },
    { id: "gate", name: "Gate", stepCount: 1, stepKinds: ["human_gate"] },
    { id: "impl", name: "Impl", stepCount: 2, stepKinds: ["agent"] },
  ],
  inputs: {
    issue: {
      type: "string",
      label: "issue",
      placeholder: "#364 or URL",
      default: "#364",
      required: true,
    },
    branch: {
      type: "enum",
      label: "branch",
      default: "main",
      required: true,
      values: ["main", "release/v0.2", "develop"],
    },
    gate: {
      type: "enum",
      label: "gate",
      default: "Before PR",
      required: false,
      values: ["Before PR", "After Spec", "None"],
    },
    max_passes: {
      type: "number",
      label: "passes",
      default: 3,
      required: false,
    },
    include_ui: {
      type: "boolean",
      label: "UI Changes",
      default: true,
      required: false,
    },
    goal: {
      type: "text",
      label: "Feature Requirements",
      placeholder: "Describe the feature to ship...",
      required: true,
      primary: true,
    },
  },
};

const prReviewWorkflow: WorkflowSummary = {
  workflowId: "repo:pr-review-fix",
  slug: "pr-review-fix",
  name: "PR Review & Fix Loop",
  description: "Diff -> Parallel Review -> Fix Loop -> Push",
  category: "review",
  version: 1,
  mode: "strict",
  sourceKind: "repo",
  format: "yaml",
  isReadOnly: false,
  hasUncommittedChanges: false,
  stageCount: 4,
  stepCount: 5,
  agentCount: 3,
  checkCount: 1,
  gateCount: 0,
  loopCount: 1,
  valid: true,
  stages: [
    { id: "diff", name: "Diff", stepCount: 1, stepKinds: ["agent"] },
    { id: "review", name: "Review", stepCount: 3, stepKinds: ["agent"] },
    { id: "push", name: "Push", stepCount: 1, stepKinds: ["agent"] },
  ],
  inputs: {
    pr_number: {
      type: "string",
      label: "PR Number",
      placeholder: "#412",
      required: true,
    },
    goal: {
      type: "text",
      label: "Focus Areas",
      placeholder: "Optional focus areas...",
      required: true,
      primary: true,
    },
  },
};

const releaseCutWorkflow: WorkflowSummary = {
  workflowId: "workspace:release-cut",
  slug: "release-cut",
  name: "Release Cut & Smoke Test",
  description: "Changelog -> 3-OS Build -> Go/No-Go Gate -> Tag",
  category: "release",
  version: 1,
  mode: "strict",
  sourceKind: "workspace",
  format: "yaml",
  isReadOnly: false,
  hasUncommittedChanges: false,
  stageCount: 4,
  stepCount: 5,
  agentCount: 2,
  checkCount: 2,
  gateCount: 1,
  loopCount: 0,
  valid: true,
  inputs: {
    version: {
      type: "string",
      label: "version",
      default: "v0.4.0",
      required: true,
    },
  },
};

describe("SessionView Workflow Wiring (/wf autocomplete, params & startWorkflowRun)", () => {
  beforeEach(() => {
    resetSessionViewMocks(api, listen);
    vi.mocked(api.listAgentConnections).mockResolvedValue(sampleAgents);
    vi.mocked(api.listWorkerNodes).mockResolvedValue(sampleWorkers);
    vi.mocked(api.listTeamPresets).mockResolvedValue(samplePresets);
    vi.mocked(api.listWorkflows).mockResolvedValue([
      featureShipWorkflow,
      prReviewWorkflow,
      releaseCutWorkflow,
    ]);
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

  it("opens live workflow autocomplete from / menu and /wf typing, supporting keyboard ArrowDown+Enter and click selection", async () => {
    render(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });

    // Step 1: Typing "/" shows /wf in top-level Slash Commands; clicking it opens live workflow autocomplete
    fireEvent.change(textarea, { target: { value: "/", selectionStart: 1 } });
    const slashListbox = await screen.findByRole("listbox", {
      name: "Slash commands",
    });
    const wfCmdOption = within(slashListbox)
      .getAllByRole("option")
      .find((opt) => opt.textContent?.startsWith("/wfHelix") || /^\/wf\b/.test(opt.textContent ?? ""));
    expect(wfCmdOption).toBeDefined();
    fireEvent.click(wfCmdOption!);

    expect(textarea).toHaveValue("/wf ");
    const wfListbox = await screen.findByTestId("slash-workflow-picker");
    expect(
      within(wfListbox).getByTestId("slash-workflow-option-feature-ship"),
    ).toBeInTheDocument();
    expect(
      within(wfListbox).getByTestId("slash-workflow-option-pr-review-fix"),
    ).toBeInTheDocument();

    // Step 2: Keyboard ArrowDown + Enter selects 2nd workflow (PR Review & Fix Loop) and strips "/wf "
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(
      within(wfListbox).getByTestId("slash-workflow-option-pr-review-fix"),
    ).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(textarea).toHaveValue("");
    expect(
      screen.getByTestId("composer-workflow-active-chip"),
    ).toHaveTextContent("PR Review & Fix Loop · 4 stages");
    expect(textarea).toHaveAttribute("placeholder", "Optional focus areas...");
    expect(
      screen.getByTestId("composer-workflow-launch-btn"),
    ).toHaveTextContent("Launch");

    // Step 3: Typing "/wf feat" filters workflows and click selection switches cleanly
    fireEvent.change(textarea, {
      target: { value: "/wf feat", selectionStart: 8 },
    });
    const filteredListbox = await screen.findByTestId("slash-workflow-picker");
    expect(
      within(filteredListbox).getByTestId("slash-workflow-option-feature-ship"),
    ).toBeInTheDocument();
    expect(
      within(filteredListbox).queryByTestId(
        "slash-workflow-option-pr-review-fix",
      ),
    ).not.toBeInTheDocument();

    // Escape dismisses popover cleanly
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByTestId("slash-workflow-picker")).not.toBeInTheDocument();

    // Re-trigger and click to attach
    fireEvent.change(textarea, {
      target: { value: "/wf feature", selectionStart: 11 },
    });
    fireEvent.click(
      await screen.findByTestId("slash-workflow-option-feature-ship"),
    );
    expect(textarea).toHaveValue("");
    expect(
      screen.getByTestId("composer-workflow-active-chip"),
    ).toHaveTextContent("Feature Ship Pipeline · 6 stages");
    expect(textarea).toHaveAttribute(
      "placeholder",
      "Describe the feature to ship...",
    );
  });

  it("blocks invalid workflow submission, highlights missing fields, and focuses first missing secondary or primary input", async () => {
    render(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });

    // Attach PR Review & Fix Loop (has required empty `pr_number` and required primary `goal`)
    fireEvent.change(textarea, {
      target: { value: "/wf review", selectionStart: 10 },
    });
    fireEvent.click(
      await screen.findByTestId("slash-workflow-option-pr-review-fix"),
    );

    const launchBtn = screen.getByTestId("composer-workflow-launch-btn");
    expect(launchBtn).toBeEnabled();

    // Submit with missing `pr_number`: blocked, pill flagged missing, input focused
    fireEvent.click(launchBtn);
    expect(api.startWorkflowRun).not.toHaveBeenCalled();
    expect(screen.getByTestId("workflow-param-pill-pr_number")).toHaveAttribute(
      "data-missing",
      "true",
    );
    expect(document.activeElement).toBe(
      screen.getByTestId("workflow-param-input-pr_number"),
    );

    // Fill `pr_number`, leave primary textarea empty -> blocked & focuses textarea
    fireEvent.change(screen.getByTestId("workflow-param-input-pr_number"), {
      target: { value: "#412" },
    });
    expect(screen.getByTestId("workflow-param-pill-pr_number")).toHaveAttribute(
      "data-missing",
      "false",
    );

    fireEvent.click(launchBtn);
    expect(api.startWorkflowRun).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(textarea);

    // Fill primary textarea -> launch succeeds
    fireEvent.change(textarea, {
      target: { value: "Verify auth edge cases and race conditions" },
    });
    fireEvent.click(launchBtn);

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
    expect(api.startWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-wf-1",
        workflowId: "repo:pr-review-fix",
        projectId: "proj-helix",
        goalOverride: null,
        inputs: {
          pr_number: "#412",
          goal: "Verify auth edge cases and race conditions",
        },
      }),
    );
  });

  it("dispatches startWorkflowRun with typed launch parameters, primary textarea binding, team preset override, and Captain worker node override", async () => {
    vi.mocked(api.startWorkflowRun).mockResolvedValue({
      id: "run-wf-ship-1",
      session_id: "sess-wf-1",
      preset_id: "preset-full-review",
      goal_prompt: "Ship unified orchestration composer",
      status: "running",
      config_json: "{}",
      error: null,
      created_at: "2026-12-29T12:00:00Z",
      updated_at: "2026-12-29T12:00:00Z",
    });

    render(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });

    // Pick Feature Ship Pipeline via unified orchestration picker
    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(
      await screen.findByTestId("workflow-option-feature-ship"),
    );

    // Edit typed params: issue string, passes number, include_ui boolean, and Team preset override
    fireEvent.change(screen.getByTestId("workflow-param-input-issue"), {
      target: { value: "#370" },
    });
    fireEvent.change(screen.getByTestId("workflow-param-input-max_passes"), {
      target: { value: "5" },
    });
    fireEvent.click(screen.getByTestId("workflow-param-toggle-include_ui"));

    // Select Team preset override via SearchableConfigSelect
    fireEvent.click(screen.getByTestId("workflow-param-preset-override"));
    fireEvent.click(await screen.findByRole("option", { name: /Full Review/i }));

    // Select Remote Linux worker via Captain Dispatch Target
    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-tab-remote"));
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    // Type primary prompt in textarea and submit
    fireEvent.change(textarea, {
      target: { value: "Ship unified orchestration composer" },
    });
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
    expect(api.startWorkflowRun).toHaveBeenCalledWith({
      sessionId: "sess-wf-1",
      workflowId: "repo:feature-ship",
      projectId: "proj-helix",
      presetId: "preset-full-review",
      workerNodeId: "worker-linux",
      goalOverride: null,
      agentConnectionId: "agent-claude",
      configOptions: {
        model: "gemini-4-neon",
        thought_level: "high",
      },
      inputs: {
        issue: "#370",
        branch: "main",
        gate: "Before PR",
        max_passes: 5,
        include_ui: false,
        goal: "Ship unified orchestration composer",
      },
    });

    // Draft, workflow chip, launch bar, and one-shot dispatch target reset cleanly
    await waitFor(() => {
      expect(textarea).toHaveValue("");
    });
    expect(
      screen.queryByTestId("composer-workflow-active-chip"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("workflow-launch-bar")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("captain-dispatch-target-active-chip"),
    ).not.toBeInTheDocument();
  });

  it("allows launching a workflow without a primary input when textarea is empty, and maps optional textarea text to goalOverride", async () => {
    render(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });

    // Launch with empty textarea (version default is already populated)
    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("workflow-option-release-cut"));
    expect(textarea).toHaveValue("");

    const launchBtn = screen.getByTestId("composer-workflow-launch-btn");
    expect(launchBtn).toBeEnabled();
    fireEvent.click(launchBtn);

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
    expect(api.startWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "workspace:release-cut",
        goalOverride: null,
        inputs: { version: "v0.4.0" },
      }),
    );

    // Re-select and provide optional textarea instructions -> mapped to goalOverride
    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("workflow-option-release-cut"));
    fireEvent.change(textarea, {
      target: { value: "Skip macOS notarization for smoke test" },
    });
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(2);
    });
    expect(api.startWorkflowRun).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workflowId: "workspace:release-cut",
        goalOverride: "Skip macOS notarization for smoke test",
        inputs: { version: "v0.4.0" },
      }),
    );
  });
});
