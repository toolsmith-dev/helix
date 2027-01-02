import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type {
  AgentConnection,
  GeneratedWorkflowResult,
  Project,
  SessionConfigOption,
  TeamPreset,
  WorkflowAiProgressEvent,
  WorkflowDefinition,
  WorkflowRecord,
  WorkflowValidationResult,
  WorkerAgentConnection,
  WorkerNode,
} from "../../types";
import { serializeWorkflowDefinitionToYaml } from "../../utils/extractWorkflowFromRun";
import {
  BrowserHistoryProvider,
  type BrowserHistoryController,
} from "../../hooks/useBrowserNavigationHistory";
import WorkflowEditorModal from "./WorkflowEditorModal";
import { computeStageBridgeGeometry } from "./WorkflowEditorDagCanvas";

const validateWorkflowMock = vi.fn();
const saveWorkflowMock = vi.fn();
const deleteWorkflowMock = vi.fn();
const generateWorkflowWithAiMock = vi.fn();
const probeAgentConfigOptionsMock = vi.fn();
const probeWorkerAgentConfigOptionsMock = vi.fn();
const listWorkerAgentConnectionsMock = vi.fn();
let workflowAiProgressHandler:
  | ((event: WorkflowAiProgressEvent) => void)
  | null = null;
const onWorkflowAiProgressMock = vi.fn(
  async (handler: (event: WorkflowAiProgressEvent) => void) => {
    workflowAiProgressHandler = handler;
    return () => {
      if (workflowAiProgressHandler === handler) {
        workflowAiProgressHandler = null;
      }
    };
  },
);

vi.mock("../../api", () => ({
  validateWorkflow: (...args: unknown[]) => validateWorkflowMock(...args),
  saveWorkflow: (...args: unknown[]) => saveWorkflowMock(...args),
  deleteWorkflow: (...args: unknown[]) => deleteWorkflowMock(...args),
  generateWorkflowWithAi: (...args: unknown[]) =>
    generateWorkflowWithAiMock(...args),
  onWorkflowAiProgress: (handler: (event: WorkflowAiProgressEvent) => void) =>
    onWorkflowAiProgressMock(handler),
  probeAgentConfigOptions: (...args: unknown[]) =>
    probeAgentConfigOptionsMock(...args),
  probeWorkerAgentConfigOptions: (...args: unknown[]) =>
    probeWorkerAgentConfigOptionsMock(...args),
  listWorkerAgentConnections: (...args: unknown[]) =>
    listWorkerAgentConnectionsMock(...args),
}));

const sampleDefinition: WorkflowDefinition = {
  apiVersion: "helix.workflow/v1",
  id: "feature-ship",
  name: "Feature Ship Pipeline",
  description: "End-to-end feature delivery",
  version: 1,
  category: "shipping",
  mode: "strict",
  team: {
    preset: "preset-fullstack",
    maxParallelWorkers: 2,
    autoMergeWorktrees: true,
    autoApproveWorkers: true,
  },
  inputs: {
    goal: {
      type: "text",
      label: "Goal",
      required: true,
      primary: true,
    },
  },
  stages: [
    {
      id: "spec",
      name: "Spec",
      steps: [
        {
          id: "spec",
          kind: "agent",
          title: "Architect · Spec & Plan",
          role: "architect",
          useWorktree: false,
          prompt: "Draft technical spec for ${{ inputs.goal }}.",
          outputs: {
            plan_path: { type: "file_path", required: true },
          },
        },
      ],
    },
    {
      id: "sign_off",
      name: "Sign-Off",
      steps: [
        {
          id: "approve_plan",
          kind: "human_gate",
          title: "Approve Plan",
          when: "inputs.require_gate == true",
          prompt: "Preview ${{ steps.spec.outputs.plan_path }} and approve.",
          actions: {
            approve: { label: "Approve Plan", next: "continue" },
            rework: { label: "Revise Spec", routeTo: "spec" },
            reject: { label: "Abort", next: "cancel" },
          },
          timeoutHours: 48,
        },
      ],
    },
    {
      id: "parallel_impl",
      name: "Parallel",
      steps: [
        {
          id: "impl_frontend",
          kind: "agent",
          title: "Frontend Impl",
          role: "frontend_engineer",
          useWorktree: true,
          prompt: "Build React UI from ${{ steps.spec.outputs.plan_path }}.",
        },
        {
          id: "impl_backend",
          kind: "agent",
          title: "Backend Impl",
          role: "backend_engineer",
          useWorktree: true,
          targetNodeId: "node-linux-1",
          prompt: "Build Rust API from ${{ steps.spec.outputs.plan_path }}.",
        },
      ],
    },
    {
      id: "auto_check",
      name: "Auto Check",
      steps: [
        {
          id: "verify",
          kind: "check",
          title: "Verify Build & Tests",
          command: "pnpm test && cargo nextest",
          expect: "exit_0",
          timeoutSeconds: 300,
          onFail: {
            routeTo: "impl_backend",
            maxIterations: 2,
          },
        },
      ],
    },
    {
      id: "quality_loop",
      name: "Quality Loop",
      steps: [
        {
          id: "review_fix",
          kind: "loop",
          title: "Review ⇄ Fix Loop",
          maxIterations: 3,
          onExhausted: "human_gate",
          evaluator: {
            kind: "agent",
            role: "reviewer",
            skills: ["@code-review"],
            prompt:
              "Review merged diff against ${{ steps.spec.outputs.plan_path }}.",
            outputs: {
              verdict: {
                type: "enum",
                values: ["pass", "needs_rework"],
                required: true,
              },
              findings: { type: "string_array", required: false },
            },
          },
          optimizer: {
            kind: "agent",
            role: "backend_engineer",
            targetNodeId: "node-linux-1",
            useWorktree: true,
            prompt: "Patch findings from reviewer.",
          },
        },
      ],
    },
    {
      id: "ship",
      name: "Ship",
      steps: [
        {
          id: "open_pr",
          kind: "agent",
          title: "Open PR & Summary",
          role: "release",
          prompt: "Push branch and open pull request.",
          outputs: {
            pr_url: { type: "url", required: true },
          },
        },
      ],
    },
  ],
};

const sampleYaml = serializeWorkflowDefinitionToYaml(sampleDefinition);

const repoRecord: WorkflowRecord = {
  summary: {
    workflowId: "repo:feature-ship",
    slug: "feature-ship",
    name: "Feature Ship Pipeline",
    description: "End-to-end feature delivery",
    category: "shipping",
    version: 1,
    mode: "strict",
    sourceKind: "repo",
    format: "yaml",
    isReadOnly: false,
    projectId: "proj-1",
    relativePath: ".helix/workflows/feature-ship.yaml",
    hasUncommittedChanges: false,
    stageCount: 6,
    stepCount: 7,
    agentCount: 4,
    checkCount: 1,
    gateCount: 1,
    loopCount: 1,
    valid: true,
  },
  rawContent: sampleYaml,
  definition: sampleDefinition,
};

const blueprintRecord: WorkflowRecord = {
  ...repoRecord,
  summary: {
    ...repoRecord.summary,
    workflowId: "builtin:design-mockup-build",
    slug: "design-mockup-build",
    name: "Design Mockup Build",
    sourceKind: "builtin",
    isReadOnly: true,
    projectId: null,
  },
};

const samplePresets: TeamPreset[] = [
  {
    id: "preset-fullstack",
    name: "FullStack Eng",
    description: "Full-stack squad",
    roles_json: JSON.stringify([
      { role: "architect", agentConnectionId: "claude" },
      { role: "reviewer", agentConnectionId: "claude" },
      { role: "frontend_engineer", agentConnectionId: "gemini" },
      { role: "backend_engineer", agentConnectionId: "codex" },
    ]),
    max_parallel_workers: 2,
    max_retries: 3,
    auto_run_plan: false,
    auto_approve_workers: true,
    is_default: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const sampleWorkers: WorkerNode[] = [
  {
    id: "node-linux-1",
    name: "Linux Build Box",
    kind: "remote",
    url: "https://linux.local:7700",
    hasToken: true,
    os: "linux",
    arch: "x86_64",
    labels: ["rust", "linux"],
    configJson: "{}",
    enabled: true,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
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
    agent_kind: "claude-code",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "agent-codex",
    name: "Codex CLI",
    transport: "stdio",
    config: "{}",
    is_default: false,
    default_config_options: "{}",
    agent_kind: "codex",
    created_at: "2026-01-01T00:00:00Z",
  },
];

function makeModelCatalog(
  choices: Array<{ value: string; name: string }>,
): SessionConfigOption[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: choices[0]?.value ?? "",
      options: choices.map((choice) => ({
        value: choice.value,
        name: choice.name,
      })),
    },
  ];
}

