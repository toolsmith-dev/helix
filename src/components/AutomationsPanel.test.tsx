import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import AutomationsPanel from "./AutomationsPanel";
import * as api from "../api";
import type {
  Automation,
  AutomationRun,
  SessionConfigOption,
  WebhookDelivery,
} from "../types";

vi.mock("../backend", () => ({
  backendListen: vi.fn().mockResolvedValue(() => {}),
  getActiveRemoteBackend: vi.fn().mockReturnValue(null),
}));

vi.mock("../api", () => ({
  listAutomations: vi.fn(),
  listProjects: vi.fn(),
  listAgentConnections: vi.fn(),
  listTeamPresets: vi.fn(),
  listWorkerNodes: vi.fn(),
  getEmbeddedServerStatus: vi.fn(),
  createAutomation: vi.fn(),
  updateAutomation: vi.fn(),
  toggleAutomationEnabled: vi.fn(),
  deleteAutomation: vi.fn(),
  listAutomationRuns: vi.fn(),
  triggerAutomationNow: vi.fn(),
  previewCronSchedule: vi.fn(),
  probeAgentConfigOptions: vi.fn(),
  rotateAutomationWebhookSecret: vi.fn(),
  testAutomationWebhook: vi.fn(),
  listWebhookDeliveries: vi.fn(),
  onWebhookDeliveryReceived: vi.fn(),
}));

const SAMPLE_AUTO: Automation = {
  id: "auto-1",
  name: "Nightly Test Audit",
  description: "Run workspace test suite",
  projectId: "proj-1",
  workingDir: null,
  executionMode: "prompt",
  agentConnectionId: "agent-1",
  configOptionsJson: "{}",
  teamPresetId: null,
  promptTemplate: "Run tests for {{project}} on {{date}}",
  cronExpression: "0 2 * * *",
  timezone: "UTC",
  enabled: true,
  targetNodeId: null,
  useWorktree: false,
  permissionPolicy: "allow-all",
  notifyOnCompletion: true,
  notifyOnFailure: true,
  triggerType: "schedule",
  webhookTriggerId: null,
  webhookProvider: "generic",
  hasWebhookSecret: false,
  webhookSecretPreview: null,
  eventFilterJson: "{}",
  rateLimitPerMinute: 30,
  lastRunAt: "2026-12-21T02:00:00Z",
  nextRunAt: "2026-12-22T02:00:00Z",
  lastStatus: "completed",
  createdAt: "2026-12-20T00:00:00Z",
  updatedAt: "2026-12-21T02:00:00Z",
};

const SAMPLE_WEBHOOK_AUTO: Automation = {
  ...SAMPLE_AUTO,
  id: "auto-wh-1",
  name: "GitHub PR Auto-Review",
  description: "Queue PR review tasks on opened PRs",
  executionMode: "enqueue_task",
  triggerType: "source_control_event",
  webhookTriggerId: "whk_abc123",
  webhookProvider: "github",
  hasWebhookSecret: true,
  webhookSecretPreview: "••••f9e1",
  eventFilterJson: JSON.stringify({
    eventTypes: ["pull_request"],
    actions: ["opened"],
    branches: ["main"],
    labels: [],
    rules: [],
  }),
  rateLimitPerMinute: 60,
  cronExpression: "",
  promptTemplate: "Review PR #{{event.number}}: {{event.title}}",
};

