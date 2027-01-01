import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { listen } from "@tauri-apps/api/event";
import SessionView from "./SessionView";
import {
  BrowserHistoryProvider,
  type BrowserHistoryController,
} from "../hooks/useBrowserNavigationHistory";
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
    createSession: vi.fn(),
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
  projectId: "proj-helix",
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
  projectId: "proj-helix",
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
    vi.mocked(api.createSession).mockReset();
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
      within(wfListbox).getByTestId("slash-workflow-option-feature-ship"),
    ).not.toHaveAttribute("title");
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

  it("shows the /wf scroll cue only while more workflow rows are below", async () => {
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

    fireEvent.change(textarea, { target: { value: "/wf ", selectionStart: 4 } });
    const wfListbox = await screen.findByTestId("slash-workflow-picker");
    expect(
      screen.queryByTestId("slash-workflow-scroll-cue"),
    ).not.toBeInTheDocument();

    Object.defineProperty(wfListbox, "scrollHeight", {
      configurable: true,
      value: 420,
    });
    Object.defineProperty(wfListbox, "clientHeight", {
      configurable: true,
      value: 248,
    });
    Object.defineProperty(wfListbox, "scrollTop", {
      configurable: true,
      writable: true,
      value: 0,
    });
    fireEvent.scroll(wfListbox);
    expect(
      await screen.findByTestId("slash-workflow-scroll-cue"),
    ).toHaveTextContent("More workflows below");

    wfListbox.scrollTop = 172;
    fireEvent.scroll(wfListbox);
    await waitFor(() => {
      expect(
        screen.queryByTestId("slash-workflow-scroll-cue"),
      ).not.toBeInTheDocument();
    });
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
        workingDir: "C:/dev/helix-acp",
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

    // Edit typed params: issue string is visible; overflow options live in More options.
    fireEvent.change(screen.getByTestId("workflow-param-input-issue"), {
      target: { value: "#370" },
    });
    fireEvent.click(screen.getByTestId("workflow-more-options-btn"));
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
      workingDir: "C:/dev/helix-acp",
      presetId: "preset-full-review",
      workerNodeId: "worker-linux",
      goalOverride: null,
      // Ambient session agent/model must NOT leak into RunDefaults.
      agentConnectionId: null,
      configOptions: null,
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
        projectId: "proj-helix",
        workingDir: "C:/dev/helix-acp",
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
        projectId: "proj-helix",
        workingDir: "C:/dev/helix-acp",
        goalOverride: "Skip macOS notarization for smoke test",
        inputs: { version: "v0.4.0" },
      }),
    );
  });

  it("forwards Captain Dispatch Target overrides to startWorkflowRun in Workspace Captain and does not reload workflows on project change", async () => {
    const secondAgent: AgentConnection = {
      id: "agent-codex",
      name: "Codex CLI",
      transport: "stdio",
      config: "{}",
      is_default: false,
      default_config_options: "{}",
      created_at: "2026-01-01T00:00:00Z",
    };
    const workspaceCaptainWithWorker: Session = {
      ...projectSession,
      id: "sess-cap-override",
      project_id: null,
      worker_node_id: "worker-linux",
    };

    vi.mocked(api.listAgentConnections).mockResolvedValue([
      ...sampleAgents,
      secondAgent,
    ]);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([
      {
        id: "model",
        name: "Model",
        type: "select",
        category: "model",
        currentValue: "gpt-5.4",
        options: [
          { value: "gpt-5.4", name: "GPT-5.4" },
          { value: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
        ],
      },
      {
        id: "sandbox",
        name: "Sandbox",
        type: "select",
        category: "other",
        currentValue: "read-only",
        options: [
          { value: "read-only", name: "Read Only" },
          { value: "workspace-write", name: "Workspace Write" },
        ],
      },
    ]);
    vi.mocked(api.listWorkflows).mockImplementation(async (projId, options) => {
      if (options?.allProjects) {
        return [featureShipWorkflow, releaseCutWorkflow];
      }
      return projId === "proj-helix"
        ? [featureShipWorkflow]
        : [releaseCutWorkflow];
    });

    render(
      <SessionView
        session={workspaceCaptainWithWorker}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith(null, {
        allProjects: true,
      });
    });

    // Configure Captain Dispatch Target: select project "Helix", Local destination (clearing worker-linux),
    // switch agent to Codex CLI, and set custom config option + model override
    fireEvent.click(screen.getByTestId("captain-dispatch-target-trigger"));
    fireEvent.click(screen.getByTestId("captain-dispatch-project-select"));
    fireEvent.click(await screen.findByRole("option", { name: /Helix/i }));

    fireEvent.click(screen.getByTestId("captain-dispatch-tab-local"));
    fireEvent.click(
      await screen.findByRole("button", { name: /Codex CLI/i }),
    );
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith(
        "agent-codex",
        "C:/dev/helix-acp",
      );
    });

    // Select model & custom config option inside embedded UnifiedModelPicker
    const dispatchPopover = screen.getByTestId("captain-dispatch-target-popover");
    fireEvent.click(
      await within(dispatchPopover).findByRole("button", { name: /^GPT-5\.4 Mini$/i }),
    );
    fireEvent.click(
      await within(dispatchPopover).findByRole("button", {
        name: /^Workspace Write$/i,
      }),
    );
    fireEvent.click(screen.getByTestId("captain-dispatch-done-btn"));

    // Changing the Dispatch Target project does not reload or narrow the workflow list.
    expect(api.listWorkflows).toHaveBeenCalledTimes(1);
    expect(api.listWorkflows).not.toHaveBeenCalledWith("proj-helix");

    // Pick Feature Ship Pipeline from the all-projects list and launch
    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(
      await screen.findByTestId("workflow-option-feature-ship"),
    );
    fireEvent.change(textarea, {
      target: { value: "Run locally on Helix with Codex overrides" },
    });
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
    expect(api.startWorkflowRun).toHaveBeenCalledWith({
      sessionId: "sess-cap-override",
      workflowId: "repo:feature-ship",
      projectId: "proj-helix",
      workingDir: "C:/dev/helix-acp",
      // `team.preset` from the YAML is resolved via workflowPresetOverrideId
      // only; explicit dispatch selections form RunDefaults.
      presetId: null,
      workerNodeId: null,
      goalOverride: null,
      agentConnectionId: "agent-codex",
      configOptions: {
        model: "gpt-5.4-mini",
        sandbox: "workspace-write",
      },
      inputs: {
        issue: "#364",
        branch: "main",
        gate: "Before PR",
        max_passes: 3,
        include_ui: true,
        goal: "Run locally on Helix with Codex overrides",
      },
    });
  });

  it("launches a workflow from a Captain session in a spawned child workstream session", async () => {
    const captainSession: Session = {
      ...projectSession,
      id: "sess-cap-wf-child",
      session_kind: "captain",
    };
    const childSession: Session = {
      ...projectSession,
      id: "child-wf-1",
      project_id: "proj-helix",
      parent_session_id: captainSession.id,
      session_kind: "standard",
      title: "Feature Ship Pipeline: Ship the workflow in a child workstr…",
    };
    const onOpenSession = vi.fn();
    vi.mocked(api.createSession).mockResolvedValue(childSession);

    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onOpenSession={onOpenSession}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(
      await screen.findByTestId("workflow-option-feature-ship"),
    );
    fireEvent.change(screen.getByTestId("workflow-param-input-issue"), {
      target: { value: "#370" },
    });
    fireEvent.change(textarea, {
      target: { value: "Ship the workflow in a child workstream" },
    });
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
      expect(onOpenSession).toHaveBeenCalledWith("child-wf-1");
    });
    expect(api.getTeamworkRunSnapshot).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("tablist", { name: "Session views" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("teamwork-goal-prompt")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Ship the workflow in a child workstream"),
    ).not.toBeInTheDocument();
    expect(api.createSession).toHaveBeenCalledWith(
      "proj-helix",
      "Feature Ship Pipeline: Ship the workflow in a child workstr…",
      undefined,
      undefined,
      undefined,
      "sess-cap-wf-child",
    );
    expect(api.startWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "child-wf-1",
        workflowId: "repo:feature-ship",
        projectId: "proj-helix",
        workingDir: "C:/dev/helix-acp",
        presetId: null,
        workerNodeId: null,
        goalOverride: null,
        agentConnectionId: null,
        configOptions: null,
        inputs: expect.objectContaining({
          issue: "#370",
          goal: "Ship the workflow in a child workstream",
        }),
      }),
    );
  });

  it("falls back to the generic Workflow title when a captain launches a workflow with no primary or inputs", async () => {
    const captainSession: Session = {
      ...projectSession,
      id: "sess-cap-wf-empty",
      session_kind: "captain",
    };
    const emptyWorkflow: WorkflowSummary = {
      ...featureShipWorkflow,
      workflowId: "repo:empty-flow",
      slug: "empty-flow",
      name: "Empty Flow",
      inputs: {},
    };
    vi.mocked(api.listWorkflows).mockResolvedValue([emptyWorkflow]);
    const childSession: Session = {
      ...projectSession,
      id: "child-wf-empty",
      project_id: "proj-helix",
      parent_session_id: captainSession.id,
      session_kind: "standard",
      title: "Workflow: Empty Flow",
    };
    const onOpenSession = vi.fn();
    vi.mocked(api.createSession).mockResolvedValue(childSession);

    render(
      <SessionView
        session={captainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onOpenSession={onOpenSession}
      />,
    );

    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });
    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("workflow-option-empty-flow"));
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
      expect(onOpenSession).toHaveBeenCalledWith("child-wf-empty");
    });
    expect(api.createSession).toHaveBeenCalledWith(
      "proj-helix",
      "Workflow: Empty Flow",
      undefined,
      undefined,
      undefined,
      "sess-cap-wf-empty",
    );
    expect(api.startWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "child-wf-empty",
        workflowId: "repo:empty-flow",
        projectId: "proj-helix",
        goalOverride: null,
        inputs: {},
      }),
    );
  });

  it("preserves draft, workflow selection, and input values while surfacing an error when startWorkflowRun fails", async () => {
    vi.mocked(api.startWorkflowRun).mockRejectedValueOnce(
      new Error("Workflow compile failed: missing role mapping"),
    );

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

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("workflow-option-feature-ship"));

    const issueInput = screen.getByTestId("workflow-param-input-issue");
    fireEvent.change(issueInput, { target: { value: "#999" } });
    fireEvent.change(textarea, {
      target: { value: "Keep this draft intact on error" },
    });

    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(/Workflow compile failed: missing role mapping/i),
    ).toBeInTheDocument();

    // Draft, active workflow chip, and edited input values remain preserved
    expect(textarea).toHaveValue("Keep this draft intact on error");
    expect(
      screen.getByTestId("composer-workflow-active-chip"),
    ).toHaveTextContent("Feature Ship Pipeline · 6 stages");
    expect(screen.getByTestId("workflow-param-input-issue")).toHaveValue(
      "#999",
    );
  });

  it("attaches and launches a workflow from a non-Captain regular session", async () => {
    const standardSession: Session = {
      id: "sess-std-wf-1",
      project_id: "proj-helix",
      title: "Standard Chat Session",
      agent_connection_id: "agent-claude",
      acp_session_id: null,
      session_kind: "standard",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };

    render(
      <SessionView
        session={standardSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });

    // Attach via /wf autocomplete in a regular (non-Captain) session
    fireEvent.change(textarea, {
      target: { value: "/wf feature", selectionStart: 11 },
    });
    fireEvent.click(
      await screen.findByTestId("slash-workflow-option-feature-ship"),
    );

    expect(
      screen.getByTestId("composer-workflow-active-chip"),
    ).toHaveTextContent("Feature Ship Pipeline · 6 stages");

    fireEvent.change(textarea, {
      target: { value: "Ship regular session workflow" },
    });
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
    expect(api.startWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-std-wf-1",
        workflowId: "repo:feature-ship",
        projectId: "proj-helix",
        workingDir: "C:/dev/helix-acp",
        presetId: null,
        agentConnectionId: null,
        configOptions: null,
        inputs: expect.objectContaining({
          issue: "#364",
          goal: "Ship regular session workflow",
        }),
      }),
    );
  });

  it("registers both mobile z-[60] bottom sheets with useHistoryOverlay so mobile Back dismisses them", async () => {
    const origMatchMedia = window.matchMedia;
    const origInnerWidth = window.innerWidth;
    const registeredOverlays = new Map<string, () => void>();
    const historyController: BrowserHistoryController = {
      registerOverlay: vi.fn((id: string, onClose: () => void) => {
        registeredOverlays.set(id, onClose);
      }),
      unregisterOverlay: vi.fn((id: string) => {
        registeredOverlays.delete(id);
      }),
      updateOverlayCloseHandler: vi.fn((id: string, onClose: () => void) => {
        if (registeredOverlays.has(id)) {
          registeredOverlays.set(id, onClose);
        }
      }),
      getActiveOverlayIds: () => Array.from(registeredOverlays.keys()),
      isApplyingPopState: () => false,
    };

    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: 375,
    });
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width: 639px") || query.includes("max-width: 767px"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      render(
        <BrowserHistoryProvider value={historyController}>
          <SessionView
            session={projectSession}
            projects={sampleProjects}
            settings={DEFAULT_SETTINGS}
            onBack={vi.fn()}
          />
        </BrowserHistoryProvider>,
      );

      await waitFor(() => {
        expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
      });

      // Expand compact mobile composer first so toolbar is visible
      const expandBtn = screen.queryByRole("button", {
        name: /expand composer/i,
      });
      if (expandBtn) {
        fireEvent.click(expandBtn);
      }

      // 1. Open mobile orchestration picker sheet -> Back dismisses it
      fireEvent.click(await screen.findByTestId("teamwork-composer-trigger"));
      expect(
        await screen.findByTestId("orchestration-mobile-sheet"),
      ).toBeInTheDocument();

      const pickerOverlayId = Array.from(registeredOverlays.keys()).find((id) =>
        id.startsWith("orchestration-picker:"),
      );
      expect(pickerOverlayId).toBeDefined();

      act(() => {
        registeredOverlays.get(pickerOverlayId!)?.();
      });
      await waitFor(() => {
        expect(
          screen.queryByTestId("orchestration-mobile-sheet"),
        ).not.toBeInTheDocument();
      });

      // 2. Reopen picker, select Feature Ship Pipeline, open mobile params sheet -> Back dismisses it
      fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
      fireEvent.click(
        await screen.findByTestId("workflow-option-feature-ship"),
      );
      fireEvent.click(
        await screen.findByTestId("workflow-launch-bar-mobile-trigger"),
      );
      expect(
        await screen.findByTestId("workflow-launch-bar-mobile-sheet"),
      ).toBeInTheDocument();

      const paramsOverlayId = Array.from(registeredOverlays.keys()).find((id) =>
        id.startsWith("workflow-launch-params:"),
      );
      expect(paramsOverlayId).toBeDefined();

      act(() => {
        registeredOverlays.get(paramsOverlayId!)?.();
      });
      await waitFor(() => {
        expect(
          screen.queryByTestId("workflow-launch-bar-mobile-sheet"),
        ).not.toBeInTheDocument();
      });
    } finally {
      window.matchMedia = origMatchMedia;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        writable: true,
        value: origInnerWidth,
      });
    }
  });

  it("wires onBrowseWorkflowLibrary, onCreateNewWorkflow, workflowsRefreshKey, and pendingWorkflowToSelect directly", async () => {
    const onBrowseWorkflowLibrary = vi.fn();
    const onCreateNewWorkflow = vi.fn();
    const onConsumePendingWorkflowSelection = vi.fn();

    const { rerender } = render(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        workflowsRefreshKey={0}
        onBrowseWorkflowLibrary={onBrowseWorkflowLibrary}
        onCreateNewWorkflow={onCreateNewWorkflow}
        onConsumePendingWorkflowSelection={onConsumePendingWorkflowSelection}
        onBack={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledTimes(1);
    });

    // Click Browse Library in Orchestration Picker -> invokes callback directly
    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("orchestration-browse-library"));
    expect(onBrowseWorkflowLibrary).toHaveBeenCalledWith("proj-helix");

    // Click + New in Orchestration Picker -> invokes callback directly
    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("orchestration-new-workflow"));
    expect(onCreateNewWorkflow).toHaveBeenCalledWith("proj-helix");

    // Incrementing workflowsRefreshKey triggers a fresh listWorkflows reload
    rerender(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        workflowsRefreshKey={1}
        pendingWorkflowToSelect={{ workflow: prReviewWorkflow, nonce: 42 }}
        onBrowseWorkflowLibrary={onBrowseWorkflowLibrary}
        onCreateNewWorkflow={onCreateNewWorkflow}
        onConsumePendingWorkflowSelection={onConsumePendingWorkflowSelection}
        onBack={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledTimes(2);
    });
    expect(
      await screen.findByTestId("composer-workflow-active-chip"),
    ).toHaveTextContent("PR Review & Fix Loop");
    expect(onConsumePendingWorkflowSelection).toHaveBeenCalledWith(42);
  });

  it("wires onSaveAsWorkflow and onGateResolved (snapshot + inbox refresh) from Live Teamwork UI", async () => {
    const onSaveAsWorkflow = vi.fn();
    const onInboxSummaryNeedsRefresh = vi.fn();

    const standardRunSession: Session = {
      ...projectSession,
      id: "sess-wf-gate-1",
      session_kind: "standard",
    };

    const pausedRun = {
      id: "run-gate-1",
      session_id: "sess-wf-gate-1",
      preset_id: null,
      goal_prompt: "Feature ship with gate",
      status: "awaiting_gate" as const,
      config_json: "{}",
      error: null,
      workflow_id: "repo:feature-ship",
      workflow_slug: "feature-ship",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:03:00Z",
    };
    const gateTask = {
      id: "task-gate-1",
      run_id: "run-gate-1",
      task_key: "approve_pr",
      title: "Ready to Merge PR #371?",
      description: "Approve to merge and ship",
      acceptance_criteria: "Human approval",
      assigned_role: "human",
      status: "awaiting_gate" as const,
      depends_on_json: "[]",
      use_worktree: false,
      worktree_merged: false,
      retry_count: 0,
      max_retries: 0,
      position: 0,
      node_kind: "human_gate" as const,
      node_config_json: JSON.stringify({
        approveLabel: "Approve & Merge",
        reworkRouteTo: "impl",
      }),
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:03:00Z",
    };

    const completedRun = { ...pausedRun, status: "completed" as const };
    const completedTask = { ...gateTask, status: "completed" as const };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([pausedRun]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
      run: pausedRun,
      tasks: [gateTask],
      notes: [],
      stats: undefined,
      artifacts: [],
    });
    vi.mocked(api.resolveWorkflowGate).mockResolvedValue({
      runId: "run-gate-1",
      taskId: "task-gate-1",
      taskKey: "approve_pr",
      decision: "approve",
      resetTaskKeys: [],
      alreadyResolved: false,
      taskStatus: "completed",
      runStatus: "running",
      run: completedRun,
      task: completedTask,
    });

    render(
      <SessionView
        session={standardRunSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onSaveAsWorkflow={onSaveAsWorkflow}
        onInboxSummaryNeedsRefresh={onInboxSummaryNeedsRefresh}
        onBack={vi.fn()}
      />,
    );

    // Resolve gate from MissionCard compact gate hero -> triggers snapshot & inbox refresh
    const approveBtn = await screen.findByTestId("gate-approve-btn");
    const snapCallsBefore = vi.mocked(api.getTeamworkRunSnapshot).mock.calls.length;
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValueOnce({
      run: completedRun,
      tasks: [completedTask],
      notes: [],
      stats: undefined,
      artifacts: [],
    });
    fireEvent.click(approveBtn);

    await waitFor(() => {
      expect(api.resolveWorkflowGate).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "run-gate-1",
          taskId: "task-gate-1",
          decision: "approve",
        }),
      );
    });
    await waitFor(() => {
      expect(onInboxSummaryNeedsRefresh).toHaveBeenCalled();
      expect(
        vi.mocked(api.getTeamworkRunSnapshot).mock.calls.length,
      ).toBeGreaterThan(snapCallsBefore);
    });

    // Save as Workflow button appears once run is completed and invokes onSaveAsWorkflow
    const saveBtn = await screen.findByTestId("mission-card-save-as-workflow-btn");
    fireEvent.click(saveBtn);
    expect(onSaveAsWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        run: completedRun,
        tasks: [completedTask],
        notes: [],
        projectId: "proj-helix",
      }),
    );
  });

  it("switches teamworkCanvasTab from dag back to chat when pendingWorkflowToSelect pre-selects a workflow", async () => {
    const standardRunSession: Session = {
      ...projectSession,
      id: "sess-dag-switch",
      title: "Active DAG Session",
    };
    const runningRun = {
      id: "run-active-dag",
      session_id: "sess-dag-switch",
      preset_id: null,
      goal_prompt: "Run active DAG",
      status: "running" as const,
      config_json: JSON.stringify({ maxParallelWorkers: 2 }),
      error: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:01:00Z",
    };

    vi.mocked(api.listTeamworkRunsForSession).mockResolvedValue([runningRun]);
    vi.mocked(api.getTeamworkRunSnapshot).mockResolvedValue({
      run: runningRun,
      tasks: [],
      notes: [],
      stats: undefined,
      artifacts: [],
    });

    const onConsume = vi.fn();
    const { rerender } = render(
      <SessionView
        session={standardRunSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onConsumePendingWorkflowSelection={onConsume}
        onBack={vi.fn()}
      />,
    );

    // Switch session to the DAG canvas tab (hides composer)
    const dagTabBtn = await screen.findByRole("button", { name: /dag/i });
    fireEvent.click(dagTabBtn);

    // Now pre-select a workflow from the Library -> must switch back to Chat so composer & chip are visible
    rerender(
      <SessionView
        session={standardRunSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        pendingWorkflowToSelect={{
          workflow: featureShipWorkflow,
          nonce: 42,
        }}
        onConsumePendingWorkflowSelection={onConsume}
        onBack={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onConsume).toHaveBeenCalledWith(42);
      expect(
        screen.getByTestId("composer-workflow-active-chip"),
      ).toHaveTextContent("Feature Ship Pipeline");
    });
  });

  it("Workspace Captain loads all-project workflows once and /wf rows keep launch attribution after /p dispatch selection", async () => {
    const workspaceCaptainSession: Session = {
      ...projectSession,
      id: "cap-ws-wf-chain",
      project_id: null,
      title: "Workspace Captain",
      session_kind: "captain",
    };
    const multiProjects: Project[] = [
      ...sampleProjects,
      {
        id: "proj-skyward",
        name: "Skyward Salvage",
        description: "",
        instructions: "",
        working_dir: "C:/dev/skyward-salvage",
        default_agent_connection_id: "agent-claude",
        default_config_options: "{}",
        permission_policy: "ask",
        accent_color: "#10b981",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    const skywardRepoWorkflow: WorkflowSummary = {
      ...featureShipWorkflow,
      workflowId: "repo:proj-skyward:skyward-release",
      slug: "skyward-release",
      name: "Skyward Release Pipeline",
      sourceKind: "repo",
      projectId: "proj-skyward",
      inputs: {
        goal: {
          type: "text",
          label: "Release Notes",
          placeholder: "Describe the Skyward release...",
          required: true,
          primary: true,
        },
      },
    };

    vi.mocked(api.listWorkflows).mockImplementation(
      async (projectId, options) => {
        if (options?.allProjects) {
          return [featureShipWorkflow, releaseCutWorkflow, skywardRepoWorkflow];
        }
        if (projectId === "proj-skyward") {
          return [skywardRepoWorkflow];
        }
        if (projectId === "proj-helix") {
          return [featureShipWorkflow];
        }
        return [releaseCutWorkflow];
      },
    );

    render(
      <SessionView
        session={workspaceCaptainSession}
        projects={multiProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith(null, {
        allProjects: true,
      });
    });
    expect(api.listWorkflows).toHaveBeenCalledTimes(1);

    // Step 1: Type /p sky and select Skyward Salvage
    fireEvent.change(textarea, { target: { value: "/p sky" } });
    const skyOption = await screen.findByTestId(
      "slash-project-option-proj-skyward",
    );
    fireEvent.click(skyOption);

    expect(screen.getByTestId("captain-project-target-chip")).toHaveTextContent(
      "Skyward Salvage · Next only",
    );
    // Dispatch target selection does not reload or narrow the all-project list.
    expect(api.listWorkflows).toHaveBeenCalledTimes(1);
    expect(api.listWorkflows).not.toHaveBeenCalledWith("proj-skyward");

    // Step 2: Type /wf sky and pick the all-projects repo workflow row
    fireEvent.change(textarea, { target: { value: "/wf sky" } });
    const wfOption = await screen.findByTestId(
      "slash-workflow-option-skyward-release",
    );
    expect(wfOption).toHaveAttribute(
      "data-workflow-id",
      "repo:proj-skyward:skyward-release",
    );
    expect(wfOption).toHaveAttribute("data-project-id", "proj-skyward");
    expect(
      within(wfOption).getByTestId("slash-workflow-project-badge"),
    ).toHaveTextContent("Skyward Salvage");
    fireEvent.click(wfOption);

    // Both chips coexist cleanly in activeModifiersSlot
    const strip = screen.getByTestId("composer-active-modifiers-strip");
    expect(
      within(strip).getByTestId("captain-project-target-chip"),
    ).toHaveTextContent("Skyward Salvage");
    expect(
      within(strip).getByTestId("composer-workflow-active-chip"),
    ).toHaveTextContent("Skyward Release Pipeline");

    // Step 3: Launch workflow -> resolves the workflow's own project and working dir.
    fireEvent.change(textarea, { target: { value: "Cut v1.4 build" } });
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "cap-ws-wf-chain",
          workflowId: "repo:proj-skyward:skyward-release",
          projectId: "proj-skyward",
          workingDir: "C:/dev/skyward-salvage",
          inputs: { goal: "Cut v1.4 build" },
        }),
      );
    });
  });

  it("Workspace Captain picker shows project attribution badges and cross-project selection beats the dispatch target", async () => {
    const workspaceCaptainSession: Session = {
      ...projectSession,
      id: "cap-ws-picker",
      project_id: null,
      title: "Workspace Captain",
      session_kind: "captain",
    };
    const multiProjects: Project[] = [
      ...sampleProjects,
      {
        id: "proj-skyward",
        name: "Skyward Salvage",
        description: "",
        instructions: "",
        working_dir: "C:/dev/skyward-salvage",
        default_agent_connection_id: "agent-claude",
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    const skywardRepoWorkflow: WorkflowSummary = {
      ...featureShipWorkflow,
      workflowId: "repo:proj-skyward:skyward-release",
      slug: "skyward-release",
      name: "Skyward Release Pipeline",
      projectId: "proj-skyward",
      inputs: {},
    };
    const builtinBlueprint: WorkflowSummary = {
      ...releaseCutWorkflow,
      workflowId: "builtin:bug-repro",
      slug: "bug-repro",
      name: "Bug Repro Blueprint",
      sourceKind: "builtin",
      isReadOnly: true,
      projectId: null,
      inputs: {},
    };
    vi.mocked(api.listWorkflows).mockImplementation(
      async (_projectId, options) => {
        if (options?.allProjects) {
          return [
            featureShipWorkflow,
            skywardRepoWorkflow,
            releaseCutWorkflow,
            builtinBlueprint,
          ];
        }
        return [];
      },
    );

    render(
      <SessionView
        session={workspaceCaptainSession}
        projects={multiProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith(null, {
        allProjects: true,
      });
    });

    // Set the dispatch target to Helix through /p; cross-project selection must still win.
    fireEvent.change(textarea, { target: { value: "/p helix" } });
    fireEvent.click(await screen.findByTestId("slash-project-option-proj-helix"));
    expect(screen.getByTestId("captain-project-target-chip")).toHaveTextContent(
      "Helix",
    );
    expect(api.listWorkflows).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    const helixCard = screen.getByTestId("workflow-option-feature-ship");
    expect(
      within(helixCard).getByTestId("workflow-project-badge"),
    ).toHaveTextContent("Helix");
    const skywardCard = screen.getByTestId(
      "workflow-option-skyward-release",
    );
    expect(
      within(skywardCard).getByTestId("workflow-project-badge"),
    ).toHaveTextContent("Skyward Salvage");
    expect(skywardCard).toHaveAttribute("data-project-id", "proj-skyward");
    const workspaceCard = screen.getByTestId("workflow-option-release-cut");
    expect(
      within(workspaceCard).getByTestId("workflow-source-badge-workspace"),
    ).toHaveTextContent("Workspace");
    expect(
      within(workspaceCard).queryByTestId("workflow-project-badge"),
    ).not.toBeInTheDocument();
    const builtinCard = screen.getByTestId("workflow-option-bug-repro");
    expect(
      within(builtinCard).getByTestId("workflow-source-badge-builtin"),
    ).toHaveTextContent("Blueprint");
    expect(
      within(builtinCard).queryByTestId("workflow-project-badge"),
    ).not.toBeInTheDocument();

    fireEvent.click(skywardCard);
    fireEvent.change(textarea, { target: { value: "Ship skyward release" } });
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
    const payload = vi.mocked(api.startWorkflowRun).mock.calls[0][0];
    expect(payload).toMatchObject({
      sessionId: "cap-ws-picker",
      workflowId: "repo:proj-skyward:skyward-release",
      projectId: "proj-skyward",
      workingDir: "C:/dev/skyward-salvage",
    });
    expect(payload.projectId).not.toBe("proj-helix");
  });

  it("keeps project Captain workflows project-scoped with repo badges and launches workspace/builtin with the session project working dir", async () => {
    const builtinBlueprint: WorkflowSummary = {
      ...releaseCutWorkflow,
      workflowId: "builtin:bug-repro",
      slug: "bug-repro",
      name: "Bug Repro Blueprint",
      sourceKind: "builtin",
      isReadOnly: true,
      projectId: null,
      inputs: {},
    };
    vi.mocked(api.listWorkflows).mockResolvedValue([
      featureShipWorkflow,
      releaseCutWorkflow,
      builtinBlueprint,
    ]);

    render(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });
    expect(api.listWorkflows).not.toHaveBeenCalledWith(
      "proj-helix",
      expect.anything(),
    );

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    const repoCard = screen.getByTestId("workflow-option-feature-ship");
    expect(
      within(repoCard).getByTestId("workflow-project-badge"),
    ).toHaveTextContent("Helix");
    const workspaceCard = screen.getByTestId("workflow-option-release-cut");
    expect(
      within(workspaceCard).queryByTestId("workflow-project-badge"),
    ).not.toBeInTheDocument();

    fireEvent.click(workspaceCard);
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));
    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "sess-wf-1",
          workflowId: "workspace:release-cut",
          projectId: "proj-helix",
          workingDir: "C:/dev/helix-acp",
        }),
      );
    });

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    expect(
      screen.queryByTestId("composer-workflow-active-chip"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("workflow-option-bug-repro"));
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));
    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sessionId: "sess-wf-1",
          workflowId: "builtin:bug-repro",
          projectId: "proj-helix",
          workingDir: "C:/dev/helix-acp",
        }),
      );
    });
  });

  it("keeps regular non-Captain sessions on the legacy single-argument workflow load", async () => {
    const nullProjectSession: Session = {
      ...projectSession,
      id: "sess-null-proj",
      project_id: null,
      title: "Regular Null Project Session",
      session_kind: "standard",
    };
    const builtinBlueprint: WorkflowSummary = {
      ...releaseCutWorkflow,
      workflowId: "builtin:bug-repro",
      slug: "bug-repro",
      name: "Bug Repro Blueprint",
      sourceKind: "builtin",
      isReadOnly: true,
      projectId: null,
      inputs: {},
    };
    vi.mocked(api.listWorkflows).mockResolvedValue([
      releaseCutWorkflow,
      builtinBlueprint,
    ]);

    render(
      <SessionView
        session={nullProjectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(api.listWorkflows).mock.calls[0]).toEqual([null]);

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    expect(screen.getByTestId("workflow-option-release-cut")).toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-option-feature-ship"),
    ).not.toBeInTheDocument();
  });

  it("passes a null project to Browse Library and New Workflow callbacks in Workspace Captain", async () => {
    const onBrowseWorkflowLibrary = vi.fn();
    const onCreateNewWorkflow = vi.fn();
    const workspaceCaptainSession: Session = {
      ...projectSession,
      id: "cap-ws-callbacks",
      project_id: null,
      title: "Workspace Captain",
      session_kind: "captain",
    };
    vi.mocked(api.listWorkflows).mockImplementation(
      async (_projectId, options) =>
        options?.allProjects ? [releaseCutWorkflow] : [],
    );

    render(
      <SessionView
        session={workspaceCaptainSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBrowseWorkflowLibrary={onBrowseWorkflowLibrary}
        onCreateNewWorkflow={onCreateNewWorkflow}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith(null, {
        allProjects: true,
      });
    });

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("orchestration-browse-library"));
    expect(onBrowseWorkflowLibrary).toHaveBeenCalledWith(null);

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("orchestration-new-workflow"));
    expect(onCreateNewWorkflow).toHaveBeenCalledWith(null);
  });

  it("runs preview preflight, blocks strict fallback until confirmed, and sends bindingPolicyOverride only after confirmation", async () => {
    const preview = {
      policy: "strict" as const,
      requiresFallbackConfirmation: true,
      bindingReport: [
        {
          actor: "stages[0].steps[0] (role: implementer)",
          role: "implementer",
          agent: {
            refKind: "kind",
            ref: "omp",
            resolvedId: "agent-omp",
            resolvedName: "Oh My Pi (OMP)",
            resolvedKind: "omp",
            source: "projectDefault",
            pinned: false,
            status: "resolved",
          },
          model: {
            ref: "homelab/auto",
            resolvedValue: "homelab/auto",
            displayName: "Auto (Homelab)",
            source: "projectDefault",
            status: "canonical",
          },
          warnings: [
            {
              code: "PINNED_AGENT_ID_NOT_FOUND",
              layer: "workflowRole:reviewer",
              reference: "missing-uuid",
              reason: "pinned agent connection id was not found",
            },
          ],
        },
      ],
      bindingWarnings: [
        {
          code: "UNKNOWN_AGENT_KIND",
          layer: "workflowRole:reviewer",
          reference: "claude-codex",
          reason: "no local agent connection has kind 'claude-codex'",
        },
      ],
      errors: [
        {
          code: "UNKNOWN_AGENT_KIND",
          path: "roles.reviewer.agentKind",
          actor: "reviewer",
          message: "no local agent connection has kind 'claude-codex'",
        },
      ],
    };
    vi.mocked(api.previewWorkflowRun).mockResolvedValue(preview);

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

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("workflow-option-release-cut"));
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    await waitFor(() => {
      expect(api.previewWorkflowRun).toHaveBeenCalledTimes(1);
    });
    expect(api.previewWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "workspace:release-cut",
        projectId: "proj-helix",
        workingDir: "C:/dev/helix-acp",
        presetId: null,
        agentConnectionId: null,
        configOptions: null,
      }),
    );
    expect(api.startWorkflowRun).not.toHaveBeenCalled();

    const panel = await screen.findByTestId("workflow-launch-preflight");
    expect(panel).toHaveAttribute("data-requires-confirmation", "true");
    expect(panel).toHaveAttribute("data-blocked", "false");
    expect(panel).toHaveTextContent("Local defaults needed for this launch");
    expect(panel).toHaveTextContent(
      "Implementer: omp not found → Oh My Pi (OMP) · Auto (Homelab)",
    );
    expect(panel).not.toHaveTextContent("PINNED_AGENT_ID_NOT_FOUND");
    fireEvent.click(
      screen.getByTestId("workflow-preflight-technical-toggle"),
    );
    expect(panel).toHaveTextContent("UNKNOWN_AGENT_KIND");
    expect(panel).toHaveTextContent(
      "claude-codex is not installed on this machine",
    );
    expect(panel).toHaveTextContent(
      "no local agent connection has kind 'claude-codex'",
    );
    const infoBtn = screen.getByTestId("workflow-preflight-actor-0-info-btn");
    fireEvent.focus(infoBtn);
    const tooltip = screen.getByTestId("workflow-preflight-actor-0-tooltip");
    expect(tooltip).toHaveTextContent("Oh My Pi (OMP)");
    expect(tooltip).toHaveTextContent("Auto (Homelab)");
    expect(tooltip).toHaveTextContent("projectDefault");
    expect(tooltip).toHaveTextContent("PINNED_AGENT_ID_NOT_FOUND");
    expect(tooltip).toHaveTextContent(
      "pinned agent connection id was not found",
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(
      screen.queryByTestId("workflow-preflight-actor-0-tooltip"),
    ).not.toBeInTheDocument();

    const confirmBtn = screen.getByTestId("workflow-preflight-confirm-btn");
    expect(confirmBtn).toBeDisabled();

    const checkbox = screen.getByTestId("workflow-preflight-fallback-confirm");
    fireEvent.click(checkbox);
    expect(confirmBtn).toBeEnabled();
    expect(api.startWorkflowRun).not.toHaveBeenCalled();

    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
    expect(api.startWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "sess-wf-1",
        workflowId: "workspace:release-cut",
        projectId: "proj-helix",
        workingDir: "C:/dev/helix-acp",
        presetId: null,
        agentConnectionId: null,
        configOptions: null,
        bindingPolicyOverride: "fallback",
        inputs: { version: "v0.4.0" },
      }),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("workflow-launch-preflight"),
      ).not.toBeInTheDocument();
    });

    // Draft and selection reset after the confirmed launch succeeds.
    await waitFor(() => {
      expect(textarea).toHaveValue("");
    });
  });

  it("blocks launch on hard binding errors and never calls startWorkflowRun", async () => {
    vi.mocked(api.previewWorkflowRun).mockResolvedValue({
      policy: "strict",
      requiresFallbackConfirmation: false,
      bindingReport: [],
      bindingWarnings: [],
      errors: [
        {
          code: "NO_LOCAL_AGENT",
          actor: "implementer",
          message: "No local agent connection is available",
        },
      ],
    });

    render(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("workflow-option-release-cut"));
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    const panel = await screen.findByTestId("workflow-launch-preflight");
    expect(panel).toHaveAttribute("data-blocked", "true");
    expect(panel).toHaveTextContent("Can't launch this workflow yet");
    expect(panel).not.toHaveTextContent("NO_LOCAL_AGENT");
    fireEvent.click(
      screen.getByTestId("workflow-preflight-technical-toggle"),
    );
    expect(panel).toHaveTextContent("No local agent connection is available");
    expect(panel).toHaveTextContent("NO_LOCAL_AGENT");
    expect(
      screen.queryByTestId("workflow-preflight-confirm-btn"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-preflight-fallback-confirm"),
    ).not.toBeInTheDocument();
    expect(api.startWorkflowRun).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("workflow-preflight-cancel-btn"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("workflow-launch-preflight"),
      ).not.toBeInTheDocument();
    });
  });

  it("shows fallback policy warnings in preflight without an extra checkbox and launches without override", async () => {
    vi.mocked(api.previewWorkflowRun).mockResolvedValue({
      policy: "fallback",
      requiresFallbackConfirmation: false,
      bindingReport: [
        {
          actor: "stages[0].steps[0] (role: reviewer)",
          role: "reviewer",
          agent: {
            refKind: "kind",
            ref: "claude-code",
            resolvedId: "agent-claude",
            resolvedName: "Claude Code",
            resolvedKind: "claude-code",
            source: "workflowRole:reviewer",
            pinned: false,
            status: "resolved",
          },
          model: {
            ref: "claude-sonnet",
            resolvedValue: "claude-sonnet",
            displayName: "Claude Sonnet",
            source: "workflowRole:reviewer",
            status: "canonical",
          },
        },
      ],
      bindingWarnings: [
        {
          code: "UNRESOLVED_TEAM_PRESET",
          layer: "team.preset",
          reference: "missing-preset",
          reason: "team preset was not found locally",
        },
      ],
      errors: [],
    });

    render(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
      />,
    );

    await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });

    fireEvent.click(screen.getByTestId("teamwork-composer-trigger"));
    fireEvent.click(await screen.findByTestId("workflow-option-release-cut"));
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    const panel = await screen.findByTestId("workflow-launch-preflight");
    expect(panel).toHaveAttribute("data-policy", "fallback");
    expect(panel).toHaveAttribute("data-requires-confirmation", "false");
    expect(panel).toHaveTextContent("Ready to launch");
    expect(panel).toHaveTextContent(
      "All roles resolved using local defaults (1 notice).",
    );
    expect(panel).not.toHaveTextContent("UNRESOLVED_TEAM_PRESET");
    fireEvent.click(
      screen.getByTestId("workflow-preflight-technical-toggle"),
    );
    expect(panel).toHaveTextContent("UNRESOLVED_TEAM_PRESET");
    expect(panel).toHaveTextContent(
      "Team preset missing-preset isn't available on this machine",
    );
    expect(
      screen.queryByTestId("workflow-preflight-fallback-confirm"),
    ).not.toBeInTheDocument();
    expect(api.startWorkflowRun).not.toHaveBeenCalled();

    const confirmBtn = screen.getByTestId("workflow-preflight-confirm-btn");
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
    const payload = vi.mocked(api.startWorkflowRun).mock.calls[0][0];
    expect(payload.workflowId).toBe("workspace:release-cut");
    expect(payload.projectId).toBe("proj-helix");
    expect(payload.workingDir).toBe("C:/dev/helix-acp");
    expect(payload.bindingPolicyOverride).toBeUndefined();
    expect(payload.presetId).toBeNull();
    expect(payload.agentConnectionId).toBeNull();
    expect(payload.configOptions).toBeNull();
  });

  it("humanizes preview failures with Retry and offers recovery actions in empty slash searches", async () => {
    const onBrowseWorkflowLibrary = vi.fn();
    const onCreateNewWorkflow = vi.fn();
    vi.mocked(api.previewWorkflowRun)
      .mockRejectedValueOnce(new Error("simulated preview failure"))
      .mockResolvedValueOnce({
        policy: "strict",
        requiresFallbackConfirmation: false,
        bindingReport: [],
        bindingWarnings: [],
        errors: [],
      });

    render(
      <SessionView
        session={projectSession}
        projects={sampleProjects}
        settings={DEFAULT_SETTINGS}
        onBack={vi.fn()}
        onBrowseWorkflowLibrary={onBrowseWorkflowLibrary}
        onCreateNewWorkflow={onCreateNewWorkflow}
      />,
    );

    const textarea = await screen.findByRole("textbox");
    await waitFor(() => {
      expect(api.listWorkflows).toHaveBeenCalledWith("proj-helix");
    });

    fireEvent.change(textarea, {
      target: { value: "/wf zzz", selectionStart: 7 },
    });
    const empty = await screen.findByTestId("slash-workflow-empty");
    expect(
      within(empty).getByTestId("slash-workflow-empty-clear"),
    ).toBeInTheDocument();
    expect(
      within(empty).getByTestId("slash-workflow-empty-browse"),
    ).toBeInTheDocument();
    expect(
      within(empty).getByTestId("slash-workflow-empty-new"),
    ).toBeInTheDocument();

    fireEvent.click(within(empty).getByTestId("slash-workflow-empty-clear"));
    expect(textarea).toHaveValue("/wf ");
    expect(
      await screen.findByTestId("slash-workflow-option-feature-ship"),
    ).toBeInTheDocument();

    fireEvent.change(textarea, {
      target: { value: "/wf zzz", selectionStart: 7 },
    });
    fireEvent.click(screen.getByTestId("slash-workflow-empty-browse"));
    expect(onBrowseWorkflowLibrary).toHaveBeenCalledWith("proj-helix");
    expect(textarea).toHaveValue("");

    fireEvent.change(textarea, {
      target: { value: "/wf release", selectionStart: 11 },
    });
    fireEvent.click(
      await screen.findByTestId("slash-workflow-option-release-cut"),
    );
    fireEvent.click(screen.getByTestId("composer-workflow-launch-btn"));

    const errorBanner = await screen.findByTestId("workflow-preview-error");
    expect(errorBanner).toHaveTextContent(
      "Could not check agent bindings: simulated preview failure",
    );
    expect(api.startWorkflowRun).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("workflow-preview-retry"));
    await waitFor(() => {
      expect(api.previewWorkflowRun).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(api.startWorkflowRun).toHaveBeenCalledTimes(1);
    });
  });
});