const claudeModelCatalog = makeModelCatalog([
  { value: "claude-opus-4-5", name: "Claude Opus 4.5" },
  { value: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
]);
const codexModelCatalog = makeModelCatalog([
  { value: "gpt-5-codex", name: "GPT-5 Codex" },
  { value: "gpt-5-mini", name: "GPT-5 Mini" },
]);
const remoteModelCatalog = makeModelCatalog([
  { value: "remote-model-a", name: "Remote Model A" },
  { value: "remote-model-b", name: "Remote Model B" },
]);

const sampleWorkerAgents: WorkerAgentConnection[] = [
  {
    id: "worker-omp",
    name: "OMP (Worker)",
    kind: "omp",
    isDefault: true,
  },
  {
    id: "worker-claude",
    name: "Claude Code",
    kind: "claude-code",
    isDefault: false,
  },
  {
    id: "worker-codex",
    name: "Codex (Worker)",
    kind: "codex",
    isDefault: false,
  },
];

const bindingPreset: TeamPreset = {
  ...samplePresets[0],
  id: "preset-agents",
  name: "Agent Preset",
  roles_json: JSON.stringify([
    {
      role: "reviewer",
      agentConnectionId: "agent-codex",
      configOptions: { model: "gpt-5-codex" },
      instructions: "",
    },
    {
      role: "implementer",
      agentConnectionId: "agent-claude",
      configOptions: {},
      instructions: "",
    },
  ]),
};

function makeBindingRecord(def: WorkflowDefinition): WorkflowRecord {
  return {
    summary: {
      ...repoRecord.summary,
      workflowId: `repo:${def.id}`,
      slug: def.id,
      name: def.name,
      format: "yaml",
      relativePath: `.helix/workflows/${def.id}.yaml`,
      valid: true,
      diagnostics: [],
    },
    rawContent: serializeWorkflowDefinitionToYaml(def),
    definition: def,
  };
}

function chooseSelectOption(testId: string, optionText: string): void {
  fireEvent.click(screen.getByTestId(testId));
  const listbox = document.querySelector(
    '[data-searchable-select-popover="true"] [role="listbox"]',
  ) as HTMLElement | null;
  if (!listbox) throw new Error(`Popover did not open for ${testId}`);
  fireEvent.click(within(listbox).getByText(optionText));
}

function openActorPicker(prefix: string): HTMLElement {
  const picker = screen.getByTestId(`${prefix}-binding-picker`);
  const trigger = within(picker).getByTestId("unified-model-picker-trigger");
  if (trigger.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(trigger);
  }
  return picker;
}

function closeActorPicker(prefix: string): void {
  const picker = screen.getByTestId(`${prefix}-binding-picker`);
  const trigger = within(picker).getByTestId("unified-model-picker-trigger");
  if (trigger.getAttribute("aria-expanded") === "true") {
    fireEvent.click(trigger);
  }
}

function getActorPickerDialog(): HTMLElement {
  return screen.getByRole("dialog", {
    name: /Agent and model selector/i,
  });
}

function chooseActorAgent(prefix: string, agentName: string): void {
  openActorPicker(prefix);
  fireEvent.click(
    within(getActorPickerDialog()).getByRole("button", {
      name: `Agent ${agentName}`,
    }),
  );
}

function chooseActorModel(prefix: string, modelName: string): void {
  openActorPicker(prefix);
  const list = within(getActorPickerDialog()).getByTestId(
    "model-picker-models-list",
  );
  fireEvent.click(within(list).getByText(modelName));
}

function actorTriggerTitle(prefix: string): string {
  const picker = screen.getByTestId(`${prefix}-binding-picker`);
  return (
    within(picker)
      .getByTestId("unified-model-picker-trigger")
      .getAttribute("title") ?? ""
  );
}

function chooseActorThinking(prefix: string, levelName: string): void {
  openActorPicker(prefix);
  const dialog = getActorPickerDialog();
  fireEvent.click(within(dialog).getByRole("button", { name: levelName }));
}

function getEditorYaml(): string {
  fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
  return (screen.getByTestId("workflow-yaml-textarea") as HTMLTextAreaElement)
    .value;
}

function openRoleBindingsTab(): HTMLElement {
  fireEvent.click(screen.getByTestId("workflow-editor-settings-toggle"));
  fireEvent.click(screen.getByTestId("workflow-meta-tab-roles"));
  return screen.getByTestId("workflow-role-bindings");
}

function createMockHistoryController(): {
  controller: BrowserHistoryController;
  registered: Map<string, () => void>;
} {
  const registered = new Map<string, () => void>();
  const controller: BrowserHistoryController = {
    registerOverlay: vi.fn((id: string, onClose: () => void) => {
      registered.set(id, onClose);
    }),
    unregisterOverlay: vi.fn((id: string) => {
      registered.delete(id);
    }),
    updateOverlayCloseHandler: vi.fn((id: string, onClose: () => void) => {
      if (registered.has(id)) registered.set(id, onClose);
    }),
    getActiveOverlayIds: () => Array.from(registered.keys()),
    isApplyingPopState: () => false,
  };
  return { controller, registered };
}

describe("WorkflowEditorModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    validateWorkflowMock.mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: sampleDefinition,
    } satisfies WorkflowValidationResult);
    saveWorkflowMock.mockResolvedValue(repoRecord);
    deleteWorkflowMock.mockResolvedValue(undefined);
    probeAgentConfigOptionsMock.mockImplementation(
      async (agentId: unknown) => {
        if (agentId === "agent-claude") return claudeModelCatalog;
        if (agentId === "agent-codex") return codexModelCatalog;
        return [];
      },
    );
    probeWorkerAgentConfigOptionsMock.mockResolvedValue(remoteModelCatalog);
    listWorkerAgentConnectionsMock.mockReset();
    listWorkerAgentConnectionsMock.mockResolvedValue(sampleWorkerAgents);
    workflowAiProgressHandler = null;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null when closed and renders portaled at z-[60] into document.body without native <select> when open", async () => {
    const { container, rerender } = render(
      <WorkflowEditorModal open={false} onClose={vi.fn()} />,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("workflow-editor-modal")).not.toBeInTheDocument();

    rerender(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={samplePresets}
        workerNodes={sampleWorkers}
      />,
    );

    const backdrop = screen.getByTestId("workflow-editor-backdrop");
    expect(backdrop.parentElement).toBe(document.body);
    expect(backdrop.className).toContain("z-[60]");
    expect(screen.getByTestId("workflow-editor-modal")).toBeInTheDocument();

    // Enforce AGENTS.md convention: zero native <select> elements
    expect(document.body.querySelectorAll("select").length).toBe(0);

    await waitFor(() => {
      expect(validateWorkflowMock).toHaveBeenCalled();
    });
  });

  it("registers with useHistoryOverlay for mobile Back support and handles Escape dismissal cleanly", async () => {
    const onClose = vi.fn();
    const { controller, registered } = createMockHistoryController();

    render(
      <BrowserHistoryProvider value={controller}>
        <WorkflowEditorModal
          open={true}
          onClose={onClose}
          initialRecord={repoRecord}
          hasGitProject={true}
          workerNodes={sampleWorkers}
        />
      </BrowserHistoryProvider>,
    );

    expect(controller.registerOverlay).toHaveBeenCalledWith(
      "workflow-editor",
      expect.any(Function),
    );
    expect(registered.has("workflow-editor")).toBe(true);

    // Simulate mobile Back button closing registered overlay
    act(() => {
      registered.get("workflow-editor")?.();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Open a SearchableConfigSelect popover: Escape should NOT close modal while popover is open
    onClose.mockClear();
    fireEvent.click(screen.getByTestId("workflow-destination-select"));
    expect(
      document.querySelector('[data-searchable-select-popover="true"]'),
    ).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // Close popover by clicking outside, then Escape closes modal
    fireEvent.mouseDown(document.body);
    expect(
      document.querySelector('[data-searchable-select-popover="true"]'),
    ).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders all 4 step kinds, parallel lanes, when: badges, and syncs Step Inspector edits bidirectionally to YAML", async () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={samplePresets}
        workerNodes={sampleWorkers}
      />,
    );

    // Verify all 4 step kinds + parallel stack + when badge render on Visual DAG Canvas
    expect(screen.getByTestId("dag-step-card-spec")).toHaveAttribute(
      "data-step-kind",
      "agent",
    );
    expect(screen.getByTestId("dag-step-card-approve_plan")).toHaveAttribute(
      "data-step-kind",
      "human_gate",
    );
    expect(screen.getByTestId("dag-step-when-approve_plan")).toHaveTextContent(
      "when: inputs.require_gate == true",
    );
    expect(
      screen.getByTestId("dag-parallel-stack-parallel_impl"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("dag-step-card-verify")).toHaveAttribute(
      "data-step-kind",
      "check",
    );
    expect(screen.getByTestId("dag-step-card-review_fix")).toHaveAttribute(
      "data-step-kind",
      "loop",
    );

    // Select the Bounded Loop step & increment maxIterations via stepper
    fireEvent.click(screen.getByTestId("dag-step-card-review_fix"));
    expect(screen.getByTestId("inspector-step-id-badge")).toHaveTextContent(
      "review_fix",
    );
    expect(screen.getByTestId("inspector-loop-max-value")).toHaveTextContent(
      "3",
    );

    fireEvent.click(screen.getByTestId("inspector-loop-max-inc"));
    expect(screen.getByTestId("inspector-loop-max-value")).toHaveTextContent(
      "4",
    );

    // Switch to optimizer tab and assign Remote worker via SearchableConfigSelect
    fireEvent.click(screen.getByTestId("inspector-loop-tab-optimizer"));
    fireEvent.click(screen.getByTestId("inspector-worker-select"));
    const listbox = screen.getByRole("listbox", {
      name: /Worker Target options/i,
    });
    fireEvent.click(within(listbox).getByText(/Remote · Linux Build Box/i));

    // Edit title of the Shell Check step
    fireEvent.click(screen.getByTestId("dag-step-card-verify"));
    const cmdInput = screen.getByTestId("inspector-check-command-input");
    fireEvent.change(cmdInput, {
      target: { value: "pnpm test && cargo test --workspace" },
    });

    // Switch to YAML tab and verify bidirectional sync persisted every visual edit!
    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    const yamlArea = screen.getByTestId(
      "workflow-yaml-textarea",
    ) as HTMLTextAreaElement;
    expect(yamlArea.value).toContain("maxIterations: 4");
    // Repo-scope target edits write a portable targetNodeName (not the local UUID).
    expect(yamlArea.value).toContain("targetNodeName: Linux Build Box");
    const optimizerIdx = yamlArea.value.indexOf("optimizer:");
    expect(optimizerIdx).toBeGreaterThan(-1);
    const optimizerBlock = yamlArea.value.slice(optimizerIdx);
    expect(optimizerBlock).toContain("targetNodeName: Linux Build Box");
    expect(optimizerBlock).not.toContain("targetNodeId: node-linux-1");
    expect(yamlArea.value).toContain("pnpm test && cargo test --workspace");
  });

  it("exposes the full shell command of check nodes via a title tooltip", () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        hasGitProject={true}
      />,
    );

    const command = "pnpm test && cargo nextest";
    const commandNode = screen.getByText(command);
    expect(commandNode).toHaveAttribute("title", command);
  });

  it("supports + Add Stage and Remove Step mutations with live YAML sync", async () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        hasGitProject={true}
      />,
    );

    fireEvent.click(screen.getByTestId("workflow-add-stage-btn"));

    // New stage 7 card should appear and become selected in inspector
    const addedCard = screen.getByTestId("dag-step-card-step_7");
    expect(addedCard).toHaveAttribute("data-selected", "true");
    expect(screen.getByTestId("inspector-step-id-badge")).toHaveTextContent(
      "step_7",
    );

    // Remove the newly added step
    fireEvent.click(screen.getByTestId("inspector-remove-step-btn"));
    expect(
      screen.queryByTestId("dag-step-card-step_7"),
    ).not.toBeInTheDocument();
  });

  it("runs debounced validateWorkflow on YAML edits, shows inline diagnostics, blocks invalid save, and syncs valid definition back to Visual view", async () => {
    vi.useFakeTimers();

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        hasGitProject={true}
        projectId="proj-1"
      />,
    );

    // Flush initial validation promise
    await act(async () => {
      await Promise.resolve();
    });

    // Switch to YAML tab
    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    validateWorkflowMock.mockClear();

    // Return schema diagnostic error on next validation call
    validateWorkflowMock.mockResolvedValueOnce({
      valid: false,
      diagnostics: [
        {
          path: "stages[0].steps[0].command",
          line: 14,
          severity: "error",
          code: "CHECK_COMMAND_EMPTY",
          message: "Shell check command cannot be empty.",
        },
        {
          path: "team.maxParallelWorkers",
          line: 8,
          severity: "warning",
          code: "HIGH_PARALLELISM",
          message: "Parallelism above 6 may saturate local CPU.",
        },
      ],
      definition: null,
    } satisfies WorkflowValidationResult);

    const yamlArea = screen.getByTestId("workflow-yaml-textarea");
    fireEvent.change(yamlArea, {
      target: { value: "apiVersion: helix.workflow/v1\nid: broken\nstages: []" },
    });

    // Should be debounced (not called synchronously)
    expect(validateWorkflowMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(350);
      await Promise.resolve();
    });

    expect(validateWorkflowMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("workflow-diagnostics-list")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-diagnostic-item-0")).toHaveTextContent(
      "Line 14",
    );
    expect(screen.getByTestId("workflow-diagnostic-item-0")).toHaveTextContent(
      "Shell check command cannot be empty.",
    );
    expect(screen.getByTestId("yaml-validation-error-badge")).toHaveTextContent(
      "1 error",
    );
    expect(
      screen.getByTestId("yaml-validation-warning-badge"),
    ).toHaveTextContent("1 warning");

    // Save button must be disabled while validation errors exist
    expect(screen.getByTestId("workflow-save-btn")).toBeDisabled();

    // Fix YAML -> returns updated valid definition -> syncs back to Visual view!
    const updatedDef: WorkflowDefinition = {
      ...sampleDefinition,
      name: "Updated From YAML",
      stages: [
        {
          id: "quick_stage",
          name: "Quick Stage",
          steps: [
            {
              id: "yaml_step",
              kind: "agent",
              title: "YAML Synced Step",
              role: "implementer",
              prompt: "Run from YAML",
            },
          ],
        },
      ],
    };
    validateWorkflowMock.mockResolvedValueOnce({
      valid: true,
      diagnostics: [],
      definition: updatedDef,
    } satisfies WorkflowValidationResult);

    fireEvent.change(yamlArea, {
      target: { value: serializeWorkflowDefinitionToYaml(updatedDef) },
    });

    await act(async () => {
      vi.advanceTimersByTime(350);
      await Promise.resolve();
    });

    expect(screen.getByTestId("workflow-save-btn")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("workflow-mode-visual-btn"));
    expect(screen.getByTestId("dag-step-card-yaml_step")).toHaveTextContent(
      "YAML Synced Step",
    );
  });

  it("supports Save Destination split-control (Repo vs Workspace) and calls saveWorkflow + onSaved", async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();

    render(
      <WorkflowEditorModal
        open={true}
        onClose={onClose}
        initialRecord={repoRecord}
        hasGitProject={true}
        projectId="proj-1"
        onSaved={onSaved}
      />,
    );

    // Save label stays short; the adjacent destination select carries the scope.
    const saveBtn = screen.getByTestId("workflow-save-btn");
    expect(saveBtn).toHaveTextContent("Save");

    // Switch destination to Workspace via SearchableConfigSelect
    fireEvent.click(screen.getByTestId("workflow-destination-select"));
    const listbox = screen.getByRole("listbox", {
      name: /Save destination options/i,
    });
    fireEvent.click(within(listbox).getByText("Workspace"));
    expect(saveBtn).toHaveTextContent("Save");

    // Click Save -> calls saveWorkflow with targetScope: "workspace" and omits repo workflowId
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(saveWorkflowMock).toHaveBeenCalledWith(
        expect.objectContaining({
          targetScope: "workspace",
          projectId: "proj-1",
          slug: "feature-ship",
          workflowId: null,
          format: "yaml",
        }),
      );
    });
    expect(onSaved).toHaveBeenCalledWith(repoRecord);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("requires an explicit project or Workspace destination before saving in All scope", () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialTitle="Personal Flow"
        hasGitProject={false}
      />,
    );

    // Create flow shows the project picker with no selection and blocks repo save.
    expect(screen.getByTestId("workflow-editor-project-select")).toBeInTheDocument();
    expect(screen.queryByTestId("workflow-editor-project-chip")).not.toBeInTheDocument();
    expect(screen.getByTestId("workflow-save-btn")).toBeDisabled();
    expect(
      screen.getByTestId("workflow-editor-project-required-hint"),
    ).toHaveTextContent(
      /Select a project to save into its repository/,
    );
    expect(screen.getByTestId("workflow-editor-save-target")).toHaveTextContent(
      "Select a project · .helix/workflows/",
    );

    fireEvent.click(screen.getByTestId("workflow-destination-select"));
    const listbox = screen.getByRole("listbox", {
      name: /Save destination options/i,
    });
    const repoOption = within(listbox)
      .getByText("Repo (.helix/workflows/)")
      .closest("button");
    expect(repoOption).toBeDisabled();

    // Switching to Workspace allows saving a global workflow without a project.
    fireEvent.click(within(listbox).getByText("Workspace"));
    expect(screen.getByTestId("workflow-save-btn")).not.toBeDisabled();
    expect(
      screen.queryByTestId("workflow-editor-project-required-hint"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("workflow-editor-save-target")).toHaveTextContent(
      "Workspace · ",
    );
  });

  it("shows the project picker in create flow and saves into the selected project's repo path", async () => {
    const onProjectChange = vi.fn();
    const projects: Project[] = [
      {
        id: "proj-1",
        name: "helix-acp",
        description: "",
        instructions: "",
        working_dir: "C:/dev/helix-acp",
        default_agent_connection_id: "agent-claude",
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "proj-2",
        name: "cloud-workers",
        description: "",
        instructions: "",
        working_dir: "C:/dev/cloud-workers",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        projectId={null}
        projects={projects}
        onProjectChange={onProjectChange}
        initialTitle="New Release Flow"
      />,
    );

    expect(screen.getByTestId("workflow-editor-project-select")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-save-btn")).toBeDisabled();
    expect(
      screen.getByTestId("workflow-editor-project-required-hint"),
    ).toBeInTheDocument();

    chooseSelectOption("workflow-editor-project-select", "cloud-workers");

    expect(onProjectChange).toHaveBeenCalledWith("proj-2");
    expect(screen.getByTestId("workflow-editor-save-target")).toHaveTextContent(
      "cloud-workers · .helix/workflows/",
    );
    expect(screen.getByTestId("workflow-editor-save-target")).toHaveTextContent(
      ".yaml",
    );
    expect(screen.getByTestId("workflow-save-btn")).not.toBeDisabled();
    expect(
      screen.queryByTestId("workflow-editor-project-required-hint"),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(validateWorkflowMock).toHaveBeenCalledWith(
        expect.any(String),
        "yaml",
        "proj-2",
        "repo",
      );
    });

    saveWorkflowMock.mockResolvedValueOnce({ ...repoRecord, summary: { ...repoRecord.summary, projectId: "proj-2" } });
    fireEvent.click(screen.getByTestId("workflow-save-btn"));
    await waitFor(() => {
      expect(saveWorkflowMock).toHaveBeenCalledWith(
        expect.objectContaining({
          targetScope: "repo",
          projectId: "proj-2",
        }),
      );
    });
  });

  it("preserves edited name, slug, and YAML when App flips hasGitProject after project selection", () => {
    const onClose = vi.fn();
    const onProjectChange = vi.fn();
    const projects: Project[] = [
      {
        id: "proj-2",
        name: "cloud-workers",
        description: "",
        instructions: "",
        working_dir: "C:/dev/cloud-workers",
        default_agent_connection_id: null,
        default_config_options: "{}",
        permission_policy: "ask",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ];
    const sharedProps = {
      open: true,
      onClose,
      projects,
      onProjectChange,
      initialTitle: "New Release Flow",
    };
    const { rerender } = render(
      <WorkflowEditorModal {...sharedProps} projectId={null} hasGitProject={false} />,
    );

    fireEvent.change(screen.getByTestId("workflow-editor-name-input"), {
      target: { value: "My Release Flow" },
    });
    fireEvent.click(screen.getByTestId("workflow-editor-settings-toggle"));
    fireEvent.change(screen.getByTestId("workflow-editor-slug-input"), {
      target: { value: "my-release-flow" },
    });

    chooseSelectOption("workflow-editor-project-select", "cloud-workers");
    expect(onProjectChange).toHaveBeenCalledWith("proj-2");

    // App derives hasGitProject from the newly selected project and re-renders.
    rerender(
      <WorkflowEditorModal {...sharedProps} projectId="proj-2" hasGitProject={true} />,
    );

    expect(screen.getByTestId("workflow-editor-name-input")).toHaveValue(
      "My Release Flow",
    );
    expect(screen.getByTestId("workflow-editor-save-target")).toHaveTextContent(
      "cloud-workers · .helix/workflows/my-release-flow.yaml",
    );

    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    const yaml = (
      screen.getByTestId("workflow-yaml-textarea") as HTMLTextAreaElement
    ).value;
    expect(yaml).toContain("id: my-release-flow");
    expect(yaml).toContain("name: My Release Flow");
  });

  it("shows the preselected project and repo save target when created from a project context", () => {
    const project: Project = {
      id: "proj-1",
      name: "helix-acp",
      description: "",
      instructions: "",
      working_dir: "C:/dev/helix-acp",
      default_agent_connection_id: "agent-claude",
      default_config_options: "{}",
      permission_policy: "ask",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        projectId="proj-1"
        projects={[project]}
        hasGitProject={true}
        initialTitle="Team Release"
      />,
    );

    expect(screen.getByTestId("workflow-editor-project-select")).toHaveTextContent(
      "helix-acp",
    );
    expect(screen.getByTestId("workflow-editor-save-target")).toHaveTextContent(
      "helix-acp · .helix/workflows/",
    );
    expect(screen.getByTestId("workflow-editor-save-target")).toHaveTextContent(
      ".yaml",
    );
    expect(screen.getByTestId("workflow-save-btn")).not.toBeDisabled();
    expect(
      screen.queryByTestId("workflow-editor-project-required-hint"),
    ).not.toBeInTheDocument();
  });

  it("keeps the existing workflow's project locked when editing and shows its chip and save target path", () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        projectId={null}
        hasGitProject={false}
        projects={[
          {
            id: "proj-1",
            name: "helix-acp",
            description: "",
            instructions: "",
            working_dir: "C:/dev/helix-acp",
            default_agent_connection_id: null,
            default_config_options: "{}",
            permission_policy: "ask",
            created_at: "2026-01-01T00:00:00Z",
            updated_at: "2026-01-01T00:00:00Z",
          },
        ]}
      />,
    );

    expect(screen.queryByTestId("workflow-editor-project-select")).not.toBeInTheDocument();
    const chip = screen.getByTestId("workflow-editor-project-chip");
    expect(chip).toHaveTextContent("helix-acp");
    expect(chip).toHaveAttribute("data-project-id", "proj-1");
    expect(screen.getByTestId("workflow-editor-save-target")).toHaveTextContent(
      "helix-acp · .helix/workflows/feature-ship.yaml",
    );
    expect(screen.getByTestId("workflow-save-btn")).not.toBeDisabled();
  });

  it("handles read-only Built-in Blueprints by showing fork notice, hiding Delete, and saving an editable copy", async () => {
    const onSaved = vi.fn();

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={blueprintRecord}
        hasGitProject={true}
        projectId="proj-1"
        onSaved={onSaved}
      />,
    );

    expect(
      screen.getByTestId("workflow-editor-readonly-notice"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("workflow-delete-btn")).not.toBeInTheDocument();
    expect(screen.getByTestId("workflow-save-btn")).toHaveTextContent(
      "Save as Copy",
    );

    fireEvent.click(screen.getByTestId("workflow-save-btn"));
    await waitFor(() => {
      expect(saveWorkflowMock).toHaveBeenCalledWith(
        expect.objectContaining({
          targetScope: "repo",
          projectId: "proj-1",
          slug: "design-mockup-build",
          workflowId: null,
        }),
      );
    });
    expect(onSaved).toHaveBeenCalled();
  });

  it("supports inline Delete confirmation for existing non-readonly workflows", async () => {
    const onDeleted = vi.fn();
    const onClose = vi.fn();

    render(
      <WorkflowEditorModal
        open={true}
        onClose={onClose}
        initialRecord={repoRecord}
        hasGitProject={true}
        projectId="proj-1"
        onDeleted={onDeleted}
      />,
    );

    fireEvent.click(screen.getByTestId("workflow-delete-btn"));
    expect(
      screen.getByTestId("workflow-editor-delete-banner"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("workflow-confirm-delete-btn"),
    ).toBeInTheDocument();

    // Cancel hides confirmation
    fireEvent.click(screen.getByTestId("workflow-cancel-delete-btn"));
    expect(
      screen.queryByTestId("workflow-confirm-delete-btn"),
    ).not.toBeInTheDocument();

    // Re-open and confirm delete
    fireEvent.click(screen.getByTestId("workflow-delete-btn"));
    fireEvent.click(screen.getByTestId("workflow-confirm-delete-btn"));

    await waitFor(() => {
      expect(deleteWorkflowMock).toHaveBeenCalledWith(
        "repo:feature-ship",
        "proj-1",
      );
    });
    expect(onDeleted).toHaveBeenCalledWith("repo:feature-ship");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hydrates Visual DAG from initialYaml (Import YAML / Save as Workflow flow) and edits workflow slug via metadata bar", async () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialYaml={sampleYaml}
        initialSlug="extracted-ship"
        initialTitle="Extracted Ship"
        hasGitProject={true}
        projectId="proj-1"
      />,
    );

    await waitFor(() => {
      expect(validateWorkflowMock).toHaveBeenCalledWith(
        sampleYaml,
        "yaml",
        "proj-1",
        "repo",
      );
    });

    // Hydrated stages appear in Visual canvas
    expect(screen.getByTestId("dag-step-card-spec")).toBeInTheDocument();

    // Open metadata bar and update slug
    fireEvent.click(screen.getByTestId("workflow-editor-settings-toggle"));
    const slugInput = screen.getByTestId("workflow-editor-slug-input");
    fireEvent.change(slugInput, { target: { value: "custom-release-flow" } });

    expect(screen.getByTestId("workflow-editor-path-chip")).toHaveTextContent(
      "custom-release-flow.yaml",
    );
  });

  it("replaces the empty-canvas Add Stage CTA with Fix in YAML when imported YAML is out of sync", async () => {
    validateWorkflowMock.mockResolvedValueOnce({
      valid: false,
      diagnostics: [
        {
          path: "stages",
          line: 5,
          severity: "error",
          code: "YAML_PARSE_ERROR",
          message: "Invalid YAML",
        },
      ],
      definition: null,
    } satisfies WorkflowValidationResult);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialYaml={"apiVersion: helix.workflow/v1\nid: broken\nstages: [\n"}
        initialSlug="broken"
        hasGitProject={true}
        projectId="proj-1"
      />,
    );

    const fixBtn = await screen.findByTestId("workflow-empty-fix-in-yaml-btn");
    expect(fixBtn).toHaveTextContent("Fix in YAML");
    expect(screen.getByTestId("workflow-add-stage-btn")).toBeDisabled();
    // Only the disabled header toolbar CTA remains; the canvas empty state no longer offers it.
    expect(screen.getAllByRole("button", { name: "+ Add Stage" })).toHaveLength(
      1,
    );

    fireEvent.click(fixBtn);
    expect(screen.getByTestId("workflow-mode-yaml-btn")).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("converts step kind via SearchableConfigSelect and switches mobile tabs cleanly", async () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        hasGitProject={true}
        workerNodes={sampleWorkers}
      />,
    );

    // Select first agent step and convert kind to Shell Check via SearchableConfigSelect
    fireEvent.click(screen.getByTestId("dag-step-card-spec"));
    fireEvent.click(screen.getByTestId("inspector-step-kind-select"));
    const listbox = screen.getByRole("listbox", {
      name: /Step Kind options/i,
    });
    fireEvent.click(within(listbox).getByText("Shell Check"));

    expect(screen.getByTestId("dag-step-card-spec")).toHaveAttribute(
      "data-step-kind",
      "check",
    );
    expect(
      screen.getByTestId("inspector-check-command-input"),
    ).toBeInTheDocument();

    // Mobile tab switching (Visual -> Inspector -> YAML)
    fireEvent.click(screen.getByTestId("workflow-mobile-tab-inspector"));
    expect(screen.getByTestId("workflow-mobile-tab-inspector")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.click(screen.getByTestId("workflow-mobile-tab-yaml"));
    expect(screen.getByTestId("workflow-mobile-tab-yaml")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const yamlArea = screen.getByTestId(
      "workflow-yaml-textarea",
    ) as HTMLTextAreaElement;
    expect(yamlArea.value).toContain("kind: check");
  });

  it("keeps the mobile YAML tab and pane synchronized with desktop mode switches and viewport resizes", () => {
    const originalMatchMedia = window.matchMedia;
    let listener: ((event: MediaQueryListEvent) => void) | null = null;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: (
        _type: string,
        cb: (event: MediaQueryListEvent) => void,
      ) => {
        listener = cb;
      },
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
    try {
      render(
        <WorkflowEditorModal
          open={true}
          onClose={vi.fn()}
          initialRecord={repoRecord}
          hasGitProject={true}
          workerNodes={sampleWorkers}
        />,
      );

      const yamlTab = screen.getByTestId("workflow-mobile-tab-yaml");
      const visualTab = screen.getByTestId("workflow-mobile-tab-visual");
      const dagPane = screen.getByTestId("workflow-editor-dag-canvas")
        .parentElement as HTMLElement;
      const yamlPane = screen.getByTestId("workflow-editor-yaml-pane")
        .parentElement as HTMLElement;

      expect(visualTab).toHaveAttribute("aria-selected", "true");
      expect(dagPane.className.split(/\s+/)).toContain("block");
      expect(yamlPane.className.split(/\s+/)).toContain("hidden");

      // Desktop Visual -> YAML switch also activates the mobile YAML pane.
      fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
      expect(screen.getByTestId("workflow-mode-yaml-btn")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(yamlTab).toHaveAttribute("aria-selected", "true");
      expect(visualTab).toHaveAttribute("aria-selected", "false");
      expect(dagPane.className.split(/\s+/)).toContain("hidden");
      expect(yamlPane.className.split(/\s+/)).toContain("block");
      expect(yamlPane.className.split(/\s+/)).not.toContain("lg:hidden");

      // Returning to Visual restores both mobile and desktop state.
      fireEvent.click(visualTab);
      expect(screen.getByTestId("workflow-mode-visual-btn")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(visualTab).toHaveAttribute("aria-selected", "true");
      expect(dagPane.className.split(/\s+/)).not.toContain("hidden");
      expect(yamlPane.className.split(/\s+/)).toContain("hidden");

      // Resizing to a mobile viewport while desktop viewMode is YAML
      // re-synchronizes the mobile tab even if another mobile tab was active.
      fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
      fireEvent.click(screen.getByTestId("workflow-mobile-tab-inspector"));
      expect(
        screen.getByTestId("workflow-mobile-tab-inspector"),
      ).toHaveAttribute("aria-selected", "true");
      act(() => {
        listener?.({ matches: false } as MediaQueryListEvent);
      });
      expect(yamlTab).toHaveAttribute("aria-selected", "true");
      expect(visualTab).toHaveAttribute("aria-selected", "false");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("soft-wraps YAML lines by default and exposes a word-wrap toggle", () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        hasGitProject={true}
        workerNodes={sampleWorkers}
      />,
    );

    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    const toggle = screen.getByTestId("workflow-yaml-wrap-toggle");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(toggle).toHaveTextContent("Wrap: On");
    const textarea = screen.getByTestId("workflow-yaml-textarea");
    let classes = textarea.className.split(/\s+/);
    expect(classes).toContain("whitespace-pre-wrap");
    expect(classes).toContain("break-words");
    expect(classes).not.toContain("whitespace-pre");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).toHaveTextContent("Wrap: Off");
    classes = textarea.className.split(/\s+/);
    expect(classes).toContain("whitespace-pre");
    expect(classes).not.toContain("whitespace-pre-wrap");
  });

  it("prevents clobbering unsynced invalid YAML, flushes validation on YAML -> Split & Mobile Inspector, respects markdown format, and guards unsaved changes", async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();

    const markdownRecord: WorkflowRecord = {
      ...repoRecord,
      summary: {
        ...repoRecord.summary,
        format: "markdown",
        relativePath: ".helix/workflows/feature-ship.md",
      },
      rawContent: "---\napiVersion: helix.workflow/v1\nid: feature-ship\n---\n## Step\n",
    };

    render(
      <WorkflowEditorModal
        open={true}
        onClose={onClose}
        initialRecord={markdownRecord}
        hasGitProject={true}
        projectId="proj-1"
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Respects markdown format in validation and path chip
    expect(validateWorkflowMock).toHaveBeenCalledWith(
      markdownRecord.rawContent,
      "markdown",
      "proj-1",
      "repo",
    );
    expect(screen.getByTestId("workflow-editor-path-chip")).toHaveTextContent(
      "feature-ship.md",
    );

    // Switch to YAML and enter invalid content
    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    validateWorkflowMock.mockClear();
    validateWorkflowMock.mockResolvedValueOnce({
      valid: false,
      diagnostics: [
        {
          path: "root",
          line: 2,
          severity: "error",
          code: "SYNTAX_ERROR",
          message: "Unexpected token",
        },
      ],
      definition: null,
    } satisfies WorkflowValidationResult);

    const brokenText = "---\nbad: [yaml\n";
    fireEvent.change(screen.getByTestId("workflow-yaml-textarea"), {
      target: { value: brokenText },
    });

    // Switching YAML -> Split flushes pending debounced validation immediately
    fireEvent.click(screen.getByTestId("workflow-mode-split-btn"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(validateWorkflowMock).toHaveBeenCalledWith(
      brokenText,
      "markdown",
      "proj-1",
      "repo",
    );

    // Out-of-sync banner shown, Format YAML disabled, rawYaml preserved intact
    expect(
      screen.getByTestId("workflow-editor-yaml-out-of-sync-banner"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("workflow-format-yaml-btn")).toBeDisabled();
    expect(
      (screen.getByTestId("workflow-yaml-textarea") as HTMLTextAreaElement)
        .value,
    ).toBe(brokenText);

    // Editing again and tapping Mobile Inspector tab also flushes validation
    validateWorkflowMock.mockClear();
    validateWorkflowMock.mockResolvedValueOnce({
      valid: true,
      diagnostics: [],
      definition: sampleDefinition,
    } satisfies WorkflowValidationResult);

    const fixedMd = "---\napiVersion: helix.workflow/v1\nid: feature-ship\n---\n";
    fireEvent.change(screen.getByTestId("workflow-yaml-textarea"), {
      target: { value: fixedMd },
    });
    fireEvent.click(screen.getByTestId("workflow-mobile-tab-inspector"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(validateWorkflowMock).toHaveBeenCalledWith(
      fixedMd,
      "markdown",
      "proj-1",
      "repo",
    );

    // Saving preserves markdown format
    fireEvent.click(screen.getByTestId("workflow-save-btn"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(saveWorkflowMock).toHaveBeenCalledWith(
      expect.objectContaining({
        format: "markdown",
        rawContent: fixedMd,
      }),
    );

    vi.useRealTimers();
  });

  it("shows unsaved-changes discard confirmation when closing a dirty editor and keeps Step Inspector mounted when clearing Step ID", async () => {
    const onClose = vi.fn();

    const loopWithPostFix: WorkflowDefinition = {
      ...sampleDefinition,
      stages: sampleDefinition.stages.map((stage) => ({
        ...stage,
        steps: stage.steps.map((step) =>
          step.id === "review_fix"
            ? {
                ...step,
                postFixCheck: {
                  kind: "check",
                  title: "Post-Fix Check",
                  command: "pnpm test",
                  expect: "output_matches",
                  pattern: "PASS",
                  timeoutSeconds: 180,
                  targetNodeId: "node-linux-1",
                },
              }
            : step,
        ),
      })),
    };

    render(
      <WorkflowEditorModal
        open={true}
        onClose={onClose}
        initialRecord={{
          ...repoRecord,
          definition: loopWithPostFix,
          rawContent: serializeWorkflowDefinitionToYaml(loopWithPostFix),
        }}
        hasGitProject={true}
        projectId="proj-1"
      />,
    );

    // Select loop step & edit postFixCheck command -> preserves pattern & targetNodeId
    fireEvent.click(screen.getByTestId("dag-step-card-review_fix"));
    const postFixInput = screen.getByTestId("inspector-loop-postfix-input");
    fireEvent.change(postFixInput, { target: { value: "pnpm test --run" } });

    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    const yamlVal = (
      screen.getByTestId("workflow-yaml-textarea") as HTMLTextAreaElement
    ).value;
    expect(yamlVal).toContain("command: pnpm test --run");
    expect(yamlVal).toContain("pattern: PASS");
    expect(yamlVal).toContain("targetNodeId: node-linux-1");

    // Switch back to Visual and temporarily clear Step ID -> inspector stays mounted!
    fireEvent.click(screen.getByTestId("workflow-mode-visual-btn"));
    const stepIdInput = screen.getByTestId(
      "inspector-step-id-input",
    ) as HTMLInputElement;
    fireEvent.change(stepIdInput, { target: { value: "" } });
    expect(screen.getByTestId("inspector-step-id-input")).toBeInTheDocument();
    expect(stepIdInput.value).toBe("");
    fireEvent.change(stepIdInput, { target: { value: "quality_gate_loop" } });
    expect(stepIdInput.value).toBe("quality_gate_loop");

    // Editor is dirty -> clicking Close prompts discard confirmation instead of closing immediately
    fireEvent.click(screen.getByTestId("workflow-editor-close-btn"));
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.getByTestId("workflow-editor-unsaved-banner"),
    ).toBeInTheDocument();

    // Keep Editing dismisses banner without closing
    fireEvent.click(screen.getByTestId("workflow-cancel-discard-btn"));
    expect(
      screen.queryByTestId("workflow-editor-unsaved-banner"),
    ).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Pressing Escape prompts again, then Discard closes
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.getByTestId("workflow-editor-unsaved-banner"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("workflow-confirm-discard-btn"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("auto-opens inline AI Workflow Builder via initialAiBuilderOpen, supports starter chips, agent selection, generation without auto-save, stack pills, repair badge, and 1-click Undo/Revert", async () => {
    const generatedDef: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "ci-approval-release",
      name: "CI Approval Release",
      description: "Run repo checks, pause for human approval, summarize release.",
      version: 1,
      category: "release",
      mode: "strict",
      stages: [
        {
          id: "ci_checks",
          name: "CI Checks",
          steps: [
            {
              id: "run_ci",
              kind: "check",
              title: "Run Cargo & Vitest",
              command: "cargo nextest run --workspace && pnpm test",
              expect: "exit_0",
            },
          ],
        },
        {
          id: "release_gate",
          name: "Approval Gate",
          steps: [
            {
              id: "approve_release",
              kind: "human_gate",
              title: "Approve Release",
              prompt: "Approve release after verifying checks.",
            },
          ],
        },
      ],
    };
    const generatedYaml = serializeWorkflowDefinitionToYaml(generatedDef);

    generateWorkflowWithAiMock.mockResolvedValueOnce({
      rawContent: generatedYaml,
      format: "yaml",
      definition: generatedDef,
      diagnostics: [],
      valid: true,
      summary: "Built a 2-stage CI checks + approval gate workflow.",
      repairAttempts: 1,
      stackSignals: ["Rust (Cargo)", "Node (pnpm)"],
      outcome: "generated",
      suggestions: [],
    } satisfies GeneratedWorkflowResult);

    const onClose = vi.fn();
    render(
      <WorkflowEditorModal
        open={true}
        onClose={onClose}
        projectId="proj-1"
        hasGitProject={true}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
        initialAiBuilderOpen={true}
      />,
    );

    // AI Builder chat panel is auto-expanded in Generate ("New Draft") mode
    const aiPanel = screen.getByTestId("workflow-ai-builder-panel");
    expect(aiPanel).toBeInTheDocument();
    expect(aiPanel).not.toHaveAttribute("hidden");
    expect(screen.getByTestId("workflow-ai-mode-badge")).toHaveTextContent(
      "New Draft",
    );
    expect(screen.getByTestId("workflow-ai-empty-state")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-ai-submit-btn")).toHaveAttribute(
      "aria-label",
      "Generate",
    );

    // Zero native <select> and zero nested <button> elements
    expect(document.body.querySelectorAll("select")).toHaveLength(0);
    expect(document.body.querySelectorAll("button button")).toHaveLength(0);

    // Capture initial pre-generation YAML so we can verify exact 1-click Undo/Revert
    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    const initialYamlSnapshot = (
      screen.getByTestId("workflow-yaml-textarea") as HTMLTextAreaElement
    ).value;
    fireEvent.click(screen.getByTestId("workflow-mode-visual-btn"));

    // Select Codex CLI via the unified composer model picker.
    const aiPickerTrigger = within(aiPanel).getByTestId(
      "unified-model-picker-trigger",
    );
    fireEvent.click(aiPickerTrigger);
    const aiPickerDialog = screen.getByRole("dialog", {
      name: /Agent and model selector/i,
    });
    fireEvent.click(
      within(aiPickerDialog).getByRole("button", { name: "Agent Codex CLI" }),
    );
    await waitFor(() => {
      expect(within(aiPickerDialog).getByText("GPT-5 Codex")).toBeInTheDocument();
    });
    fireEvent.click(aiPickerTrigger);

    // Click quick starter chip and submit via Ctrl+Enter
    fireEvent.click(screen.getByTestId("workflow-ai-starter-ci-gate"));
    const promptTextarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;
    expect(promptTextarea.value).toContain("human approval gate");

    fireEvent.keyDown(promptTextarea, { key: "Enter", ctrlKey: true });

    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledWith({
        projectId: "proj-1",
        prompt: promptTextarea.value,
        currentYaml: null,
        format: "yaml",
        agentConnectionId: "agent-codex",
        configOptions: { model: "gpt-5-codex" },
        attachments: [],
        requestId: expect.any(String),
        clarifyFirst: true,
      });
    });

    // Result card renders in chat without touching the editor until Apply
    const resultCard = await screen.findByTestId("workflow-ai-result-card");
    expect(
      screen.queryByTestId("dag-step-card-run_ci"),
    ).not.toBeInTheDocument();
    expect(resultCard).toHaveTextContent("CI Approval Release");
    expect(resultCard).toHaveTextContent("2 stages");
    expect(resultCard).toHaveTextContent("2 steps");
    expect(screen.getByTestId("workflow-ai-result-summary")).toHaveTextContent(
      "Built a 2-stage CI checks + approval gate workflow.",
    );
    expect(screen.getByTestId("workflow-ai-stack-signals")).toHaveTextContent(
      "Rust (Cargo)",
    );
    expect(screen.getByTestId("workflow-ai-stack-signals")).toHaveTextContent(
      "Node (pnpm)",
    );
    expect(screen.getByTestId("workflow-ai-repair-badge")).toHaveTextContent(
      "Auto-repaired (1 pass)",
    );
    expect(screen.getByTestId("workflow-ai-mode-badge")).toHaveTextContent(
      "New Draft",
    );

    // Applying inserts the draft into the editor and switches to Refine mode
    fireEvent.click(screen.getByTestId("workflow-ai-apply-btn"));
    expect(
      screen.getByTestId("dag-step-card-run_ci"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("dag-step-card-approve_release"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("workflow-ai-apply-btn")).toHaveTextContent(
      "Applied to editor",
    );
    expect(screen.getByTestId("workflow-ai-mode-badge")).toHaveTextContent(
      "Refining Current",
    );

    // Never auto-saves!
    expect(saveWorkflowMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("workflow-editor-close-btn"));
    expect(
      screen.getByTestId("workflow-editor-unsaved-banner"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("workflow-cancel-discard-btn"));

    // 1-click Undo / Revert restores exact pre-generation YAML & clean state
    fireEvent.click(screen.getByTestId("workflow-ai-undo-btn"));
    expect(screen.getByTestId("workflow-ai-result-card")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-ai-apply-btn")).toHaveTextContent(
      "Insert workflow",
    );
    expect(screen.getByTestId("workflow-ai-reverted-banner")).toHaveTextContent(
      "Reverted to previous workflow draft.",
    );
    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    expect(
      (screen.getByTestId("workflow-yaml-textarea") as HTMLTextAreaElement)
        .value,
    ).toBe(initialYamlSnapshot);

    // Editor is clean again after reverting -> close closes immediately without unsaved prompt
    fireEvent.click(screen.getByTestId("workflow-editor-close-btn"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("refines an existing workflow by passing currentYaml, collapses on Escape without closing modal, and handles errors and cancellation", async () => {
    const refinedDef: WorkflowDefinition = {
      ...sampleDefinition,
      name: "Feature Ship Pipeline (Refined)",
      stages: [
        ...sampleDefinition.stages,
        {
          id: "post_ship_check",
          name: "Post-Ship Check",
          steps: [
            {
              id: "smoke_test",
              kind: "check",
              title: "Smoke Test",
              command: "pnpm run build",
              expect: "exit_0",
            },
          ],
        },
      ],
    };
    const refinedYaml = serializeWorkflowDefinitionToYaml(refinedDef);

    const onClose = vi.fn();
    render(
      <WorkflowEditorModal
        open={true}
        onClose={onClose}
        initialRecord={repoRecord}
        projectId="proj-1"
        hasGitProject={true}
        agentConnections={sampleAgents}
      />,
    );

    // Collapsed by default when editing an existing workflow
    expect(screen.getByTestId("workflow-ai-builder-panel")).toHaveAttribute(
      "hidden",
    );

    // Open via header toggle button -> Refine mode
    fireEvent.click(screen.getByTestId("workflow-ai-builder-toggle"));
    expect(screen.getByTestId("workflow-ai-builder-panel")).not.toHaveAttribute(
      "hidden",
    );
    expect(screen.getByTestId("workflow-ai-mode-badge")).toHaveTextContent(
      "Refining Current",
    );
    expect(screen.getByTestId("workflow-ai-submit-btn")).toHaveAttribute(
      "aria-label",
      "Refine",
    );

    // Escape inside prompt textarea collapses AI panel WITHOUT closing modal
    const promptTextarea = screen.getByTestId("workflow-ai-prompt-textarea");
    fireEvent.keyDown(promptTextarea, { key: "Escape" });
    expect(screen.getByTestId("workflow-ai-builder-panel")).toHaveAttribute(
      "hidden",
    );
    expect(onClose).not.toHaveBeenCalled();

    // Re-open AI builder and test error handling
    fireEvent.click(screen.getByTestId("workflow-ai-builder-toggle"));
    generateWorkflowWithAiMock.mockRejectedValueOnce(
      new Error("Agent timed out"),
    );

    fireEvent.change(screen.getByTestId("workflow-ai-prompt-textarea"), {
      target: { value: "Add a smoke test stage at the end" },
    });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("workflow-ai-error")).toHaveTextContent(
        "AI generation failed: Agent timed out",
      );
    });
    expect(generateWorkflowWithAiMock).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        prompt: "Add a smoke test stage at the end",
        currentYaml: sampleYaml,
        requestId: expect.any(String),
      }),
    );

    // Test Cancel during an in-flight request ignores late response
    let resolveLate!: (value: GeneratedWorkflowResult) => void;
    generateWorkflowWithAiMock.mockImplementationOnce(
      () =>
        new Promise<GeneratedWorkflowResult>((resolve) => {
          resolveLate = resolve;
        }),
    );

    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));
    expect(screen.getByTestId("workflow-ai-cancel-btn")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("workflow-ai-cancel-btn"));
    expect(
      screen.queryByTestId("workflow-ai-cancel-btn"),
    ).not.toBeInTheDocument();

    // Late resolution must be ignored
    await act(async () => {
      resolveLate({
        rawContent: refinedYaml,
        format: "yaml",
        definition: refinedDef,
        diagnostics: [],
        valid: true,
        summary: "Should be ignored after cancel",
        repairAttempts: 0,
        stackSignals: [],
        outcome: "generated",
        suggestions: [],
      });
      await Promise.resolve();
    });
    expect(
      screen.queryByTestId("dag-step-card-smoke_test"),
    ).not.toBeInTheDocument();

    // Submit again and let refine succeed
    generateWorkflowWithAiMock.mockResolvedValueOnce({
      rawContent: refinedYaml,
      format: "yaml",
      definition: refinedDef,
      diagnostics: [],
      valid: true,
      summary: "Added post-ship smoke test check stage.",
      repairAttempts: 0,
      stackSignals: ["Node (pnpm)"],
      outcome: "generated",
      suggestions: [],
    } satisfies GeneratedWorkflowResult);

    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));

    await screen.findByTestId("workflow-ai-result-card");
    expect(
      screen.queryByTestId("dag-step-card-smoke_test"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("workflow-ai-apply-btn"));
    expect(
      screen.getByTestId("dag-step-card-smoke_test"),
    ).toBeInTheDocument();

    // Undo restores original workflow YAML cleanly
    fireEvent.click(screen.getByTestId("workflow-ai-undo-btn"));
    expect(
      screen.queryByTestId("dag-step-card-smoke_test"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    expect(
      (screen.getByTestId("workflow-yaml-textarea") as HTMLTextAreaElement)
        .value,
    ).toBe(sampleYaml);
  });

  it("toggles full-screen maximized mode via the header button with accessible aria-pressed and aria-label", () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        hasGitProject={true}
        projectId="proj-1"
      />,
    );

    const backdrop = screen.getByTestId("workflow-editor-backdrop");
    const modal = screen.getByTestId("workflow-editor-modal");
    const maxBtn = screen.getByTestId("workflow-editor-maximize-btn");

    // Default centered modal state
    expect(maxBtn).toHaveAttribute("aria-pressed", "false");
    expect(maxBtn).toHaveAttribute("aria-label", "Maximize workflow editor");
    expect(maxBtn).toHaveAttribute("title", "Maximize workflow editor");
    expect(modal).toHaveAttribute("data-maximized", "false");
    expect(modal.className).toContain("sm:max-w-[1380px]");
    expect(modal.className).toContain("sm:rounded-2xl");
    expect(backdrop.className).toContain("sm:p-3");

    // Maximize -> full viewport, no backdrop padding
    fireEvent.click(maxBtn);
    expect(maxBtn).toHaveAttribute("aria-pressed", "true");
    expect(maxBtn).toHaveAttribute("aria-label", "Exit full screen");
    expect(maxBtn).toHaveAttribute("title", "Exit full screen");
    expect(modal).toHaveAttribute("data-maximized", "true");
    expect(modal.className).toContain("w-screen");
    expect(modal.className).toContain("h-screen");
    expect(modal.className).toContain("max-w-none");
    expect(modal.className).toContain("max-h-none");
    expect(modal.className).toContain("rounded-none");
    expect(modal.className).toContain("border-0");
    expect(backdrop.className).not.toContain("sm:p-3");

    // Click again -> restores centered sizing
    fireEvent.click(maxBtn);
    expect(maxBtn).toHaveAttribute("aria-pressed", "false");
    expect(maxBtn).toHaveAttribute("aria-label", "Maximize workflow editor");
    expect(modal).toHaveAttribute("data-maximized", "false");
    expect(modal.className).toContain("sm:max-w-[1380px]");
    expect(backdrop.className).toContain("sm:p-3");
  });

  it("renders long parallel lane titles on their own line below kind and role badges", () => {
    const longParallelDef: WorkflowDefinition = {
      ...sampleDefinition,
      stages: [
        {
          id: "parallel_impl",
          name: "Parallel Implementation",
          steps: [
            {
              id: "impl_rust_backend",
              kind: "agent",
              title: "Implement Rust Backend & Integration Tests",
              role: "backend_engineer",
              useWorktree: true,
              prompt: "Implement backend and tests.",
            },
            {
              id: "impl_react_frontend",
              kind: "agent",
              title: "Implement React Frontend & Vitest Coverage",
              role: "frontend_engineer",
              useWorktree: true,
              prompt: "Implement frontend and tests.",
            },
          ],
        },
      ],
    };

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={{
          ...repoRecord,
          definition: longParallelDef,
          rawContent: serializeWorkflowDefinitionToYaml(longParallelDef),
        }}
        hasGitProject={true}
        projectId="proj-1"
      />,
    );

    const headerRow = screen.getByTestId("dag-step-header-impl_rust_backend");
    expect(headerRow.className).toContain("flex");
    expect(headerRow.className).toContain("justify-between");
    expect(headerRow.className).toContain("min-w-0");

    const titleWrapper = headerRow.firstElementChild as HTMLElement;
    expect(titleWrapper.className).toContain("min-w-0");
    expect(titleWrapper.className).toContain("flex-1");

    const titlePill = titleWrapper.firstElementChild as HTMLElement;
    expect(titlePill).toHaveTextContent("Agent");
    expect(titlePill.className).toContain("min-w-0");
    expect(titlePill.className).toContain("overflow-hidden");
    expect(titlePill.className).not.toContain("shrink-0");

    const roleBadge = screen.getByTestId("dag-step-role-impl_rust_backend");
    expect(roleBadge).toHaveTextContent("Backend Engineer");
    expect(roleBadge).toHaveAttribute("title", "Backend Engineer");
    expect(roleBadge.className).toContain("shrink-0");
    expect(roleBadge.className).toContain("max-w-[45%]");
    expect(roleBadge.className).toContain("overflow-hidden");
    expect(roleBadge.firstElementChild?.className).toContain("truncate");

    const titleLine = within(
      screen.getByTestId("dag-step-card-impl_rust_backend"),
    ).getByText("Implement Rust Backend & Integration Tests");
    expect(titleLine.className).toContain("break-words");
    expect(titleLine.className).not.toContain("truncate");
  });

  it("computes inter-row bridge geometry from the stage column count", () => {
    const twoColumns = computeStageBridgeGeometry(2);
    expect(twoColumns.leftX).toBe(199.5);
    expect(twoColumns.rightX).toBe(620.5);
    expect(twoColumns.pathD).toBe(
      "M 620.5 0 L 620.5 10 Q 620.5 15 610.5 15 L 209.5 15 Q 199.5 15 199.5 20 L 199.5 27",
    );
    expect(twoColumns.arrowPoints).toBe("195.5,23 203.5,23 199.5,28");

    const threeColumns = computeStageBridgeGeometry(3);
    expect(threeColumns.leftX).toBe(129.33);
    expect(threeColumns.rightX).toBe(690.67);
    expect(threeColumns.pathD).toBe(
      "M 690.67 0 L 690.67 10 Q 690.67 15 680.67 15 L 139.33 15 Q 129.33 15 129.33 20 L 129.33 27",
    );
    expect(threeColumns.arrowPoints).toBe("125.33,23 133.33,23 129.33,28");

    // Measured grid width maps 1:1 to the SVG viewBox for exact column centers.
    const measuredTwoColumns = computeStageBridgeGeometry(2, 573.2);
    expect(measuredTwoColumns.leftX).toBe(137.8);
    expect(measuredTwoColumns.rightX).toBe(435.4);
    expect(measuredTwoColumns.pathD).toBe(
      "M 435.4 0 L 435.4 10 Q 435.4 15 425.4 15 L 147.8 15 Q 137.8 15 137.8 20 L 137.8 27",
    );
    expect(measuredTwoColumns.arrowPoints).toBe(
      "133.8,23 141.8,23 137.8,28",
    );
  });

  it("gives the DAG pane a wider share and two-column stage layout in split mode", () => {
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={repoRecord}
        hasGitProject={true}
        projectId="proj-1"
      />,
    );

    const body = screen.getByTestId("workflow-editor-main-body");
    const canvas = screen.getByTestId("workflow-editor-dag-canvas");
    const splitBtn = screen.getByTestId("workflow-mode-split-btn");
    const twoColumnBridge = computeStageBridgeGeometry(2);
    const threeColumnBridge = computeStageBridgeGeometry(3);

    // Split toggle is exposed from xl, matching the three-pane layout breakpoint.
    expect(splitBtn.className).toContain("xl:inline-flex");
    expect(splitBtn.className).not.toContain("2xl:inline-flex");

    // Visual mode keeps the three-column stage layout (six stages -> two rows).
    expect(body.className).toContain(
      "lg:grid-cols-[minmax(0,1fr)_372px]",
    );
    expect(body.className).not.toContain("xl:grid-cols-");
    expect(canvas).toHaveAttribute("data-stage-columns", "3");
    const visualRows = [0, 1].map((idx) =>
      screen.getByTestId(`dag-stage-row-${idx}`),
    );
    expect(screen.queryByTestId("dag-stage-row-2")).toBeNull();
    visualRows.forEach((row) => {
      expect(row.firstElementChild?.className).toContain(
        "md:grid-cols-[minmax(0,1fr)_22px_minmax(0,1fr)_22px_minmax(0,1fr)]",
      );
    });
    expect(
      within(visualRows[0]).getByTestId("dag-stage-col-spec"),
    ).toBeInTheDocument();
    expect(
      within(visualRows[0]).getByTestId("dag-stage-col-sign_off"),
    ).toBeInTheDocument();
    expect(
      within(visualRows[0]).getByTestId("dag-stage-col-parallel_impl"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("dag-stage-bridge-1")).toBeNull();
    const visualBridge = screen.getByTestId("dag-stage-bridge-0");
    expect(visualBridge).toHaveAttribute("viewBox", "0 0 820 28");
    expect(visualBridge.querySelector("path")).toHaveAttribute(
      "d",
      threeColumnBridge.pathD,
    );
    expect(visualBridge.querySelector("polygon")).toHaveAttribute(
      "points",
      threeColumnBridge.arrowPoints,
    );

    // Split mode gives the DAG a larger share (min 520px vs 300px for YAML)
    // and flows stages in two columns so labels have room at 1440x900.
    fireEvent.click(screen.getByTestId("workflow-mode-split-btn"));
    expect(body.className).toContain(
      "xl:grid-cols-[minmax(520px,1.5fr)_minmax(300px,1fr)_356px]",
    );
    expect(canvas).toHaveAttribute("data-stage-columns", "2");
    const splitRows = [0, 1, 2].map((idx) =>
      screen.getByTestId(`dag-stage-row-${idx}`),
    );
    expect(screen.queryByTestId("dag-stage-row-3")).toBeNull();
    splitRows.forEach((row) => {
      const gridClass = row.firstElementChild?.className ?? "";
      expect(gridClass).toContain(
        "md:grid-cols-[minmax(0,1fr)_22px_minmax(0,1fr)]",
      );
      expect(gridClass).not.toContain("_22px_minmax(0,1fr)_22px_");
    });
    expect(
      within(splitRows[0]).getByTestId("dag-stage-col-spec"),
    ).toBeInTheDocument();
    expect(
      within(splitRows[0]).getByTestId("dag-stage-col-sign_off"),
    ).toBeInTheDocument();
    expect(
      within(splitRows[1]).getByTestId("dag-stage-col-parallel_impl"),
    ).toBeInTheDocument();
    expect(
      within(splitRows[1]).getByTestId("dag-stage-col-auto_check"),
    ).toBeInTheDocument();
    expect(
      within(splitRows[2]).getByTestId("dag-stage-col-quality_loop"),
    ).toBeInTheDocument();
    expect(
      within(splitRows[2]).getByTestId("dag-stage-col-ship"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("dag-stage-bridge-2")).toBeNull();
    [0, 1].forEach((idx) => {
      const bridge = screen.getByTestId(`dag-stage-bridge-${idx}`);
      expect(bridge).toHaveAttribute("viewBox", "0 0 820 28");
      expect(bridge.querySelector("path")).toHaveAttribute(
        "d",
        twoColumnBridge.pathD,
      );
      expect(bridge.querySelector("polygon")).toHaveAttribute(
        "points",
        twoColumnBridge.arrowPoints,
      );
    });
    expect(screen.getByTestId("workflow-yaml-textarea")).toBeInTheDocument();

    // Returning to visual mode restores the three-column stage rows and bridges.
    fireEvent.click(screen.getByTestId("workflow-mode-visual-btn"));
    expect(screen.getByTestId("workflow-editor-dag-canvas")).toHaveAttribute(
      "data-stage-columns",
      "3",
    );
    expect(screen.queryByTestId("dag-stage-row-2")).toBeNull();
    expect(screen.queryByTestId("dag-stage-bridge-1")).toBeNull();
    expect(
      screen.getByTestId("dag-stage-bridge-0").querySelector("path"),
    ).toHaveAttribute("d", threeColumnBridge.pathD);
  });

  it("anchors split-mode bridges to the measured stage grid width", () => {
    const originalResizeObserver = window.ResizeObserver;
    const observerCallbacks: ResizeObserverCallback[] = [];
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observerCallbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    window.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;
    try {
      render(
        <WorkflowEditorModal
          open={true}
          onClose={vi.fn()}
          initialRecord={repoRecord}
          hasGitProject={true}
          projectId="proj-1"
        />,
      );
      fireEvent.click(screen.getByTestId("workflow-mode-split-btn"));
      expect(observerCallbacks.length).toBeGreaterThan(0);
      act(() => {
        const entry = {
          contentRect: { width: 573.2 },
        } as unknown as ResizeObserverEntry;
        observerCallbacks.forEach((callback) =>
          callback([entry], {} as ResizeObserver),
        );
      });

      const measuredBridge = computeStageBridgeGeometry(2, 573.2);
      const bridge = screen.getByTestId("dag-stage-bridge-0");
      expect(bridge).toHaveAttribute("viewBox", "0 0 573.2 28");
      expect(bridge.querySelector("path")).toHaveAttribute(
        "d",
        measuredBridge.pathD,
      );
      expect(bridge.querySelector("polygon")).toHaveAttribute(
        "points",
        measuredBridge.arrowPoints,
      );
    } finally {
      window.ResizeObserver = originalResizeObserver;
    }
  });

  it("lets authors pick an agent connection + catalog model for an agent step and previews the effective binding", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "agent-step-bindings",
      name: "Agent Step Bindings",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "impl",
          name: "Implement",
          steps: [
            {
              id: "spec",
              kind: "agent",
              title: "Spec",
              role: "implementer",
              prompt: "Draft the spec.",
            },
          ],
        },
      ],
    };

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    const inspectorPicker = screen.getByTestId("inspector-binding-picker");
    expect(
      within(inspectorPicker).getByTestId("unified-model-picker-trigger"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("inspector-agent-select")).not.toBeInTheDocument();
    expect(screen.queryByTestId("inspector-model-select")).not.toBeInTheDocument();

    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });

    chooseActorAgent("inspector", "Claude Code");
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });
    chooseActorModel("inspector", "Claude Opus 4.5");

    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Claude Code",
      );
      expect(
        screen.getByTestId("inspector-effective-agent-source"),
      ).toHaveTextContent("Step");
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "Claude Opus 4.5",
      );
      expect(
        screen.getByTestId("inspector-effective-model-source"),
      ).toHaveTextContent("Step");
      expect(screen.getByTestId("dag-step-model-spec")).toHaveTextContent(
        "Claude Opus 4.5",
      );
    });

    const yaml = getEditorYaml();
    expect(yaml).toContain("agentKind: claude-code");
    expect(yaml).toContain("agentName: Claude Code");
    expect(yaml).not.toContain("agentConnectionId: agent-claude");
    expect(yaml).toContain("model: claude-opus-4-5");
    expect(document.body.querySelectorAll("select").length).toBe(0);
  });

  it("persists per-substep agent + model overrides for loop evaluator and optimizer", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "loop-binding",
      name: "Loop Binding",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "quality",
          name: "Quality",
          steps: [
            {
              id: "review_fix",
              kind: "loop",
              title: "Review & Fix",
              maxIterations: 3,
              onExhausted: "human_gate",
              evaluator: {
                kind: "agent",
                role: "reviewer",
                prompt: "Evaluate the change.",
              },
              optimizer: {
                kind: "agent",
                role: "implementer",
                prompt: "Fix the findings.",
              },
            },
          ],
        },
      ],
    };

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });

    // Evaluator tab
    chooseActorAgent("inspector", "Claude Code");
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });
    chooseActorModel("inspector", "Claude Opus 4.5");

    // Optimizer tab
    fireEvent.click(screen.getByTestId("inspector-loop-tab-optimizer"));
    chooseActorAgent("inspector", "Codex CLI");
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });
    chooseActorModel("inspector", "GPT-5 Codex");

    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Codex CLI",
      );
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "GPT-5 Codex",
      );
      expect(
        screen.getByTestId("dag-step-evaluator-model-review_fix"),
      ).toHaveTextContent("Claude Opus 4.5");
      expect(
        screen.getByTestId("dag-step-optimizer-model-review_fix"),
      ).toHaveTextContent("GPT-5 Codex");
    });

    const yaml = getEditorYaml();
    const evaluatorIdx = yaml.indexOf("evaluator:");
    const optimizerIdx = yaml.indexOf("optimizer:");
    expect(evaluatorIdx).toBeGreaterThan(-1);
    expect(optimizerIdx).toBeGreaterThan(evaluatorIdx);
    const evaluatorBlock = yaml.slice(evaluatorIdx, optimizerIdx);
    expect(evaluatorBlock).toContain("agentKind: claude-code");
    expect(evaluatorBlock).toContain("agentName: Claude Code");
    expect(evaluatorBlock).toContain("model: claude-opus-4-5");
    const optimizerBlock = yaml.slice(optimizerIdx);
    expect(optimizerBlock).toContain("agentKind: codex");
    expect(optimizerBlock).toContain("agentName: Codex CLI");
    expect(optimizerBlock).toContain("model: gpt-5-codex");
  });

  it("preserves loop step parent agent/model/worker bindings through visual edits and lets authors edit them", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "loop-parent-bindings",
      name: "Loop Parent Bindings",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "quality",
          name: "Quality",
          steps: [
            {
              id: "review_fix",
              kind: "loop",
              title: "Review & Fix",
              role: "reviewer",
              agentConnectionId: "agent-claude",
              model: "remote-model-a",
              targetNodeId: "node-linux-1",
              configOptions: { effort: "high" },
              maxIterations: 2,
              evaluator: {
                kind: "agent",
                role: "reviewer",
                prompt: "Evaluate the change.",
              },
              optimizer: {
                kind: "agent",
                role: "implementer",
                prompt: "Fix the findings.",
              },
            },
          ],
        },
      ],
    };

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        workerNodes={sampleWorkers}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    expect(screen.getByTestId("inspector-loop-parent-binding")).toBeInTheDocument();
    expect(
      screen.queryByTestId("inspector-loop-parent-binding-picker"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("inspector-loop-parent-toggle"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-loop-parent-model-loading"),
      ).not.toBeInTheDocument();
    });
    expect(actorTriggerTitle("inspector-loop-parent")).toContain("Claude Code");
    expect(actorTriggerTitle("inspector-loop-parent")).toContain(
      "Remote Model A",
    );

    // Visual style change must not drop parent loop fields.
    fireEvent.change(screen.getByTestId("inspector-step-title-input"), {
      target: { value: "Review Loop Updated" },
    });
    const yaml = getEditorYaml();
    const loopStart = yaml.indexOf("- id: review_fix");
    const evaluatorStart = yaml.indexOf("evaluator:");
    const parentBlock = yaml.slice(loopStart, evaluatorStart);
    expect(parentBlock).toContain("title: Review Loop Updated");
    expect(parentBlock).toContain("role: reviewer");
    expect(parentBlock).toContain("agentConnectionId: agent-claude");
    expect(parentBlock).toContain("model: remote-model-a");
    expect(parentBlock).toContain("targetNodeId: node-linux-1");
    expect(parentBlock).toContain("effort: high");

    // Parent model picker edits the loop parent binding, not the actor overrides.
    fireEvent.click(screen.getByTestId("workflow-mode-visual-btn"));
    chooseActorModel("inspector-loop-parent", "Remote Model B");
    const updatedYaml = getEditorYaml();
    const updatedLoopStart = updatedYaml.indexOf("- id: review_fix");
    const updatedEvaluatorStart = updatedYaml.indexOf("evaluator:");
    const updatedParentBlock = updatedYaml.slice(
      updatedLoopStart,
      updatedEvaluatorStart,
    );
    expect(updatedParentBlock).toContain("model: remote-model-b");
    expect(updatedParentBlock).toContain("agentConnectionId: agent-claude");
    expect(updatedParentBlock).toContain("targetNodeId: node-linux-1");
    expect(updatedYaml.slice(updatedEvaluatorStart)).not.toContain(
      "model: remote-model-b",
    );
  });

  it("edits workflow-level role bindings (agent, model, config options), supports custom roles, and clears keys", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "role-bindings",
      name: "Role Bindings",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      team: {
        defaultAgentConnectionId: "agent-codex",
        defaultModel: "gpt-5-codex",
      },
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "review",
              kind: "agent",
              title: "Review",
              role: "reviewer",
              prompt: "Review changes.",
            },
            {
              id: "audit",
              kind: "agent",
              title: "Audit",
              role: "security_auditor",
              prompt: "Audit security.",
            },
          ],
        },
      ],
    };

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Codex CLI",
      );
      expect(
        screen.getByTestId("inspector-effective-agent-source"),
      ).toHaveTextContent("Workflow default");
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "GPT-5 Codex",
      );
      expect(
        screen.getByTestId("inspector-effective-model-source"),
      ).toHaveTextContent("Workflow default");
    });

    openRoleBindingsTab();
    expect(screen.getByTestId("workflow-role-bindings")).toBeInTheDocument();
    expect(screen.getByTestId("role-binding-row-reviewer")).toBeInTheDocument();
    expect(
      screen.getByTestId("role-binding-row-security_auditor"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("role-binding-expand-reviewer"));
    expect(
      within(screen.getByTestId("role-binding-reviewer-binding-picker")).getByTestId(
        "unified-model-picker-trigger",
      ),
    ).toBeInTheDocument();
    chooseActorAgent("role-binding-reviewer", "Claude Code");
    await waitFor(() => {
      expect(
        screen.queryByTestId("role-binding-reviewer-model-loading"),
      ).not.toBeInTheDocument();
    });
    chooseActorModel("role-binding-reviewer", "Claude Opus 4.5");

    fireEvent.change(
      screen.getByTestId("role-binding-option-key-input-reviewer"),
      { target: { value: "effort" } },
    );
    fireEvent.change(
      screen.getByTestId("role-binding-option-value-input-reviewer"),
      { target: { value: "high" } },
    );
    fireEvent.click(screen.getByTestId("role-binding-option-add-reviewer"));

    await waitFor(() => {
      expect(
        screen.getByTestId("role-binding-effective-reviewer"),
      ).toHaveTextContent("Claude Code");
      expect(
        screen.getByTestId("role-binding-effective-reviewer"),
      ).toHaveTextContent("Claude Opus 4.5");
      expect(
        screen.getByTestId("inspector-effective-agent-source"),
      ).toHaveTextContent("Role");
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "Claude Opus 4.5",
      );
      expect(
        screen.getByTestId("inspector-effective-model-source"),
      ).toHaveTextContent("Role");
      expect(
        screen.getByTestId("role-binding-option-value-reviewer-effort"),
      ).toHaveValue("high");
    });

    // Custom role not present in any preset.
    fireEvent.click(screen.getByTestId("role-binding-expand-security_auditor"));
    chooseActorAgent("role-binding-security_auditor", "Codex CLI");
    await waitFor(() => {
      expect(
        screen.queryByTestId("role-binding-security_auditor-model-loading"),
      ).not.toBeInTheDocument();
    });
    chooseActorModel("role-binding-security_auditor", "GPT-5 Codex");

    let yaml = getEditorYaml();
    expect(yaml).toMatch(
      /^roles:\n(?:.*\n)*  reviewer:\n    agentKind: claude-code\n    agentName: Claude Code\n    model: claude-opus-4-5\n    configOptions:\n      effort: high$/m,
    );
    expect(yaml).toContain("  security_auditor:");
    expect(yaml).toContain("agentKind: codex");
    expect(yaml).toContain("model: gpt-5-codex");

    fireEvent.click(screen.getByTestId("workflow-mode-visual-btn"));
    fireEvent.click(screen.getByTestId("role-binding-clear-reviewer"));
    yaml = getEditorYaml();
    const rolesBlock = yaml.slice(
      yaml.indexOf("roles:"),
      yaml.indexOf("stages:"),
    );
    expect(rolesBlock).not.toContain("reviewer:");
    expect(rolesBlock).toContain("security_auditor:");

    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Codex CLI",
      );
      expect(
        screen.getByTestId("inspector-effective-agent-source"),
      ).toHaveTextContent("Workflow default");
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "GPT-5 Codex",
      );
    });
  });

  it("previews preset-role, default-agent, and workflow-default sources and edits workflow defaults from the meta bar", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "source-previews",
      name: "Source Previews",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      team: { preset: "preset-agents" },
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "review",
              kind: "agent",
              title: "Review",
              role: "reviewer",
              prompt: "Review changes.",
            },
            {
              id: "audit",
              kind: "agent",
              title: "Audit",
              role: "auditor",
              prompt: "Audit changes.",
            },
          ],
        },
      ],
    };

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[bindingPreset, ...samplePresets]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Codex CLI",
      );
      expect(
        screen.getByTestId("inspector-effective-agent-source"),
      ).toHaveTextContent("Preset");
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "GPT-5 Codex",
      );
      expect(
        screen.getByTestId("inspector-effective-model-source"),
      ).toHaveTextContent("Preset");
      expect(screen.getByTestId("dag-step-model-review")).toHaveTextContent(
        "GPT-5 Codex",
      );
    });

    fireEvent.click(screen.getByTestId("dag-step-card-audit"));
    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Claude Code",
      );
      expect(
        screen.getByTestId("inspector-effective-agent-source"),
      ).toHaveTextContent("Default");
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "Runtime default",
      );
      expect(
        screen.getByTestId("inspector-effective-model-source"),
      ).toHaveTextContent("Default");
      expect(screen.getByTestId("dag-step-model-audit")).toHaveTextContent(
        "Default model",
      );
    });

    fireEvent.click(screen.getByTestId("workflow-editor-settings-toggle"));
    chooseActorAgent("workflow-meta-default", "Codex CLI");
    await waitFor(() => {
      expect(
        screen.queryByTestId("workflow-meta-default-model-loading"),
      ).not.toBeInTheDocument();
    });
    chooseActorModel("workflow-meta-default", "GPT-5 Codex");

    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Codex CLI",
      );
      expect(
        screen.getByTestId("inspector-effective-agent-source"),
      ).toHaveTextContent("Workflow default");
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "GPT-5 Codex",
      );
      expect(
        screen.getByTestId("inspector-effective-model-source"),
      ).toHaveTextContent("Workflow default");
    });

    const yaml = getEditorYaml();
    expect(yaml).toContain("defaultAgentKind: codex");
    expect(yaml).toContain("defaultAgentName: Codex CLI");
    expect(yaml).toContain("defaultModel: gpt-5-codex");
  });

  it("passes projectId to validateWorkflow and surfaces catalog errors + warnings in diagnostics and the selected step inspector", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "catalog-diagnostics",
      name: "Catalog Diagnostics",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      team: {
        defaultAgentConnectionId: "agent-claude",
        defaultModel: "claude-opus-4-5",
      },
      roles: {
        reviewer: { model: "claude-opus-4-5" },
      },
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "review",
              kind: "agent",
              title: "Review",
              role: "reviewer",
              model: "claude-missing",
              prompt: "Review changes.",
            },
          ],
        },
      ],
    };

    validateWorkflowMock.mockResolvedValue({
      valid: false,
      diagnostics: [
        {
          path: "stages[0].steps[0].model",
          line: 21,
          severity: "error",
          code: "UNKNOWN_MODEL",
          message:
            "Model 'claude-missing' is not available on agent Claude Code (agent-claude).",
        },
        {
          path: "roles.reviewer.model",
          line: 6,
          severity: "warning",
          code: "AGENT_CATALOG_UNAVAILABLE",
          message:
            "Agent Claude Code (agent-claude) has no cached model catalog yet.",
        },
        {
          path: "team.defaultModel",
          line: 3,
          severity: "warning",
          code: "AGENT_CATALOG_UNAVAILABLE",
          message:
            "Agent Claude Code (agent-claude) has no cached model catalog yet.",
        },
      ],
      definition: def,
    } satisfies WorkflowValidationResult);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(validateWorkflowMock).toHaveBeenCalledWith(
        expect.any(String),
        "yaml",
        "proj-1",
        "repo",
      );
      expect(
        screen.getByTestId("inspector-step-diagnostics"),
      ).toBeInTheDocument();
    });

    expect(screen.getByTestId("inspector-step-diagnostic-0")).toHaveTextContent(
      "Model 'claude-missing' is not available on agent Claude Code",
    );
    expect(screen.getByTestId("inspector-step-diagnostic-0")).toHaveAttribute(
      "data-severity",
      "error",
    );
    expect(screen.getByTestId("inspector-step-diagnostic-1")).toHaveTextContent(
      "no cached model catalog yet",
    );
    expect(screen.getByTestId("inspector-step-diagnostic-1")).toHaveAttribute(
      "data-severity",
      "warning",
    );
    expect(screen.getByTestId("inspector-model-diagnostic-0")).toHaveTextContent(
      "Model 'claude-missing' is not available",
    );
    openRoleBindingsTab();
    expect(screen.getByTestId("role-binding-diagnostic-count-reviewer")).toHaveTextContent(
      "1",
    );

    fireEvent.click(screen.getByTestId("workflow-mode-yaml-btn"));
    await waitFor(() => {
      expect(
        screen.getByTestId("workflow-diagnostics-list"),
      ).toBeInTheDocument();
    });
    expect(screen.getByTestId("workflow-diagnostic-item-0")).toHaveTextContent(
      "Model 'claude-missing' is not available",
    );
    expect(screen.getByTestId("workflow-diagnostic-item-0")).toHaveAttribute(
      "data-severity",
      "error",
    );
    expect(screen.getByTestId("workflow-diagnostic-item-1")).toHaveAttribute(
      "data-severity",
      "warning",
    );
    expect(screen.getByTestId("workflow-diagnostic-item-2")).toHaveAttribute(
      "data-severity",
      "warning",
    );
    expect(screen.getByTestId("yaml-validation-error-badge")).toHaveTextContent(
      "1 error",
    );
    expect(
      screen.getByTestId("yaml-validation-warning-badge"),
    ).toHaveTextContent("2 warnings");
    expect(screen.getByTestId("workflow-save-btn")).toBeDisabled();
  });

  it("surfaces role-level diagnostics for dash/case role keys on the selected step", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "role-key-diagnostics",
      name: "Role Key Diagnostics",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      roles: {
        "Code-Reviewer": { model: "claude-missing" },
      },
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "review",
              kind: "agent",
              title: "Review",
              role: "code-reviewer",
              prompt: "Review changes.",
            },
          ],
        },
      ],
    };

    validateWorkflowMock.mockResolvedValue({
      valid: false,
      diagnostics: [
        {
          path: "roles.Code-Reviewer.model",
          line: 9,
          severity: "error",
          code: "UNKNOWN_MODEL",
          message:
            "Model 'claude-missing' is not available on agent Claude Code (agent-claude).",
        },
      ],
      definition: def,
    } satisfies WorkflowValidationResult);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("inspector-step-diagnostics")).toHaveTextContent(
        /Model 'claude-missing' is not available on agent Claude Code/,
      );
    });
    openRoleBindingsTab();
    expect(
      screen.getByTestId("role-binding-diagnostic-count-code_reviewer"),
    ).toHaveTextContent("1");
  });

  it("shows model probe loading/empty states and recovers from probe errors via retry", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "probe-states",
      name: "Probe States",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "step",
              kind: "agent",
              title: "Step",
              role: "implementer",
              agentConnectionId: "agent-claude",
              prompt: "Do it.",
            },
          ],
        },
      ],
    };

    let resolveFirst: ((opts: SessionConfigOption[]) => void) | null = null;
    probeAgentConfigOptionsMock.mockImplementationOnce(
      () =>
        new Promise<SessionConfigOption[]>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const first = render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId={null}
      />,
    );

    expect(
      await screen.findByTestId("inspector-model-loading"),
    ).toBeInTheDocument();
    await act(async () => {
      resolveFirst?.([]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("inspector-model-empty")).toHaveTextContent(
        "no model option",
      );
    });
    first.unmount();

    probeAgentConfigOptionsMock.mockReset();
    probeAgentConfigOptionsMock
      .mockRejectedValueOnce(new Error("ACP probe failed"))
      .mockResolvedValueOnce(claudeModelCatalog);
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId={null}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("inspector-model-error")).toHaveTextContent(
        "ACP probe failed",
      );
    });
    fireEvent.click(screen.getByTestId("inspector-model-retry"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-error"),
      ).not.toBeInTheDocument();
    });
    chooseActorModel("inspector", "Claude Opus 4.5");
    await waitFor(() => {
      expect(
        screen.getByTestId("inspector-effective-model"),
      ).toHaveTextContent("Claude Opus 4.5");
    });
  });

  it("probes remote worker catalogs with the worker's own agent id and switches between remote and local catalogs without losing unrelated fields", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "remote-local-probe",
      name: "Remote Local Probe",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "step",
              kind: "agent",
              title: "Remote Step",
              role: "implementer",
              agentKind: "claude-code",
              agentName: "Claude Code",
              targetNodeId: "node-linux-1",
              prompt: "Keep this prompt.",
            },
          ],
        },
      ],
    };
    const nonDefaultAgents: AgentConnection[] = [
      { ...sampleAgents[0], is_default: false },
      sampleAgents[1],
    ];
    validateWorkflowMock.mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: def,
    } satisfies WorkflowValidationResult);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        workerNodes={sampleWorkers}
        agentConnections={nonDefaultAgents}
        defaultAgentConnectionId={null}
      />,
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
    // The coordinator-local agent id is never sent to the worker probe.
    expect(probeWorkerAgentConfigOptionsMock).not.toHaveBeenCalledWith(
      "node-linux-1",
      "agent-claude",
    );
    expect(probeAgentConfigOptionsMock).not.toHaveBeenCalledWith(
      "agent-claude",
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });
    expect(actorTriggerTitle("inspector")).toContain("Claude Code");
    chooseActorModel("inspector", "Remote Model A");
    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "Remote Model A",
      );
      expect(screen.getByTestId("dag-step-model-step")).toHaveTextContent(
        "Remote Model A",
      );
    });

    probeAgentConfigOptionsMock.mockClear();
    chooseSelectOption("inspector-worker-select", "Local");
    await waitFor(() => {
      expect(probeAgentConfigOptionsMock).toHaveBeenCalledWith("agent-claude");
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("inspector-model-reconciled")).toHaveTextContent(
        /not available on Claude Code/,
      );
    });

    // Unrelated fields survive the remote -> local switch; the invalid remote model
    // is reconciled to inherit instead of being silently persisted.
    expect(screen.getByTestId("inspector-step-title-input")).toHaveValue(
      "Remote Step",
    );
    expect(screen.getByTestId("inspector-prompt-textarea")).toHaveValue(
      "Keep this prompt.",
    );
    expect(actorTriggerTitle("inspector")).toContain("Claude Code");
    expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
      "Runtime default",
    );
    expect(
      screen.getByTestId("inspector-agent-ref-mode"),
    ).toHaveTextContent(/Logical ref/i);
    openActorPicker("inspector");
    const modelsList = within(getActorPickerDialog()).getByTestId(
      "model-picker-models-list",
    );
    expect(within(modelsList).getByText("Claude Sonnet 4.5")).toBeInTheDocument();
    expect(
      within(modelsList).queryByText("Remote Model A"),
    ).not.toBeInTheDocument();
    closeActorPicker("inspector");
  });

  it("lists worker agents for remote targets and writes logical kind/name by default with an explicit worker pin toggle", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "remote-picker",
      name: "Remote Picker",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "step",
              kind: "agent",
              title: "Remote Step",
              role: "implementer",
              targetNodeId: "node-linux-1",
              prompt: "Do it remotely.",
            },
          ],
        },
      ],
    };

    validateWorkflowMock.mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: def,
    } satisfies WorkflowValidationResult);
    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        workerNodes={sampleWorkers}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(listWorkerAgentConnectionsMock).toHaveBeenCalledWith(
        "node-linux-1",
      );
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-worker-agents-loading"),
      ).not.toBeInTheDocument();
    });

    openActorPicker("inspector");
    const workerDialog = getActorPickerDialog();
    // Worker agents are listed, not coordinator-local connections.
    expect(
      within(workerDialog).getByRole("button", { name: "Agent OMP (Worker)" }),
    ).toBeInTheDocument();
    expect(
      within(workerDialog).getByRole("button", { name: "Agent Codex (Worker)" }),
    ).toBeInTheDocument();
    expect(
      within(workerDialog).queryByRole("button", { name: "Agent Codex CLI" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      within(workerDialog).getByRole("button", { name: "Agent Codex (Worker)" }),
    );

    await waitFor(() => {
      expect(actorTriggerTitle("inspector")).toContain("Codex (Worker)");
    });
    closeActorPicker("inspector");
    await waitFor(() => {
      expect(probeWorkerAgentConfigOptionsMock).toHaveBeenCalledWith(
        "node-linux-1",
        "worker-codex",
      );
    });
    expect(probeWorkerAgentConfigOptionsMock).not.toHaveBeenCalledWith(
      "node-linux-1",
      "agent-codex",
    );

    let yaml = getEditorYaml();
    expect(yaml).toContain("agentKind: codex");
    expect(yaml).toContain('agentName: "Codex (Worker)"');
    expect(yaml).not.toContain("agentConnectionId: worker-codex");
    expect(yaml).not.toContain("agentConnectionId: agent-codex");

    // Pin toggle stores the worker's connection id explicitly.
    const pinToggle = screen.getByTestId("inspector-pin-toggle");
    fireEvent.click(pinToggle);
    await waitFor(() => {
      yaml = getEditorYaml();
      expect(yaml).toContain("agentConnectionId: worker-codex");
      expect(yaml).not.toContain("agentKind: codex");
      expect(yaml).not.toContain("agentName: Codex (Worker)");
    });
    expect(
      screen.getByTestId("inspector-agent-ref-mode"),
    ).toHaveTextContent(/Worker pin/i);

    // Unchecking returns to a portable kind/name ref for the worker agent.
    fireEvent.click(screen.getByTestId("inspector-pin-toggle"));
    await waitFor(() => {
      yaml = getEditorYaml();
      expect(yaml).toContain("agentKind: codex");
      expect(yaml).not.toContain("agentConnectionId: worker-codex");
    });
  });

  it("writes logical worker refs by default for remote targets even in workspace scope", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "workspace-remote-picker",
      name: "Workspace Remote Picker",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "step",
              kind: "agent",
              title: "Remote Step",
              role: "implementer",
              targetNodeName: "Linux Build Box",
              prompt: "Do it remotely.",
            },
          ],
        },
      ],
    };
    validateWorkflowMock.mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: def,
    } satisfies WorkflowValidationResult);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={false}
        projectId={null}
        teamPresets={[]}
        workerNodes={sampleWorkers}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(listWorkerAgentConnectionsMock).toHaveBeenCalledWith(
        "node-linux-1",
      );
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-worker-agents-loading"),
      ).not.toBeInTheDocument();
    });

    chooseActorAgent("inspector", "Claude Code");
    await waitFor(() => {
      expect(probeWorkerAgentConfigOptionsMock).toHaveBeenCalledWith(
        "node-linux-1",
        "worker-claude",
      );
    });
    expect(
      screen.getByTestId("inspector-agent-ref-mode"),
    ).toHaveTextContent(/Logical ref/i);
    const yaml = getEditorYaml();
    expect(yaml).toContain("agentKind: claude-code");
    expect(yaml).toContain("agentName: Claude Code");
    expect(yaml).not.toContain("agentConnectionId: worker-claude");
    expect(yaml).not.toContain("agentConnectionId: agent-claude");
  });

  it("ignores stale probe responses after switching agents back and forth", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "stale-probe",
      name: "Stale Probe",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "step",
              kind: "agent",
              title: "Step",
              role: "implementer",
              agentConnectionId: "agent-codex",
              prompt: "Do it.",
            },
          ],
        },
      ],
    };
    const pending = new Map<
      string,
      Array<(opts: SessionConfigOption[]) => void>
    >();
    probeAgentConfigOptionsMock.mockImplementation(
      (agentId: unknown) =>
        new Promise<SessionConfigOption[]>((resolve) => {
          const key = String(agentId);
          const resolvers = pending.get(key) ?? [];
          resolvers.push(resolve);
          pending.set(key, resolvers);
        }),
    );

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-codex"
      />,
    );

    await waitFor(() => {
      expect(pending.get("agent-codex")?.length ?? 0).toBeGreaterThan(0);
    });

    chooseActorAgent("inspector", "Claude Code");
    await waitFor(() => {
      expect(pending.get("agent-claude")?.length ?? 0).toBeGreaterThan(0);
    });

    chooseActorAgent("inspector", "Codex CLI");
    await waitFor(() => {
      expect(pending.get("agent-codex")?.length ?? 0).toBeGreaterThan(1);
    });
    const codexResolvers = pending.get("agent-codex") ?? [];
    const latestCodexResolver = codexResolvers[codexResolvers.length - 1];
    await act(async () => {
      latestCodexResolver(codexModelCatalog);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });

    // Late response from the superseded probe must not overwrite the fresh catalog.
    await act(async () => {
      codexResolvers[0](
        makeModelCatalog([{ value: "stale-model", name: "Stale Model" }]),
      );
      await Promise.resolve();
    });
    openActorPicker("inspector");
    const staleModels = within(getActorPickerDialog()).getByTestId(
      "model-picker-models-list",
    );
    expect(within(staleModels).getByText("GPT-5 Codex")).toBeInTheDocument();
    expect(within(staleModels).queryByText("Stale Model")).not.toBeInTheDocument();
    closeActorPicker("inspector");
  });

  it("reconciles an explicit model when changing to an agent whose catalog lacks it", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "model-reconcile",
      name: "Model Reconcile",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "step",
              kind: "agent",
              title: "Reconcile",
              role: "implementer",
              agentConnectionId: "agent-claude",
              model: "claude-opus-4-5",
              prompt: "Do it.",
            },
          ],
        },
      ],
    };

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "Claude Opus 4.5",
      );
    });

    chooseActorAgent("inspector", "Codex CLI");
    await waitFor(() => {
      expect(screen.getByTestId("inspector-model-reconciled")).toHaveTextContent(
        /not available on Codex CLI/,
      );
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "Runtime default",
      );
    });

    let yaml = getEditorYaml();
    expect(yaml).toContain("agentConnectionId: agent-codex");
    expect(yaml).not.toContain("model: claude-opus-4-5");

    fireEvent.click(screen.getByTestId("workflow-mode-visual-btn"));
    chooseActorModel("inspector", "GPT-5 Codex");
    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-model")).toHaveTextContent(
        "GPT-5 Codex",
      );
      expect(
        screen.queryByTestId("inspector-model-reconciled"),
      ).not.toBeInTheDocument();
    });
    yaml = getEditorYaml();
    expect(yaml).toContain("model: gpt-5-codex");
  });

  it("writes logical kind/name refs in repo scope and requires the explicit pin toggle for local UUIDs", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "portable-picker",
      name: "Portable Picker",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "impl",
              kind: "agent",
              title: "Implement",
              role: "implementer",
              prompt: "Do the work.",
            },
          ],
        },
      ],
    };
    validateWorkflowMock.mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: def,
    } satisfies WorkflowValidationResult);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });

    expect(screen.getByTestId("inspector-agent-ref-mode")).toHaveAttribute(
      "data-mode",
      "logical",
    );
    expect(screen.getByTestId("inspector-pin-toggle")).not.toBeChecked();

    chooseActorAgent("inspector", "Claude Code");
    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Claude Code",
      );
    });
    let yaml = getEditorYaml();
    expect(yaml).toContain("agentKind: claude-code");
    expect(yaml).toContain("agentName: Claude Code");
    expect(yaml).not.toContain("agentConnectionId: agent-claude");

    // Explicit pin toggle stores the local connection UUID.
    fireEvent.click(screen.getByTestId("inspector-pin-toggle"));
    await waitFor(() => {
      expect(screen.getByTestId("inspector-agent-ref-mode")).toHaveAttribute(
        "data-mode",
        "pin",
      );
    });
    yaml = getEditorYaml();
    expect(yaml).toContain("agentConnectionId: agent-claude");
    expect(yaml).not.toContain("agentKind: claude-code");

    // Per-binding Make portable converts the pin back to portable kind/name.
    const makePortable = await screen.findByTestId(
      "inspector-make-portable-agent",
    );
    fireEvent.click(makePortable);
    await waitFor(() => {
      expect(screen.getByTestId("inspector-agent-ref-mode")).toHaveAttribute(
        "data-mode",
        "logical",
      );
    });
    yaml = getEditorYaml();
    expect(yaml).toContain("agentKind: claude-code");
    expect(yaml).toContain("agentName: Claude Code");
    expect(yaml).not.toContain("agentConnectionId: agent-claude");
  });

  it("keeps local connection pins in workspace-scoped workflows", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "workspace-picker",
      name: "Workspace Picker",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "impl",
              kind: "agent",
              title: "Implement",
              role: "implementer",
              prompt: "Do the work.",
            },
          ],
        },
      ],
    };
    const workspaceRecord: WorkflowRecord = {
      ...makeBindingRecord(def),
      summary: {
        ...makeBindingRecord(def).summary,
        workflowId: "workspace:workspace-picker",
        sourceKind: "workspace",
        projectId: null,
        relativePath: null,
      },
    };
    validateWorkflowMock.mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: def,
    } satisfies WorkflowValidationResult);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={workspaceRecord}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId("inspector-pin-toggle")).not.toBeInTheDocument();

    chooseActorAgent("inspector", "Codex CLI");
    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Codex CLI",
      );
    });
    const yaml = getEditorYaml();
    expect(yaml).toContain("agentConnectionId: agent-codex");
    expect(yaml).not.toContain("agentKind: codex");
  });

  it("edits bindingPolicy with badge + YAML sync and never rewrites YAML without the explicit Make portable action", async () => {
    const uuidClaude = "aaaaaaaa-1111-4111-8111-111111111111";
    const uuidCodex = "bbbbbbbb-2222-4222-8222-222222222222";
    const nodeUuid = "cccccccc-3333-4333-8333-333333333333";
    const uuidAgents: AgentConnection[] = [
      { ...sampleAgents[0], id: uuidClaude, agent_kind: "claude-code" },
      { ...sampleAgents[1], id: uuidCodex, agent_kind: "codex" },
    ];
    const uuidWorkers: WorkerNode[] = [
      { ...sampleWorkers[0], id: nodeUuid, name: "Linux Build Box" },
    ];
    listWorkerAgentConnectionsMock.mockResolvedValue([
      {
        id: uuidClaude,
        name: "Claude Code",
        kind: "claude-code",
        isDefault: true,
      },
      {
        id: uuidCodex,
        name: "Codex CLI",
        kind: "codex",
        isDefault: false,
      },
    ] satisfies WorkerAgentConnection[]);
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "portable-workflow",
      name: "Portable Workflow",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      team: {
        preset: "preset-fullstack",
        defaultAgentConnectionId: uuidClaude,
      },
      roles: {
        reviewer: { agentConnectionId: uuidCodex },
      },
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "impl",
              kind: "agent",
              title: "Implement",
              role: "implementer",
              agentConnectionId: uuidClaude,
              targetNodeId: nodeUuid,
              prompt: "Do it.",
            },
            {
              id: "review_fix",
              kind: "loop",
              title: "Review & Fix",
              maxIterations: 2,
              evaluator: {
                kind: "agent",
                role: "reviewer",
                agentConnectionId: uuidCodex,
                targetNodeId: nodeUuid,
                prompt: "Review.",
              },
              optimizer: {
                kind: "agent",
                role: "implementer",
                prompt: "Fix.",
              },
            },
          ],
        },
      ],
    };
    validateWorkflowMock.mockResolvedValue({
      valid: true,
      diagnostics: [],
      definition: def,
    } satisfies WorkflowValidationResult);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={samplePresets}
        workerNodes={uuidWorkers}
        agentConnections={uuidAgents}
        defaultAgentConnectionId={uuidClaude}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-agent")).toHaveTextContent(
        "Claude Code",
      );
    });

    const badge = screen.getByTestId("workflow-editor-policy-badge");
    expect(badge).toHaveAttribute("data-policy", "strict");
    expect(badge).toHaveTextContent("Bindings: Strict");

    // Before any explicit Make portable click, UUID pins stay untouched in YAML.
    let yaml = getEditorYaml();
    expect(yaml).toContain(`agentConnectionId: ${uuidClaude}`);
    expect(yaml).toContain(`agentConnectionId: ${uuidCodex}`);
    expect(yaml).toContain(`targetNodeId: ${nodeUuid}`);

    // Policy editor + badge sync.
    fireEvent.click(screen.getByTestId("workflow-editor-settings-toggle"));
    chooseSelectOption("workflow-binding-policy-select", "Fallback");
    await waitFor(() => {
      expect(screen.getByTestId("workflow-editor-policy-badge")).toHaveAttribute(
        "data-policy",
        "fallback",
      );
      expect(screen.getByTestId("workflow-editor-policy-badge")).toHaveTextContent(
        "Bindings: Fallback",
      );
    });
    yaml = getEditorYaml();
    expect(yaml).toContain("bindingPolicy: fallback");

    // Whole-workflow Make portable converts resolvable UUID pins only on click.
    fireEvent.click(screen.getByTestId("workflow-make-portable-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workflow-make-portable-result")).toHaveTextContent(
        /Converted 4 agent pin\(s\) and 2 node pin\(s\)/,
      );
    });
    expect(screen.getByTestId("workflow-make-portable-result")).toHaveTextContent(
      /Team preset references stay local/,
    );
    yaml = getEditorYaml();
    expect(yaml).not.toContain(uuidClaude);
    expect(yaml).not.toContain(uuidCodex);
    expect(yaml).not.toContain(nodeUuid);
    expect(yaml).toContain("defaultAgentKind: claude-code");
    expect(yaml).toContain("defaultAgentName: Claude Code");
    expect(yaml).toContain("agentKind: codex");
    expect(yaml).toContain("agentKind: claude-code");
    expect(yaml).toContain("targetNodeName: Linux Build Box");
    expect(yaml).not.toContain("targetNodeId:");
    expect(yaml).toContain("bindingPolicy: fallback");

    // Switching back to strict removes the default policy from YAML.
    chooseSelectOption("workflow-binding-policy-select", "Strict");
    await waitFor(() => {
      expect(screen.getByTestId("workflow-editor-policy-badge")).toHaveAttribute(
        "data-policy",
        "strict",
      );
    });
    expect(getEditorYaml()).not.toContain("bindingPolicy:");
  });

  it("persists thinking level selections into step, role, and team default configOptions", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "thinking-bindings",
      name: "Thinking Bindings",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      team: { defaultAgentConnectionId: "agent-claude" },
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "review",
              kind: "agent",
              title: "Review",
              role: "reviewer",
              agentConnectionId: "agent-claude",
              prompt: "Review changes.",
            },
          ],
        },
      ],
    };
    const claudeThinkingCatalog: SessionConfigOption[] = [
      ...claudeModelCatalog,
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
    probeAgentConfigOptionsMock.mockImplementation(async () => claudeThinkingCatalog);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });

    chooseActorThinking("inspector", "High");
    await waitFor(() => {
      expect(screen.getByTestId("inspector-effective-model")).toBeInTheDocument();
    });

    openRoleBindingsTab();
    fireEvent.click(screen.getByTestId("role-binding-expand-reviewer"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("role-binding-reviewer-model-loading"),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.queryByText("Thinking"),
    ).not.toBeInTheDocument();
    chooseActorThinking("role-binding-reviewer", "High");
    expect(
      screen.queryByTestId("role-binding-option-value-reviewer-thinking"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("workflow-meta-tab-defaults"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("workflow-meta-default-model-loading"),
      ).not.toBeInTheDocument();
    });
    chooseActorThinking("workflow-meta-default", "High");

    const yaml = getEditorYaml();
    const stepConfigIdx = yaml.indexOf("configOptions:\n          thinking: high");
    expect(stepConfigIdx).toBeGreaterThan(-1);
    const rolesStart = yaml.indexOf("roles:");
    const stagesStart = yaml.indexOf("stages:");
    const rolesBlock = yaml.slice(rolesStart, stagesStart);
    expect(rolesBlock).toContain("reviewer:");
    expect(rolesBlock).toContain("thinking: high");
    const teamStart = yaml.indexOf("team:");
    expect(yaml.slice(teamStart, rolesStart)).toContain("defaultConfigOptions:");
    expect(yaml.slice(teamStart, rolesStart)).toContain("thinking: high");
  });

  it("persists thinking selections for loop evaluator and optimizer specs", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "loop-thinking",
      name: "Loop Thinking",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "quality",
          name: "Quality",
          steps: [
            {
              id: "review_fix",
              kind: "loop",
              title: "Review & Fix",
              maxIterations: 3,
              onExhausted: "human_gate",
              evaluator: {
                kind: "agent",
                role: "reviewer",
                prompt: "Evaluate the change.",
              },
              optimizer: {
                kind: "agent",
                role: "implementer",
                prompt: "Fix the findings.",
              },
            },
          ],
        },
      ],
    };
    const claudeThinkingCatalog: SessionConfigOption[] = [
      ...claudeModelCatalog,
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
    probeAgentConfigOptionsMock.mockImplementation(
      async () => claudeThinkingCatalog,
    );

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });

    chooseActorThinking("inspector", "High");
    fireEvent.click(screen.getByTestId("inspector-loop-tab-optimizer"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });
    chooseActorThinking("inspector", "High");

    const yaml = getEditorYaml();
    const evaluatorStart = yaml.indexOf("evaluator:");
    const optimizerStart = yaml.indexOf("optimizer:");
    expect(evaluatorStart).toBeGreaterThan(-1);
    expect(optimizerStart).toBeGreaterThan(evaluatorStart);
    const evaluatorBlock = yaml.slice(evaluatorStart, optimizerStart);
    const optimizerBlock = yaml.slice(optimizerStart);
    expect(evaluatorBlock).toContain("configOptions:");
    expect(evaluatorBlock).toContain("thinking: high");
    expect(optimizerBlock).toContain("configOptions:");
    expect(optimizerBlock).toContain("thinking: high");
  });

  it("persists loop parent thinking selections onto the loop step, not the evaluator or optimizer", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "loop-parent-thinking",
      name: "Loop Parent Thinking",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      stages: [
        {
          id: "quality",
          name: "Quality",
          steps: [
            {
              id: "review_fix",
              kind: "loop",
              title: "Review & Fix",
              role: "reviewer",
              agentConnectionId: "agent-claude",
              maxIterations: 3,
              onExhausted: "human_gate",
              evaluator: {
                kind: "agent",
                role: "reviewer",
                prompt: "Evaluate the change.",
              },
              optimizer: {
                kind: "agent",
                role: "implementer",
                prompt: "Fix the findings.",
              },
            },
          ],
        },
      ],
    };
    const claudeThinkingCatalog: SessionConfigOption[] = [
      ...claudeModelCatalog,
      {
        id: "thinking",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
    probeAgentConfigOptionsMock.mockImplementation(
      async () => claudeThinkingCatalog,
    );

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-model-loading"),
      ).not.toBeInTheDocument();
    });

    expect(screen.getByTestId("inspector-loop-parent-binding")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("inspector-loop-parent-toggle"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("inspector-loop-parent-model-loading"),
      ).not.toBeInTheDocument();
    });

    chooseActorThinking("inspector-loop-parent", "High");

    const yaml = getEditorYaml();
    const loopStart = yaml.indexOf("- id: review_fix");
    const evaluatorStart = yaml.indexOf("evaluator:");
    const optimizerStart = yaml.indexOf("optimizer:");
    expect(loopStart).toBeGreaterThan(-1);
    expect(evaluatorStart).toBeGreaterThan(loopStart);
    expect(optimizerStart).toBeGreaterThan(evaluatorStart);
    const parentBlock = yaml.slice(loopStart, evaluatorStart);
    expect(parentBlock).toContain("configOptions:");
    expect(parentBlock).toContain("thinking: high");
    expect(yaml.slice(evaluatorStart, optimizerStart)).not.toContain(
      "thinking: high",
    );
    expect(yaml.slice(optimizerStart)).not.toContain("thinking: high");
  });

  it("renders inline agent-kind and target-node binding diagnostics", async () => {
    const def: WorkflowDefinition = {
      apiVersion: "helix.workflow/v1",
      id: "binding-diagnostics",
      name: "Binding Diagnostics",
      description: "",
      version: 1,
      category: "general",
      mode: "strict",
      roles: {
        reviewer: { agentKind: "claude-code" },
      },
      stages: [
        {
          id: "main",
          name: "Main",
          steps: [
            {
              id: "review",
              kind: "agent",
              title: "Review",
              role: "reviewer",
              agentKind: "claude-code",
              targetNodeName: "Missing Node",
              prompt: "Review.",
            },
          ],
        },
      ],
    };

    validateWorkflowMock.mockResolvedValue({
      valid: false,
      diagnostics: [
        {
          path: "stages[0].steps[0].agentKind",
          line: 5,
          severity: "error",
          code: "UNKNOWN_AGENT_KIND",
          message: "No local agent connection has kind 'claude-code'",
        },
        {
          path: "stages[0].steps[0].targetNodeName",
          line: 9,
          severity: "error",
          code: "TARGET_NODE_NOT_FOUND",
          message: "Worker node 'Missing Node' was not found",
        },
        {
          path: "roles.reviewer.agentKind",
          line: 12,
          severity: "warning",
          code: "BINDING_WOULD_FALLBACK",
          message: "agentKind layer would be skipped under bindingPolicy: fallback",
        },
      ],
      definition: def,
    } satisfies WorkflowValidationResult);

    render(
      <WorkflowEditorModal
        open={true}
        onClose={vi.fn()}
        initialRecord={makeBindingRecord(def)}
        hasGitProject={true}
        projectId="proj-1"
        teamPresets={[]}
        agentConnections={sampleAgents}
        defaultAgentConnectionId="agent-claude"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("inspector-agent-diagnostic-0")).toHaveTextContent(
        "No local agent connection has kind 'claude-code'",
      );
    });
    expect(
      screen.getByTestId("inspector-target-node-diagnostic-0"),
    ).toHaveTextContent("Worker node 'Missing Node' was not found");
    openRoleBindingsTab();
    expect(
      screen.getByTestId("role-binding-diagnostic-count-reviewer"),
    ).toHaveTextContent("1");
    expect(screen.getByTestId("workflow-save-btn")).toBeDisabled();
  });
});
