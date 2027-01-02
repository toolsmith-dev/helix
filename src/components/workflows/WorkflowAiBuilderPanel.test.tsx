import { useState } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentConnection,
  GeneratedWorkflowResult,
  SessionConfigOption,
  WorkflowAiProgressEvent,
  WorkflowDefinition,
  WorkflowValidationDiagnostic,
} from "../../types";
import AppTooltipLayer from "../AppTooltipLayer";
import WorkflowAiBuilderPanel, {
  type WorkflowAiBuilderPanelProps,
} from "./WorkflowAiBuilderPanel";

const generateWorkflowWithAiMock = vi.fn();
const probeAgentConfigOptionsMock = vi.fn();
let progressHandler: ((event: WorkflowAiProgressEvent) => void) | null = null;
const onWorkflowAiProgressMock = vi.fn(
  async (handler: (event: WorkflowAiProgressEvent) => void) => {
    progressHandler = handler;
    return () => {
      if (progressHandler === handler) {
        progressHandler = null;
      }
    };
  },
);

vi.mock("../../api", () => ({
  generateWorkflowWithAi: (...args: unknown[]) =>
    generateWorkflowWithAiMock(...args),
  onWorkflowAiProgress: (handler: (event: WorkflowAiProgressEvent) => void) =>
    onWorkflowAiProgressMock(handler),
  probeAgentConfigOptions: (...args: unknown[]) =>
    probeAgentConfigOptionsMock(...args),
  probeWorkerAgentConfigOptions: vi.fn().mockResolvedValue([]),
  listWorkerAgentConnections: vi.fn().mockResolvedValue([]),
}));

const modelThinkingCatalog: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "claude-sonnet-4-5",
    options: [
      { value: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
      { value: "claude-opus-4-5", name: "Claude Opus 4.5" },
    ],
  },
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

const sampleAgents: AgentConnection[] = [
  {
    id: "agent-1",
    name: "Claude Code",
    transport: "stdio",
    config: "{}",
    is_default: true,
    default_config_options: "{}",
    agent_kind: "claude-code",
    created_at: "2026-01-01T00:00:00Z",
  },
];