const SAMPLE_CONFIG_OPTIONS: SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "claude-sonnet-4-5",
    options: [
      { value: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
      { value: "claude-opus-4-1", name: "Claude Opus 4.1" },
    ],
  },
  {
    id: "thought_level",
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

const SAMPLE_RUN: AutomationRun = {
  id: "run-1",
  automationId: "auto-1",
  trigger: "manual",
  status: "completed",
  sessionId: "sess-99",
  teamworkRunId: null,
  remoteTaskId: null,
  queuedTaskId: null,
  webhookDeliveryId: null,
  resolvedPrompt: "Run tests for Helix on 2026-12-22",
  outputSummary: "All 42 tests passed.",
  error: null,
  startedAt: "2026-12-22T02:00:00Z",
  finishedAt: "2026-12-22T02:01:00Z",
  createdAt: "2026-12-22T02:00:00Z",
};

const SAMPLE_DELIVERIES: WebhookDelivery[] = [
  {
    id: "del-1",
    automationId: "auto-wh-1",
    triggerId: "whk_abc123",
    deliveryId: "gh-delivery-001",
    eventType: "pull_request",
    provider: "github",
    status: "accepted",
    httpStatus: 200,
    reason: null,
    requestHeadersJson: '{"x-github-event":"pull_request"}',
    payloadPreview: '{"action":"opened","number":42}',
    resolvedPrompt: "Review PR #42: Fix queue race",
    automationRunId: "run-wh-1",
    sessionId: "sess-wh-42",
    queuedTaskId: "task-42",
    teamworkRunId: null,
    receivedAt: "2026-12-23T10:00:00Z",
    processedAt: "2026-12-23T10:00:01Z",
  },
  {
    id: "del-2",
    automationId: "auto-wh-1",
    triggerId: "whk_abc123",
    deliveryId: "gh-delivery-002",
    eventType: "pull_request",
    provider: "github",
    status: "skipped_project_paused",
    httpStatus: 200,
    reason: "Project 'Helix' is paused",
    requestHeadersJson: '{"x-github-event":"pull_request"}',
    payloadPreview: '{"action":"opened","number":43}',
    resolvedPrompt: null,
    automationRunId: null,
    sessionId: null,
    queuedTaskId: null,
    teamworkRunId: null,
    receivedAt: "2026-12-23T11:00:00Z",
    processedAt: "2026-12-23T11:00:00Z",
  },
];

describe("AutomationsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listAutomations).mockResolvedValue([SAMPLE_AUTO, SAMPLE_WEBHOOK_AUTO]);
    vi.mocked(api.listProjects).mockResolvedValue([
      {
        id: "proj-1",
        name: "Helix",
        description: "",
        instructions: "",
        working_dir: "C:/dev/helix",
        default_agent_connection_id: "agent-1",
        default_config_options: "{}",
        permission_policy: "ask",
        lifecycle_status: "active",
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z",
      },
    ]);
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "agent-1",
        name: "Claude Code",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-12-20T00:00:00Z",
      },
    ]);
    vi.mocked(api.listTeamPresets).mockResolvedValue([]);
    vi.mocked(api.listWorkerNodes).mockResolvedValue([]);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([]);
    vi.mocked(api.getEmbeddedServerStatus).mockResolvedValue({
      enabled: true,
      running: true,
      host: "0.0.0.0",
      port: 7878,
      localUrl: "http://127.0.0.1:7878",
      lanUrl: "http://192.168.1.10:7878",
    });
    vi.mocked(api.previewCronSchedule).mockResolvedValue({
      valid: true,
      description: "Daily at 09:00",
      nextRuns: ["2026-12-22T09:00:00Z", "2026-12-23T09:00:00Z"],
      error: null,
    });
    vi.mocked(api.toggleAutomationEnabled).mockResolvedValue({
      ...SAMPLE_AUTO,
      enabled: false,
    });
    vi.mocked(api.triggerAutomationNow).mockResolvedValue(SAMPLE_RUN);
    vi.mocked(api.listAutomationRuns).mockResolvedValue([SAMPLE_RUN]);
    vi.mocked(api.listWebhookDeliveries).mockResolvedValue(SAMPLE_DELIVERIES);
    vi.mocked(api.onWebhookDeliveryReceived).mockResolvedValue(() => {});
    vi.mocked(api.createAutomation).mockResolvedValue({
      ...SAMPLE_AUTO,
      id: "auto-2",
      name: "Weekly Dependency Check",
    });
    vi.mocked(api.rotateAutomationWebhookSecret).mockResolvedValue({
      automation: {
        ...SAMPLE_WEBHOOK_AUTO,
        webhookSecretPreview: "••••99aa",
      },
      secret: "whsec_newrotatedsecret99aa",
    });
    vi.mocked(api.testAutomationWebhook).mockResolvedValue({
      validPayload: true,
      detectedEventType: "pull_request",
      matchedFilter: true,
      filterReason: null,
      projectLifecycleStatus: "paused",
      wouldSkipPausedProject: true,
      renderedPrompt: "Review PR #42: Fix race condition in queue worker",
      extractedVariables: {
        "event.type": "pull_request",
        "event.number": "42",
        "event.title": "Fix race condition in queue worker",
      },
      missingVariables: [],
      error: null,
    });
  });

  it("renders automations, toggles enabled state, triggers run-now, and opens run history", async () => {
    const onOpenSession = vi.fn();
    render(<AutomationsPanel onOpenSession={onOpenSession} />);

    expect(await screen.findByText("Nightly Test Audit")).toBeInTheDocument();
    expect(screen.getByText(/0 2 \* \* \* \(UTC\)/)).toBeInTheDocument();

    // Toggle enabled switch
    fireEvent.click(screen.getByRole("switch", { name: "Toggle Nightly Test Audit" }));
    await waitFor(() => {
      expect(api.toggleAutomationEnabled).toHaveBeenCalledWith("auto-1", false);
    });

    // Trigger Run Now on the first automation
    const runButtons = screen.getAllByRole("button", { name: /Run Now/i });
    fireEvent.click(runButtons[0]);
    await waitFor(() => {
      expect(api.triggerAutomationNow).toHaveBeenCalledWith("auto-1");
    });

    // Open History modal and click Open Session
    const historyButtons = screen.getAllByRole("button", { name: /History/i });
    fireEvent.click(historyButtons[0]);
    expect(await screen.findByText("All 42 tests passed.")).toBeInTheDocument();

    const historyModal = await screen.findByRole("dialog", {
      name: /History for Nightly Test Audit/,
    });
    expect(within(historyModal).getByText("Session sess-99")).toBeInTheDocument();
    fireEvent.click(
      within(historyModal).getByRole("button", { name: /Open Session/i }),
    );
    expect(onOpenSession).toHaveBeenCalledWith("sess-99");
  });

  it("confirms a manual run with a session banner and blocks Run Now while a run is active", async () => {
    const runningRun: AutomationRun = {
      ...SAMPLE_RUN,
      id: "run-live",
      status: "running",
      sessionId: "sess-live",
      outputSummary: null,
      finishedAt: null,
    };
    vi.mocked(api.listAutomations)
      .mockResolvedValueOnce([SAMPLE_AUTO])
      .mockResolvedValue([{ ...SAMPLE_AUTO, lastStatus: "running" }]);
    vi.mocked(api.listAutomationRuns)
      .mockResolvedValueOnce([])
      .mockResolvedValue([runningRun]);
    vi.mocked(api.triggerAutomationNow).mockResolvedValue(runningRun);
    const onOpenSession = vi.fn();
    render(<AutomationsPanel onOpenSession={onOpenSession} />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getByRole("button", { name: /Run Now/i }));

    expect(
      await screen.findByText(/Session started for 'Nightly Test Audit'/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /History \(1\)/i })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Open Running Session/i }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Open Session$/ }));
    expect(onOpenSession).toHaveBeenCalledWith("sess-live");
    expect(screen.queryByText(/Session started for/)).not.toBeInTheDocument();
  });

  it("shows a Starting… pending label while the Run Now RPC is in flight", async () => {
    vi.mocked(api.triggerAutomationNow).mockImplementation(
      () => new Promise<AutomationRun>(() => {}),
    );
    render(<AutomationsPanel onOpenSession={vi.fn()} />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getAllByRole("button", { name: /Run Now/i })[0]);

    const pendingButton = await screen.findByRole("button", { name: /Starting/i });
    expect(pendingButton).toBeDisabled();
  });

  it("disables Run Now and links the active session when a run is already running", async () => {
    const runningRun: AutomationRun = {
      ...SAMPLE_RUN,
      id: "run-live",
      status: "running",
      sessionId: "sess-live",
      outputSummary: null,
      finishedAt: null,
    };
    vi.mocked(api.listAutomations).mockResolvedValue([{ ...SAMPLE_AUTO, lastStatus: "running" }]);
    vi.mocked(api.listAutomationRuns).mockResolvedValue([runningRun]);
    const onOpenSession = vi.fn();
    render(<AutomationsPanel onOpenSession={onOpenSession} />);
    await screen.findByText("Nightly Test Audit");

    expect(screen.getByRole("button", { name: /Run Now/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Open Running Session/i }));
    expect(onOpenSession).toHaveBeenCalledWith("sess-live");
    expect(api.triggerAutomationNow).not.toHaveBeenCalled();
  });

  it("shows the latest session directly on a completed automation card", async () => {
    const onOpenSession = vi.fn();
    render(<AutomationsPanel onOpenSession={onOpenSession} />);
    await screen.findByText("Nightly Test Audit");

    const viewSessionButton = screen.getAllByRole("button", { name: /View Session/i })[0];
    const headerRow = viewSessionButton.parentElement!;
    expect(headerRow).toHaveTextContent(/completed/i);
    expect(within(headerRow).queryByRole("button", { name: /Run Now/i })).toBeNull();

    fireEvent.click(viewSessionButton);
    expect(onOpenSession).toHaveBeenCalledWith("sess-99");
    expect(screen.getAllByRole("button", { name: /History \(1\)/i }).length).toBeGreaterThan(0);
  });

  it("truncates long session ids in run history without a leading separator", async () => {
    vi.mocked(api.listAutomationRuns).mockResolvedValue([
      {
        ...SAMPLE_RUN,
        id: "run-long",
        sessionId: "auto-sess-manual-176727643428692-3",
      },
      {
        ...SAMPLE_RUN,
        id: "run-sep",
        sessionId: "auto-sess-manual-1767276434286___-1234",
      },
    ]);
    render(<AutomationsPanel />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getAllByRole("button", { name: /History/i })[0]);
    const historyModal = await screen.findByRole("dialog", {
      name: /History for Nightly Test Audit/,
    });
    expect(within(historyModal).getByText("Session 428692-3")).toBeInTheDocument();
    expect(within(historyModal).getByText("Session 1234")).toBeInTheDocument();
    expect(within(historyModal).queryByText(/Session [_.-]/)).not.toBeInTheDocument();
  });

  it("keeps manual runs available for paused automations and explains why", async () => {
    render(<AutomationsPanel />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getByRole("switch", { name: "Toggle Nightly Test Audit" }));
    await waitFor(() => {
      expect(api.toggleAutomationEnabled).toHaveBeenCalledWith("auto-1", false);
    });

    const helper = screen.getByText(/Manual runs allowed while paused/);
    expect(helper.tagName).toBe("SPAN");
    expect(helper.closest("button")).toBeNull();
    expect(helper).toHaveClass("text-muted-foreground");
    expect(screen.getAllByRole("button", { name: /Run Now/i })[0]).not.toBeDisabled();
  });

  it("does not show the empty state after a load error, retries, and reports load status", async () => {
    vi.mocked(api.listAutomations).mockRejectedValueOnce(new Error("simulated backend error"));
    vi.mocked(api.listAutomationRuns).mockResolvedValue([SAMPLE_RUN]);
    const onLoadStateChange = vi.fn();
    render(<AutomationsPanel onLoadStateChange={onLoadStateChange} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/simulated backend error/);
    expect(screen.queryByText(/No automations configured yet/)).not.toBeInTheDocument();
    expect(onLoadStateChange).toHaveBeenCalledWith("loading");
    await waitFor(() => {
      expect(onLoadStateChange).toHaveBeenCalledWith("error");
    });

    const retryButton = screen.getByRole("button", { name: /Retry/i });
    vi.mocked(api.listAutomations).mockResolvedValue([SAMPLE_AUTO]);
    fireEvent.click(retryButton);

    expect(await screen.findByText("Nightly Test Audit")).toBeInTheDocument();
    await waitFor(() => {
      expect(onLoadStateChange).toHaveBeenLastCalledWith("ready");
    });
  });

  it("clears modal validation errors as soon as the corresponding field is edited", async () => {
    render(<AutomationsPanel />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getByRole("button", { name: /Add Automation/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Create Automation/i }));
    const modal = await screen.findByRole("dialog", { name: "New Scheduled Automation" });
    const nameInput = within(modal).getByPlaceholderText(/Nightly Test Suite Audit/i);
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    expect(within(modal).getByRole("alert")).toHaveTextContent(/automation name/i);

    fireEvent.change(nameInput, { target: { value: "Fixed name" } });
    expect(within(modal).queryByRole("alert")).not.toBeInTheDocument();
    expect(nameInput).not.toHaveAttribute("aria-invalid");
  });

  it("opens portaled modal with visual cron builder, zero native selects, and creates scheduled automation", async () => {
    render(<AutomationsPanel />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getByRole("button", { name: /Add Automation/i }));
    expect(await screen.findByText("New Scheduled Automation")).toBeInTheDocument();

    // Verify no native <select> elements exist in document
    expect(document.querySelectorAll("select").length).toBe(0);

    fireEvent.change(screen.getByPlaceholderText(/Nightly Test Suite Audit/i), {
      target: { value: "Weekly Dependency Check" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Weekly" }));
    fireEvent.change(screen.getByPlaceholderText(/Run tests for/i), {
      target: { value: "Audit outdated dependencies" },
    });

    fireEvent.click(screen.getByRole("button", { name: /Create Automation/i }));
    await waitFor(() => {
      expect(api.createAutomation).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Weekly Dependency Check",
          promptTemplate: "Audit outdated dependencies",
          cronExpression: "0 9 * * 1,2,3,4,5",
          timezone: "UTC",
          triggerType: "schedule",
        }),
      );
    });
  });

  it("creates a webhook automation with filter preset, custom rule, Test Webhook dry-run preview, and enqueue_task action", async () => {
    render(<AutomationsPanel projectId="proj-1" />);
    await screen.findByText("GitHub PR Auto-Review");

    fireEvent.click(screen.getByRole("button", { name: /Add Automation/i }));
    expect(await screen.findByText("New Scheduled Automation")).toBeInTheDocument();

    // Switch trigger type to Source Control Event
    fireEvent.click(screen.getByRole("button", { name: /Source Control Event/i }));
    expect(await screen.findByText("New Source Control Automation")).toBeInTheDocument();

    // Apply GitHub PR Opened filter preset
    fireEvent.click(screen.getByRole("button", { name: "GitHub: PR Opened" }));
    expect(screen.getByLabelText("Filter event types")).toHaveValue("pull_request");
    expect(screen.getByLabelText("Filter actions")).toHaveValue("opened, reopened");
    expect(screen.getByLabelText("Filter branches")).toHaveValue("main");

    // Add a custom payload rule and verify zero native <select>
    fireEvent.click(screen.getByRole("button", { name: /Add Rule/i }));
    fireEvent.change(screen.getByLabelText("Rule 1 path"), {
      target: { value: "pull_request.draft" },
    });
    fireEvent.change(screen.getByLabelText("Rule 1 value"), {
      target: { value: "false" },
    });
    expect(document.querySelectorAll("select").length).toBe(0);

    // Fill name & prompt
    fireEvent.change(screen.getByPlaceholderText(/Auto-Review Opened PRs/i), {
      target: { value: "PR Triage Webhook" },
    });
    fireEvent.change(screen.getByPlaceholderText(/Review \{\{event\.type\}\}/i), {
      target: { value: "Review PR #{{event.number}}: {{event.title}}" },
    });

    // Change Target Action via SearchableConfigSelect to Enqueue Task
    fireEvent.click(screen.getByRole("button", { name: "Target action" }));
    fireEvent.click(
      await screen.findByText("Enqueue Task (Mission Control Queue)"),
    );

    // Expand and run Test Webhook dry-run preview
    fireEvent.click(screen.getByRole("button", { name: /Test Webhook/i }));
    fireEvent.click(screen.getByRole("button", { name: /Run Test Webhook/i }));

    await waitFor(() => {
      expect(api.testAutomationWebhook).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "github",
          eventType: "pull_request",
          promptTemplate: "Review PR #{{event.number}}: {{event.title}}",
          projectId: "proj-1",
        }),
      );
    });

    expect(await screen.findByText("Filter Matched")).toBeInTheDocument();
    expect(
      screen.getByText("Review PR #42: Fix race condition in queue worker"),
    ).toBeInTheDocument();
    expect(screen.getByText(/skipped_project_paused/i)).toBeInTheDocument();

    // Save webhook automation
    fireEvent.click(screen.getByRole("button", { name: /Create Automation/i }));
    await waitFor(() => {
      expect(api.createAutomation).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "PR Triage Webhook",
          triggerType: "source_control_event",
          webhookProvider: "github",
          executionMode: "enqueue_task",
          projectId: "proj-1",
        }),
      );
    });
  });

  it("edits a webhook automation, displays copyable URL, and rotates signing secret", async () => {
    render(<AutomationsPanel />);
    await screen.findByText("GitHub PR Auto-Review");

    fireEvent.click(screen.getByRole("button", { name: "Edit GitHub PR Auto-Review" }));
    expect(await screen.findByText("Edit Automation")).toBeInTheDocument();

    const urlInput = screen.getByLabelText("Webhook endpoint URL") as HTMLInputElement;
    expect(urlInput.value).toContain("/api/webhooks/whk_abc123");
    expect(screen.getByText("••••f9e1")).toBeInTheDocument();

    // Rotate secret
    fireEvent.click(screen.getByRole("button", { name: /Rotate Secret/i }));
    await waitFor(() => {
      expect(api.rotateAutomationWebhookSecret).toHaveBeenCalledWith("auto-wh-1", null);
    });
    expect(await screen.findByText("whsec_newrotatedsecret99aa")).toBeInTheDocument();
    expect(screen.getByText(/active immediately/i)).toBeInTheDocument();
  });

  it("opens webhook delivery logs viewer showing accepted and skipped_project_paused statuses", async () => {
    const onOpenSession = vi.fn();
    render(<AutomationsPanel onOpenSession={onOpenSession} />);
    await screen.findByText("GitHub PR Auto-Review");

    fireEvent.click(screen.getByRole("button", { name: /Deliveries/i }));

    await waitFor(() => {
      expect(api.listWebhookDeliveries).toHaveBeenCalledWith("auto-wh-1", 50);
    });

    expect(await screen.findByText("Accepted")).toBeInTheDocument();
    expect(screen.getByText("Skipped (Project Paused)")).toBeInTheDocument();
    expect(screen.getByText("Project 'Helix' is paused")).toBeInTheDocument();

    // Expand first delivery to inspect resolvedPrompt & payloadPreview
    fireEvent.click(screen.getByRole("button", { name: "Toggle delivery details del-1" }));
    expect(await screen.findByText("Review PR #42: Fix queue race")).toBeInTheDocument();
    expect(screen.getByText("gh-delivery-001")).toBeInTheDocument();

    // Click Open Session on delivery
    fireEvent.click(screen.getByRole("button", { name: /Open Session/i }));
    expect(onOpenSession).toHaveBeenCalledWith("sess-wh-42");
  });

  it("lets Enqueue Task automations select Teamwork Mission Preset as the queued task type", async () => {
    render(<AutomationsPanel projectId="proj-1" />);
    await screen.findByText("GitHub PR Auto-Review");

    fireEvent.click(screen.getByRole("button", { name: /Add Automation/i }));
    expect(await screen.findByText("New Scheduled Automation")).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/Nightly Test Suite Audit/i), {
      target: { value: "Nightly Team Audit" },
    });

    // Set Target Action -> Enqueue Task
    fireEvent.click(screen.getByRole("button", { name: "Target action" }));
    fireEvent.click(
      await screen.findByText("Enqueue Task (Mission Control Queue)"),
    );

    // Pick Queued Task Type -> Teamwork Mission Preset
    fireEvent.click(screen.getByRole("button", { name: "Queued task type" }));
    fireEvent.click(await screen.findByText("Teamwork Mission Preset"));

    // Teamwork Preset selector should now be visible
    expect(
      screen.getByRole("button", { name: "Queued task teamwork preset" }),
    ).toBeInTheDocument();

    fireEvent.change(
      screen.getByPlaceholderText(/Run tests for/i),
      { target: { value: "Audit repo with teamwork" } },
    );

    fireEvent.click(screen.getByRole("button", { name: /Create Automation/i }));
    await waitFor(() => {
      expect(api.createAutomation).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Nightly Team Audit",
          executionMode: "enqueue_task",
          projectId: "proj-1",
          agentConnectionId: null,
          configOptionsJson: JSON.stringify({
            queuedTaskExecutionMode: "teamwork",
          }),
        }),
      );
    });
  });

  it("creates a prompt automation with probed model and thinking config options", async () => {
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue(SAMPLE_CONFIG_OPTIONS);
    render(<AutomationsPanel />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getByRole("button", { name: /Add Automation/i }));
    expect(await screen.findByText("New Scheduled Automation")).toBeInTheDocument();
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-1");
    });

    fireEvent.change(screen.getByPlaceholderText(/Nightly Test Suite Audit/i), {
      target: { value: "Modeled Audit" },
    });
    fireEvent.change(screen.getByPlaceholderText(/Run tests for/i), {
      target: { value: "Run audit with opus" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    fireEvent.click(await screen.findByRole("option", { name: "Claude Opus 4.1" }));
    fireEvent.click(screen.getByRole("button", { name: "Thinking level" }));
    fireEvent.click(await screen.findByRole("option", { name: "High" }));

    fireEvent.click(screen.getByRole("button", { name: /Create Automation/i }));
    await waitFor(() => {
      expect(api.createAutomation).toHaveBeenCalled();
    });
    const payload = vi.mocked(api.createAutomation).mock.calls[0][0];
    expect(JSON.parse(payload.configOptionsJson!)).toEqual({
      model: "claude-opus-4-1",
      thought_level: "high",
    });
  });

  it("hydrates existing model/thinking values and preserves unknown config keys on edit save", async () => {
    const existing: Automation = {
      ...SAMPLE_AUTO,
      configOptionsJson: JSON.stringify({
        model: "claude-sonnet-4-5",
        thought_level: "medium",
        customExtra: "keep-me",
      }),
    };
    vi.mocked(api.listAutomations).mockResolvedValue([existing]);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue(SAMPLE_CONFIG_OPTIONS);
    vi.mocked(api.updateAutomation).mockResolvedValue(existing);
    render(<AutomationsPanel />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getByRole("button", { name: "Edit Nightly Test Audit" }));
    expect(await screen.findByText("Edit Automation")).toBeInTheDocument();
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-1");
    });

    const modelButton = screen.getByRole("button", { name: "Model" });
    const thinkingButton = screen.getByRole("button", { name: "Thinking level" });
    await waitFor(() => {
      expect(modelButton).toHaveTextContent("Claude Sonnet 4.5");
      expect(thinkingButton).toHaveTextContent("Medium");
    });

    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(api.updateAutomation).toHaveBeenCalled();
    });
    const [id, payload] = vi.mocked(api.updateAutomation).mock.calls[0];
    expect(id).toBe("auto-1");
    expect(JSON.parse(payload.configOptionsJson!)).toEqual({
      model: "claude-sonnet-4-5",
      thought_level: "medium",
      customExtra: "keep-me",
    });
  });

  it("hydrates legacy alias config keys and removes a cleared model/thinking key", async () => {
    const existing: Automation = {
      ...SAMPLE_AUTO,
      configOptionsJson: JSON.stringify({
        model: "claude-opus-4-1",
        thinking: "high",
        customExtra: "keep-me",
      }),
    };
    vi.mocked(api.listAutomations).mockResolvedValue([existing]);
    vi.mocked(api.probeAgentConfigOptions).mockResolvedValue([
      SAMPLE_CONFIG_OPTIONS[0],
      {
        ...SAMPLE_CONFIG_OPTIONS[1],
        id: "effort",
        name: "Effort",
      },
    ]);
    vi.mocked(api.updateAutomation).mockResolvedValue(existing);
    render(<AutomationsPanel />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getByRole("button", { name: "Edit Nightly Test Audit" }));
    expect(await screen.findByText("Edit Automation")).toBeInTheDocument();
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-1");
    });

    const modelButton = screen.getByRole("button", { name: "Model" });
    const thinkingButton = screen.getByRole("button", { name: "Thinking level" });
    await waitFor(() => {
      expect(modelButton).toHaveTextContent("Claude Opus 4.1");
      expect(thinkingButton).toHaveTextContent("High");
    });

    fireEvent.click(thinkingButton);
    fireEvent.click(await screen.findByRole("option", { name: /Inherit/ }));

    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(api.updateAutomation).toHaveBeenCalled();
    });
    const [, payload] = vi.mocked(api.updateAutomation).mock.calls[0];
    expect(JSON.parse(payload.configOptionsJson!)).toEqual({
      model: "claude-opus-4-1",
      customExtra: "keep-me",
    });
  });

  it("re-probes agent config options when the selected agent changes", async () => {
    vi.mocked(api.listAgentConnections).mockResolvedValue([
      {
        id: "agent-1",
        name: "Claude Code",
        transport: "stdio",
        config: "{}",
        is_default: true,
        default_config_options: "{}",
        created_at: "2026-12-20T00:00:00Z",
      },
      {
        id: "agent-2",
        name: "Codex CLI",
        transport: "stdio",
        config: "{}",
        is_default: false,
        default_config_options: "{}",
        created_at: "2026-12-20T00:00:00Z",
      },
    ]);
    vi.mocked(api.probeAgentConfigOptions).mockImplementation(async (agentId) => {
      if (agentId === "agent-2") {
        return [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gpt-5",
            options: [{ value: "gpt-5", name: "GPT-5" }],
          },
        ];
      }
      return SAMPLE_CONFIG_OPTIONS;
    });
    render(<AutomationsPanel />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getByRole("button", { name: /Add Automation/i }));
    expect(await screen.findByText("New Scheduled Automation")).toBeInTheDocument();
    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-1");
    });

    fireEvent.click(screen.getByRole("button", { name: "Agent" }));
    fireEvent.click(await screen.findByText("Codex CLI"));

    await waitFor(() => {
      expect(api.probeAgentConfigOptions).toHaveBeenCalledWith("agent-2");
    });

    fireEvent.click(screen.getByRole("button", { name: "Model" }));
    expect(await screen.findByRole("option", { name: "GPT-5" })).toBeInTheDocument();
  });

  it("hides model/thinking selectors for remote worker targets and preserves configOptionsJson", async () => {
    const remoteAuto: Automation = {
      ...SAMPLE_AUTO,
      targetNodeId: "node-remote",
      configOptionsJson: JSON.stringify({
        model: "claude-opus-4-1",
        thinking: "high",
        foo: "bar",
      }),
    };
    vi.mocked(api.listAutomations).mockResolvedValue([remoteAuto]);
    vi.mocked(api.listWorkerNodes).mockResolvedValue([
      {
        id: "node-remote",
        name: "Build Box",
        kind: "remote_helix",
        url: "http://10.0.0.5:7878",
        hasToken: true,
        labels: [],
        configJson: "{}",
        enabled: true,
        createdAt: "2026-12-20T00:00:00Z",
        updatedAt: "2026-12-20T00:00:00Z",
      },
    ]);
    vi.mocked(api.updateAutomation).mockResolvedValue(remoteAuto);
    render(<AutomationsPanel />);
    await screen.findByText("Nightly Test Audit");

    fireEvent.click(screen.getByRole("button", { name: "Edit Nightly Test Audit" }));
    expect(await screen.findByText("Edit Automation")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Model" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Thinking level" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(api.updateAutomation).toHaveBeenCalled();
    });
    const [, payload] = vi.mocked(api.updateAutomation).mock.calls[0];
    expect(payload.configOptionsJson).toBe(remoteAuto.configOptionsJson);
  });
});