const draftDefinition: WorkflowDefinition = {
  apiVersion: "helix.workflow/v1",
  id: "ci-approval-release",
  name: "CI Approval Release",
  description: "Run checks and pause for approval.",
  version: 1,
  category: "release",
  mode: "strict",
  stages: [
    {
      id: "build",
      name: "Build & Verify",
      steps: [
        {
          id: "run_ci",
          kind: "check",
          title: "Run CI",
          command: "pnpm test",
          expect: "exit_0",
        },
      ],
    },
    {
      id: "approve",
      name: "Approval",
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

const draftYaml =
  "apiVersion: helix.workflow/v1\nid: ci-approval-release\nname: CI Approval Release\nversion: 1\nstages:\n  - id: build\n    name: Build & Verify\n    steps:\n      - id: run_ci\n        kind: check\n        title: Run CI\n        command: pnpm test\n        expect: exit_0\n";

const warningDiagnostic: WorkflowValidationDiagnostic = {
  path: "stages[0].steps[0].command",
  line: 12,
  severity: "warning",
  code: "CHECK_TIMEOUT_MISSING",
  message: "Consider setting timeoutSeconds on check steps.",
};

function makeResult(
  overrides: Partial<GeneratedWorkflowResult> = {},
): GeneratedWorkflowResult {
  return {
    rawContent: draftYaml,
    format: "yaml",
    definition: draftDefinition,
    diagnostics: [],
    valid: true,
    summary: "Built a 2-stage CI check + approval gate workflow.",
    repairAttempts: 0,
    stackSignals: ["Rust (Cargo)"],
    outcome: "generated",
    suggestions: [],
    ...overrides,
  };
}

function renderPanel(
  overrides: Partial<WorkflowAiBuilderPanelProps> = {},
): WorkflowAiBuilderPanelProps {
  const props: WorkflowAiBuilderPanelProps = {
    open: true,
    onCollapse: vi.fn(),
    projectId: "proj-1",
    currentYaml: "",
    workflowFormat: "yaml",
    isRefineMode: false,
    agentConnections: sampleAgents,
    defaultAgentConnectionId: "agent-1",
    focusToken: 1,
    onApplyGenerated: vi.fn(),
    canUndo: true,
    onUndo: vi.fn(),
    revertedNotice: null,
    onDismissRevertedNotice: vi.fn(),
    ...overrides,
  };
  render(<WorkflowAiBuilderPanel {...props} />);
  return props;
}

function StatefulPanelHarness({ onCollapse }: { onCollapse: () => void }) {
  const [currentYaml, setCurrentYaml] = useState("");
  const [isRefineMode, setIsRefineMode] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [revertedNotice, setRevertedNotice] = useState<string | null>(null);
  return (
    <WorkflowAiBuilderPanel
      open={true}
      onCollapse={onCollapse}
      projectId="proj-1"
      currentYaml={currentYaml}
      workflowFormat="yaml"
      isRefineMode={isRefineMode}
      agentConnections={sampleAgents}
      defaultAgentConnectionId="agent-1"
      focusToken={1}
      onApplyGenerated={(result) => {
        setCurrentYaml(result.rawContent);
        setIsRefineMode(true);
        setCanUndo(true);
        setRevertedNotice(null);
      }}
      canUndo={canUndo}
      onUndo={() => {
        setCurrentYaml("");
        setIsRefineMode(false);
        setCanUndo(false);
        setRevertedNotice("Reverted to previous workflow draft.");
      }}
      revertedNotice={revertedNotice}
      onDismissRevertedNotice={() => setRevertedNotice(null)}
    />
  );
}

describe("WorkflowAiBuilderPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    progressHandler = null;
    probeAgentConfigOptionsMock.mockResolvedValue(modelThinkingCatalog);
  });

  it("renders all three starter examples with clamped 2-line previews in the empty state", () => {
    renderPanel();

    const emptyState = screen.getByTestId("workflow-ai-empty-state");
    const starters = within(emptyState).getAllByTestId(/^workflow-ai-starter-/);
    expect(starters.map((el) => el.getAttribute("data-testid"))).toEqual([
      "workflow-ai-starter-ci-gate",
      "workflow-ai-starter-parallel-pr",
      "workflow-ai-starter-bugfix-verify",
    ]);
    expect(starters[2]).toHaveTextContent("Bug repro -> fix -> verify");

    // The prompt preview must be line-clamped to 2 lines: `.block` is emitted
    // after `.line-clamp-2` in Tailwind's stylesheet, so combining both
    // disables the clamp and inflates each card enough to push the third
    // starter under the composer at the default desktop panel height.
    for (const starter of starters) {
      const preview = starter.querySelectorAll("span > span")[1] as HTMLElement;
      expect(preview.className).toContain("line-clamp-2");
      expect(preview.className.split(/\s+/)).not.toContain("block");
    }

    fireEvent.click(starters[2]);
    const textarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;
    expect(textarea.value).toContain("reproduces the bug with an inverted shell check");
  });

  it("shows generating state, live repair progress events, and a structured result card", async () => {
    let resolveGenerate!: (value: GeneratedWorkflowResult) => void;
    generateWorkflowWithAiMock.mockImplementationOnce(
      () =>
        new Promise<GeneratedWorkflowResult>((resolve) => {
          resolveGenerate = resolve;
        }),
    );
    renderPanel({ canUndo: true });

    const panel = screen.getByTestId("workflow-ai-builder-panel");
    expect(panel).toHaveAttribute("aria-label", "AI Workflow Builder chat");
    expect(panel).not.toHaveAttribute("hidden");
    expect(screen.getByTestId("workflow-ai-chat-thread")).toHaveAttribute(
      "role",
      "log",
    );
    expect(screen.getByTestId("workflow-ai-empty-state")).toBeInTheDocument();

    const textarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: "Build a CI check with approval gate" },
    });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));

    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(1);
    });
    const request = generateWorkflowWithAiMock.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(request).toMatchObject({
      projectId: "proj-1",
      prompt: "Build a CI check with approval gate",
      currentYaml: null,
      format: "yaml",
      agentConnectionId: "agent-1",
    });
    expect(typeof request.requestId).toBe("string");
    expect(request.history).toBeUndefined();

    expect(screen.getByTestId("workflow-ai-progress")).toHaveTextContent(
      "Generating…",
    );
    expect(screen.getByTestId("workflow-ai-chat-thread")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByTestId("workflow-ai-cancel-btn")).toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-ai-submit-btn"),
    ).not.toBeInTheDocument();

    await waitFor(() => expect(progressHandler).not.toBeNull());
    act(() => {
      progressHandler?.({
        requestId: request.requestId as string,
        phase: "repairing",
        attempt: 2,
        maxRepairAttempts: 3,
      });
    });
    expect(screen.getByTestId("workflow-ai-progress")).toHaveTextContent(
      "Fixing validation issues (attempt 2/3)…",
    );

    // Progress events for other requests must be ignored.
    act(() => {
      progressHandler?.({
        requestId: "some-other-request",
        phase: "repairing",
        attempt: 3,
        maxRepairAttempts: 3,
      });
    });
    expect(screen.getByTestId("workflow-ai-progress")).toHaveTextContent(
      "Fixing validation issues (attempt 2/3)…",
    );

    const result = makeResult({
      diagnostics: [warningDiagnostic],
      repairAttempts: 2,
      stackSignals: ["Rust (Cargo)", "TypeScript (pnpm)"],
    });
    await act(async () => {
      resolveGenerate(result);
      await Promise.resolve();
    });

    const resultCard = await screen.findByTestId("workflow-ai-result-card");
    expect(resultCard).toHaveTextContent("CI Approval Release");
    expect(resultCard).toHaveTextContent(
      "Built a 2-stage CI check + approval gate workflow.",
    );
    expect(resultCard).toHaveTextContent("2 stages");
    expect(resultCard).toHaveTextContent("2 steps");
    expect(resultCard).toHaveTextContent("Shell Check · 1");
    expect(resultCard).toHaveTextContent("Human Gate · 1");
    expect(resultCard).toHaveTextContent("Build & Verify");
    expect(resultCard).toHaveTextContent("Approval");
    expect(screen.getByTestId("workflow-ai-result-warnings")).toHaveTextContent(
      "Consider setting timeoutSeconds on check steps.",
    );
    expect(screen.getByTestId("workflow-ai-stack-signals")).toHaveTextContent(
      "Rust (Cargo)",
    );
    expect(screen.getByTestId("workflow-ai-repair-badge")).toHaveTextContent(
      "Auto-repaired (2 passes)",
    );
    expect(screen.getByTestId("workflow-ai-apply-btn")).toHaveTextContent(
      "Insert workflow",
    );
    expect(screen.getByTestId("workflow-ai-chat-thread")).toHaveAttribute(
      "aria-busy",
      "false",
    );
    expect(
      (screen.getByTestId("workflow-ai-prompt-textarea") as HTMLTextAreaElement)
        .value,
    ).toBe("");

    fireEvent.click(screen.getByTestId("workflow-ai-apply-btn"));
    expect(screen.getByTestId("workflow-ai-apply-btn")).toHaveTextContent(
      "Applied to editor",
    );
    expect(screen.getByTestId("workflow-ai-apply-btn")).toBeDisabled();
    expect(screen.getByTestId("workflow-ai-undo-btn")).toBeInTheDocument();
  });

  it("renders unsupported requests as an explanatory assistant message with suggestions, never an error", async () => {
    generateWorkflowWithAiMock.mockResolvedValueOnce(
      makeResult({
        rawContent: "",
        definition: null,
        valid: false,
        summary: "Helix workflows can't host dashboards.",
        outcome: "unsupported",
        assistantMessage:
          "Helix workflows run staged agent, check, gate, and loop steps — they can't host a web dashboard.",
        suggestions: [
          "Build a CI check + approval gate workflow",
          "Create a release readiness workflow",
        ],
      }),
    );
    renderPanel();

    fireEvent.change(screen.getByTestId("workflow-ai-prompt-textarea"), {
      target: { value: "Host a web dashboard with login" },
    });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("workflow-ai-unsupported-message")).toHaveTextContent(
        "they can't host a web dashboard.",
      );
    });
    expect(screen.getByTestId("workflow-ai-assistant-message")).toHaveTextContent(
      "Not supported by Helix workflows",
    );
    expect(screen.getByTestId("workflow-ai-suggestion-0")).toHaveTextContent(
      "Build a CI check + approval gate workflow",
    );
    expect(screen.getByTestId("workflow-ai-suggestion-1")).toBeInTheDocument();
    expect(screen.queryByTestId("workflow-ai-error")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-ai-result-card"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-ai-apply-btn"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-ai-assistant-note"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("workflow-ai-suggestion-0"));
    expect(
      (screen.getByTestId("workflow-ai-prompt-textarea") as HTMLTextAreaElement)
        .value,
    ).toBe("Build a CI check + approval gate workflow");
  });

  it("shows a friendly error only when the request fails and retries the failed turn in place", async () => {
    generateWorkflowWithAiMock.mockRejectedValueOnce(
      new Error("Agent timed out"),
    );
    renderPanel();

    const textarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Add a smoke test" } });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("workflow-ai-error")).toHaveTextContent(
        "AI generation failed: Agent timed out",
      );
    });
    expect(
      screen.getAllByTestId("workflow-ai-user-message"),
    ).toHaveLength(1);
    expect(textarea.value).toBe("Add a smoke test");

    const result = makeResult({ summary: "Added a smoke test check." });
    generateWorkflowWithAiMock.mockResolvedValueOnce(result);
    fireEvent.click(screen.getByTestId("workflow-ai-retry-btn"));

    await screen.findByTestId("workflow-ai-result-card");
    expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(2);
    expect(generateWorkflowWithAiMock.mock.calls[1][0]).toMatchObject({
      prompt: "Add a smoke test",
      currentYaml: null,
    });
    expect(
      screen.getAllByTestId("workflow-ai-user-message"),
    ).toHaveLength(1);
    expect(screen.queryByTestId("workflow-ai-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("workflow-ai-result-summary")).toHaveTextContent(
      "Added a smoke test check.",
    );
  });

  it("refines in the same conversation with history, supports Apply, Clear, Escape, and empty-prompt validation", async () => {
    const onCollapse = vi.fn();
    render(<StatefulPanelHarness onCollapse={onCollapse} />);

    const panel = screen.getByTestId("workflow-ai-builder-panel");
    const textarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;

    // Empty prompt via Ctrl+Enter shows an inline validation message and does not call the API
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(screen.getByTestId("workflow-ai-empty-error")).toHaveTextContent(
      "Enter a prompt describing the workflow you want to build or refine.",
    );
    expect(generateWorkflowWithAiMock).not.toHaveBeenCalled();

    const first = makeResult({
      summary: "Built the initial CI workflow.",
      rawContent: draftYaml,
    });
    generateWorkflowWithAiMock.mockResolvedValueOnce(first);
    fireEvent.change(textarea, { target: { value: "Build a CI workflow" } });
    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    await screen.findByTestId("workflow-ai-result-card");

    const firstRequest = generateWorkflowWithAiMock.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(firstRequest.currentYaml).toBeNull();
    expect(firstRequest.history).toBeUndefined();

    fireEvent.click(screen.getByTestId("workflow-ai-apply-btn"));
    expect(screen.getByTestId("workflow-ai-mode-badge")).toHaveTextContent(
      "Refining Current",
    );
    expect(screen.getByTestId("workflow-ai-apply-btn")).toHaveTextContent(
      "Applied to editor",
    );

    const secondRaw = `${draftYaml}# refined\n`;
    const second = makeResult({
      rawContent: secondRaw,
      summary: "Added a release gate stage.",
    });
    generateWorkflowWithAiMock.mockResolvedValueOnce(second);
    fireEvent.change(textarea, { target: { value: "Add a release gate" } });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));

    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(2);
    });
    const secondRequest = generateWorkflowWithAiMock.mock.calls[1][0] as Record<
      string,
      unknown
    >;
    expect(secondRequest).toMatchObject({
      prompt: "Add a release gate",
      currentYaml: draftYaml,
    });
    expect(secondRequest.history).toEqual([
      { role: "user", content: "Build a CI workflow" },
      { role: "assistant", content: "Built the initial CI workflow." },
    ]);

    await waitFor(() => {
      expect(screen.getAllByTestId("workflow-ai-result-card")).toHaveLength(2);
    });
    const applyButtons = screen.getAllByTestId("workflow-ai-apply-btn");
    fireEvent.click(applyButtons[applyButtons.length - 1]);

    fireEvent.click(screen.getByTestId("workflow-ai-clear-btn"));
    expect(screen.getByTestId("workflow-ai-empty-state")).toBeInTheDocument();
    expect(
      screen.queryAllByTestId("workflow-ai-user-message"),
    ).toHaveLength(0);
    expect(screen.getByTestId("workflow-ai-clear-btn")).toBeDisabled();

    fireEvent.keyDown(panel, { key: "Escape" });
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });

  it("keeps the prompt editable on exhausted repairs, retries with a fresh request and same context, then applies the successful result", async () => {
    render(<StatefulPanelHarness onCollapse={vi.fn()} />);

    const textarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;

    // Turn 1: build and apply a valid draft so the exhausted turn has conversation context
    generateWorkflowWithAiMock.mockResolvedValueOnce(
      makeResult({
        rawContent: draftYaml,
        summary: "Built the initial CI workflow.",
      }),
    );
    fireEvent.change(textarea, { target: { value: "Build a CI workflow" } });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));
    await screen.findByTestId("workflow-ai-result-card");
    fireEvent.click(screen.getByTestId("workflow-ai-apply-btn"));

    // Turn 2: backend exhausts its 3-repair budget and returns outcome "invalid"
    const exhausted = makeResult({
      rawContent: "apiVersion: helix.workflow/v1\nid: bad-draft\nstages: [\n",
      definition: null,
      valid: false,
      summary: "Exhausted draft",
      repairAttempts: 3,
      outcome: "invalid",
      assistantMessage:
        "I couldn't get this workflow into a valid state after 3 repair attempts. Retry generation to try again with a fresh repair budget, or edit and simplify your prompt below.",
      diagnostics: [
        {
          path: "stages[0].steps[0].maxIterations",
          line: 12,
          severity: "error",
          code: "INVALID_LOOP_MAX_ITERATIONS",
          message: "maxIterations must be between 1 and 10",
        },
      ],
    });
    generateWorkflowWithAiMock.mockResolvedValueOnce(exhausted);
    fireEvent.change(textarea, { target: { value: "Add an impossible constraint" } });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));

    const exhaustedCard = await screen.findByTestId("workflow-ai-exhausted-card");
    expect(
      within(exhaustedCard).getByTestId("workflow-ai-exhausted-title"),
    ).toHaveTextContent("Couldn't validate this draft yet");
    expect(
      within(exhaustedCard).getByTestId("workflow-ai-exhausted-message"),
    ).toHaveTextContent("Retry generation to try again with a fresh repair budget");
    expect(
      within(exhaustedCard).getByTestId("workflow-ai-retry-generation-btn"),
    ).toHaveTextContent("Retry generation");
    expect(
      within(exhaustedCard).queryByTestId("workflow-ai-apply-btn"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("workflow-ai-error")).not.toBeInTheDocument();
    expect(screen.queryByText(/invalid yaml/i)).not.toBeInTheDocument();
    // Raw validator diagnostics stay internal.
    expect(exhaustedCard).not.toHaveTextContent("INVALID_LOOP_MAX_ITERATIONS");
    expect(exhaustedCard).not.toHaveTextContent("maxIterations must be between");

    // Prompt stays populated and editable in the composer
    expect(textarea).not.toBeDisabled();
    expect(textarea.value).toBe("Add an impossible constraint");
    fireEvent.change(textarea, { target: { value: "Add an impossible constraint (edited)" } });
    expect(textarea.value).toBe("Add an impossible constraint (edited)");
    fireEvent.change(textarea, { target: { value: "Add an impossible constraint" } });

    expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(2);
    const exhaustedRequest = generateWorkflowWithAiMock.mock.calls[1][0] as Record<
      string,
      unknown
    >;
    expect(exhaustedRequest).toMatchObject({
      prompt: "Add an impossible constraint",
      currentYaml: draftYaml,
    });
    expect(exhaustedRequest.history).toEqual([
      { role: "user", content: "Build a CI workflow" },
      { role: "assistant", content: "Built the initial CI workflow." },
    ]);
    const exhaustedRequestId = exhaustedRequest.requestId as string;

    // Retry starts a brand-new backend call with the same conversation context
    const retried = makeResult({
      rawContent: `${draftYaml}# refined\n`,
      summary: "Added the constraint safely.",
    });
    generateWorkflowWithAiMock.mockResolvedValueOnce(retried);
    fireEvent.click(
      within(exhaustedCard).getByTestId("workflow-ai-retry-generation-btn"),
    );

    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(3);
    });
    const retryRequest = generateWorkflowWithAiMock.mock.calls[2][0] as Record<
      string,
      unknown
    >;
    expect(retryRequest).toMatchObject({
      prompt: "Add an impossible constraint",
      currentYaml: draftYaml,
    });
    expect(retryRequest.history).toEqual(exhaustedRequest.history);
    expect(typeof retryRequest.requestId).toBe("string");
    expect(retryRequest.requestId).not.toBe(exhaustedRequestId);

    await waitFor(() => {
      expect(screen.queryByTestId("workflow-ai-exhausted-card")).not.toBeInTheDocument();
      expect(screen.getAllByTestId("workflow-ai-result-card")).toHaveLength(2);
    });
    const resultCards = screen.getAllByTestId("workflow-ai-result-card");
    expect(resultCards[1]).toHaveTextContent("Added the constraint safely.");
    const applyButtons = screen.getAllByTestId("workflow-ai-apply-btn");
    fireEvent.click(applyButtons[applyButtons.length - 1]);
    expect(applyButtons[applyButtons.length - 1]).toHaveTextContent(
      "Applied to editor",
    );
    expect(textarea.value).toBe("");
  });

  it("defaults the Ask me first switch to ON and sends clarifyFirst accordingly", async () => {
    generateWorkflowWithAiMock.mockResolvedValue(makeResult());
    renderPanel();

    const toggle = screen.getByTestId("workflow-ai-clarify-toggle");
    expect(toggle).toHaveAttribute("role", "switch");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toHaveAttribute(
      "title",
      "Grill me — answer a couple of quick questions before generating.",
    );
    expect(toggle).toHaveTextContent("Ask me first");

    const textarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Build a CI workflow" } });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));
    await screen.findByTestId("workflow-ai-result-card");
    expect(generateWorkflowWithAiMock.mock.calls[0][0]).toMatchObject({
      prompt: "Build a CI workflow",
      clarifyFirst: true,
    });

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.change(textarea, { target: { value: "Add a lint check" } });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));
    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(2);
    });
    expect(generateWorkflowWithAiMock.mock.calls[1][0]).toMatchObject({
      prompt: "Add a lint check",
      clarifyFirst: false,
    });
  });

  it("renders clarifying questions from a needsInput result and sends formatted answers as a forced-draft follow-up", async () => {
    generateWorkflowWithAiMock.mockResolvedValueOnce(
      makeResult({
        rawContent: "",
        definition: null,
        valid: false,
        summary: "A few details are needed before drafting this workflow.",
        outcome: "needsInput",
        questions: [
          {
            header: "Deploy target",
            question: "Where should the release be deployed?",
            options: [
              { label: "Staging", description: "Deploy to staging first" },
              { label: "Production", description: "Deploy straight to production" },
            ],
            multiSelect: false,
          },
        ],
      }),
    );
    renderPanel();

    const textarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Build a deploy workflow" } });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));

    const questionsCard = await screen.findByTestId(
      "workflow-ai-questions-card",
    );
    expect(screen.getByText("A few quick questions")).toBeInTheDocument();
    expect(within(questionsCard).getByText("Deploy target")).toBeInTheDocument();
    expect(
      within(questionsCard).getByText(
        "Where should the release be deployed?",
      ),
    ).toBeInTheDocument();
    expect(within(questionsCard).getByText("Staging")).toBeInTheDocument();
    expect(
      within(questionsCard).getByText("Deploy to staging first"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("workflow-ai-result-card"),
    ).not.toBeInTheDocument();
    expect(textarea.value).toBe("");

    const openQuestionRequest = generateWorkflowWithAiMock.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(openQuestionRequest.clarifyFirst).toBe(true);

    generateWorkflowWithAiMock.mockResolvedValueOnce(
      makeResult({ summary: "Built the staging deploy workflow." }),
    );
    fireEvent.click(within(questionsCard).getByRole("button", { name: /Staging/i }));
    const submitAnswer = within(questionsCard).getByRole("button", {
      name: "Submit answer",
    });
    expect(submitAnswer).toBeEnabled();
    fireEvent.click(submitAnswer);

    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(2);
    });
    const answerRequest = generateWorkflowWithAiMock.mock.calls[1][0] as Record<
      string,
      unknown
    >;
    expect(answerRequest).toMatchObject({
      clarifyFirst: false,
      history: [
        { role: "user", content: "Build a deploy workflow" },
        {
          role: "assistant",
          content: "1. Where should the release be deployed?",
        },
      ],
    });
    expect(answerRequest.prompt).toContain(
      "Where should the release be deployed?",
    );
    expect(answerRequest.prompt).toContain("Staging");

    await screen.findByTestId("workflow-ai-result-card");
    // The answered questions card remains visible but is disabled.
    const persistedQuestionsCard = screen.getByTestId(
      "workflow-ai-questions-card",
    );
    expect(
      within(persistedQuestionsCard).getByRole("button", {
        name: "Submit answer",
      }),
    ).toBeDisabled();
  });

  it("shows a localized project chip only when a project name is attached and exposes the Captain tip tooltip", () => {
    renderPanel({ projectName: "Helix Workspace" });
    const chip = screen.getByTestId("workflow-ai-project-chip");
    expect(chip).toHaveTextContent("Project: Helix Workspace");
    expect(chip).toHaveAttribute(
      "title",
      "Using project context from Helix Workspace",
    );

    const tip = screen.getByTestId("workflow-ai-captain-tip");
    expect(tip).toHaveAccessibleName("Tip: create workflows with Captain");
    expect(tip).toHaveAccessibleDescription(
      "Simpler option: ask Captain in chat to create a workflow for you. Captain builds it and tests it for you.",
    );
    expect(tip).toHaveAttribute(
      "title",
      "Simpler option: ask Captain in chat to create a workflow for you. Captain builds it and tests it for you.",
    );
  });

  it("hides the project chip when no project name is available", () => {
    renderPanel({ projectName: null });
    expect(
      screen.queryByTestId("workflow-ai-project-chip"),
    ).not.toBeInTheDocument();
  });

  it("shows a single Captain tip tooltip on hover and focus with Escape dismissal", async () => {
    renderPanel({ projectName: "Helix Workspace" });
    render(<AppTooltipLayer />);

    const tip = screen.getByTestId("workflow-ai-captain-tip");
    const tipCopy =
      "Simpler option: ask Captain in chat to create a workflow for you. Captain builds it and tests it for you.";
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(tip).toHaveAccessibleName("Tip: create workflows with Captain");
    expect(tip).toHaveAccessibleDescription(tipCopy);

    // Hover shows exactly one tooltip after the AppTooltipLayer delay.
    fireEvent.mouseOver(tip);
    await waitFor(() => {
      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toHaveTextContent(tipCopy);
    });

    fireEvent.mouseOut(tip, { relatedTarget: document.body });
    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });

    // Keyboard focus shows the tooltip immediately.
    fireEvent.focusIn(tip);
    await waitFor(() => {
      const tooltips = screen.getAllByRole("tooltip");
      expect(tooltips).toHaveLength(1);
      expect(tooltips[0]).toHaveTextContent(tipCopy);
    });

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
    fireEvent.focusOut(tip);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("shows state-aware Ask me first helper copy and keeps the full panel title untruncated", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      renderPanel();
      expect(screen.getByTestId("workflow-ai-title")).toHaveTextContent(
        "Ask AI to build or refine",
      );
      expect(screen.getByTestId("workflow-ai-title")).not.toHaveClass(
        "truncate",
      );
      const hint = screen.getByTestId("workflow-ai-clarify-hint");
      expect(hint).toHaveTextContent("Ask clarifying questions first");
      fireEvent.click(screen.getByTestId("workflow-ai-clarify-toggle"));
      expect(hint).toHaveTextContent("Generate directly without questions");
      expect(
        screen.getByText("Ctrl/Cmd + Enter to send · Esc to close"),
      ).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("hides the desktop keyboard shortcut hint on narrow or touch-first viewports", () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    try {
      renderPanel();
      expect(
        screen.queryByText("Ctrl/Cmd + Enter to send · Esc to close"),
      ).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it("renders the SessionComposer form without chat-only controls", () => {
    renderPanel();
    expect(screen.getByTestId("workflow-ai-composer-form")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-ai-prompt-textarea")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-ai-attach-btn")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-ai-submit-btn")).toBeInTheDocument();
    expect(screen.getByTestId("workflow-ai-file-input")).toBeInTheDocument();
    expect(
      screen.getByTestId("workflow-ai-composer-dropzone"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId("workflow-ai-builder-panel")).getByTestId(
        "unified-model-picker-trigger",
      ),
    ).toBeInTheDocument();
    // No Workflow launch button, dispatch worker selector, MCP/Teamwork, voice, or slash controls.
    expect(screen.queryByTestId("teamwork-composer-trigger")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /launch workflow|dispatch|mcp|teamwork|voice/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Slash Commands")).not.toBeInTheDocument();
    expect(screen.queryByText("Chat Macros")).not.toBeInTheDocument();
    expect(screen.queryByText("Agent Skills")).not.toBeInTheDocument();
    expect(screen.queryByText("Workspace Files")).not.toBeInTheDocument();
  });

  it("submits on Enter, allows Shift+Enter, and forwards the picked agent/model/thinking options", async () => {
    generateWorkflowWithAiMock.mockResolvedValueOnce(makeResult());
    renderPanel();

    const textarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Build a CI workflow" } });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(generateWorkflowWithAiMock).not.toHaveBeenCalled();

    const picker = screen.getByTestId("workflow-ai-composer-form");
    fireEvent.click(
      within(picker).getByTestId("unified-model-picker-trigger"),
    );
    await waitFor(() => {
      expect(
        document.querySelector('[data-testid="model-picker-models-list"]'),
      ).not.toBeNull();
    });
    const modelsList = document.querySelector(
      '[data-testid="model-picker-models-list"]',
    ) as HTMLElement;
    fireEvent.click(within(modelsList).getByText("Claude Opus 4.5"));
    const thinkingPane = document.querySelector(
      '[data-testid="model-picker-models-pane"]',
    ) as HTMLElement;
    expect(thinkingPane).not.toBeNull();
    const pickerDialog = screen.getByRole("dialog", {
      name: /Agent and model selector/i,
    });
    fireEvent.click(within(pickerDialog).getByRole("button", { name: "High" }));

    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(1);
    });
    expect(generateWorkflowWithAiMock.mock.calls[0][0]).toMatchObject({
      projectId: "proj-1",
      prompt: "Build a CI workflow",
      agentConnectionId: "agent-1",
      configOptions: {
        model: "claude-opus-4-5",
        thinking: "high",
      },
      attachments: [],
    });

    // After a successful submit starts, the prompt and composer attachments clear.
    await waitFor(() => {
      expect(textarea.value).toBe("");
    });
  });

  it("attaches text files via file input, paste, and drag/drop and forwards decoded attachments", async () => {
    generateWorkflowWithAiMock.mockResolvedValueOnce(makeResult());
    renderPanel();
    const textarea = screen.getByTestId(
      "workflow-ai-prompt-textarea",
    ) as HTMLTextAreaElement;

    const inputFile = new File(["# Spec\nBuild the release"], "spec.md", {
      type: "text/markdown",
    });
    fireEvent.change(screen.getByTestId("workflow-ai-file-input"), {
      target: { files: [inputFile] },
    });
    await waitFor(() => {
      expect(screen.getByText("spec.md")).toBeInTheDocument();
    });

    const pasteFile = new File(["console.log('hi')"], "notes.ts", {
      type: "text/plain",
    });
    fireEvent.paste(textarea, {
      clipboardData: {
        items: [
          {
            kind: "file",
            getAsFile: () => pasteFile,
          },
        ],
      },
    });
    await waitFor(() => {
      expect(screen.getByText("notes.ts")).toBeInTheDocument();
    });

    const droppedFile = new File(["key: value"], "config.yaml", {
      type: "application/x-yaml",
    });
    const dropzone = screen.getByTestId("workflow-ai-composer-dropzone");
    const dataTransfer = {
      types: ["Files"],
      files: [droppedFile],
      items: [],
      dropEffect: "",
    };
    fireEvent.dragEnter(dropzone, { dataTransfer });
    fireEvent.dragOver(dropzone, { dataTransfer });
    fireEvent.drop(dropzone, { dataTransfer });
    await waitFor(() => {
      expect(screen.getByText("config.yaml")).toBeInTheDocument();
    });

    fireEvent.change(textarea, { target: { value: "Use the attached files" } });
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));
    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(1);
    });
    const request = generateWorkflowWithAiMock.mock.calls[0][0] as Record<
      string,
      unknown
    >;
    expect(request.attachments).toEqual([
      {
        name: "spec.md",
        mimeType: "text/markdown",
        text: "# Spec\nBuild the release",
      },
      {
        name: "notes.ts",
        mimeType: "text/plain",
        text: "console.log('hi')",
      },
      {
        name: "config.yaml",
        mimeType: "application/x-yaml",
        text: "key: value",
      },
    ]);
  });

  it("allows submitting attachments without prompt text and retries with the same context", async () => {
    generateWorkflowWithAiMock
      .mockRejectedValueOnce(new Error("generation failed"))
      .mockResolvedValueOnce(makeResult());
    renderPanel();
    const inputFile = new File(["details"], "context.txt", {
      type: "text/plain",
    });
    fireEvent.change(screen.getByTestId("workflow-ai-file-input"), {
      target: { files: [inputFile] },
    });
    await waitFor(() => {
      expect(screen.getByText("context.txt")).toBeInTheDocument();
    });
    expect(screen.getByTestId("workflow-ai-submit-btn")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("workflow-ai-submit-btn"));
    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(1);
    });
    expect(generateWorkflowWithAiMock.mock.calls[0][0]).toMatchObject({
      prompt: "",
      attachments: [
        { name: "context.txt", mimeType: "text/plain", text: "details" },
      ],
    });
    await screen.findByTestId("workflow-ai-error");
    fireEvent.click(screen.getByTestId("workflow-ai-retry-btn"));
    await waitFor(() => {
      expect(generateWorkflowWithAiMock).toHaveBeenCalledTimes(2);
    });
    expect(generateWorkflowWithAiMock.mock.calls[1][0]).toMatchObject({
      prompt: "",
      attachments: [
        { name: "context.txt", mimeType: "text/plain", text: "details" },
      ],
    });
  });

  it("shows an oversized-file notice while keeping valid attachments", async () => {
    renderPanel();
    const oversized = new File(["x"], "huge.bin", {
      type: "application/octet-stream",
    });
    Object.defineProperty(oversized, "size", {
      value: 20 * 1024 * 1024 + 1,
    });
    const small = new File(["details"], "small.txt", { type: "text/plain" });

    fireEvent.change(screen.getByTestId("workflow-ai-file-input"), {
      target: { files: [oversized, small] },
    });

    await waitFor(() => {
      expect(screen.getByText("small.txt")).toBeInTheDocument();
    });
    expect(screen.getByTestId("workflow-ai-attachment-error")).toHaveTextContent(
      "Some files are too large to attach: huge.bin",
    );
    expect(screen.queryByText("huge.bin")).not.toBeInTheDocument();
    expect(screen.getByTestId("workflow-ai-submit-btn")).not.toBeDisabled();
  });
});
