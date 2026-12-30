import { beforeEach, describe, expect, it, vi } from "vitest";
import { backendInvoke } from "./backend";
import { createAppApiMock } from "./appTestHelpers";
import {
  createWorkflowOutboundWebhook,
  createWorkflowWebhookEndpoint,
  deleteWorkflowOutboundWebhook,
  deleteWorkflowWebhookEndpoint,
  getWorkflowWebhookDelivery,
  listWorkflowOutboundDeliveries,
  listWorkflowOutboundWebhooks,
  listWorkflowWebhookDeliveries,
  listWorkflowWebhookEndpoints,
  replayWorkflowWebhookDelivery,
  rotateWorkflowOutboundSecret,
  rotateWorkflowWebhookSecret,
  updateWorkflowOutboundWebhook,
  updateWorkflowWebhookEndpoint,
} from "./api";
import type {
  CreateWorkflowOutboundWebhookInput,
  CreateWorkflowWebhookEndpointInput,
  UpdateWorkflowOutboundWebhookInput,
  UpdateWorkflowWebhookEndpointInput,
} from "./types";

vi.mock("./backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./backend")>();
  return {
    ...actual,
    backendInvoke: vi.fn().mockResolvedValue({}),
  };
});

const mockedBackendInvoke = vi.mocked(backendInvoke);

describe("Workflow Webhooks API bindings (#384)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedBackendInvoke.mockResolvedValue({});
  });

  it("invokes inbound workflow webhook endpoint CRUD & secret rotation RPCs with camelCase args", async () => {
    const createInput: CreateWorkflowWebhookEndpointInput = {
      projectId: "proj-1",
      workflowId: "repo:issue-triage",
      workflowSlug: "issue-triage",
      enabled: true,
      authMode: "hmac_sha256",
      replayWindowSeconds: 300,
      inputMapping: {
        issue_number: "$.issue.number",
        issue_title: "$.issue.title",
      },
      filterRules: {
        eventTypes: ["issues"],
        actions: ["opened"],
        rules: [
          {
            path: "$.issue.state",
            operator: "equals",
            value: "open",
          },
        ],
      },
    };
    await createWorkflowWebhookEndpoint(createInput);
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "create_workflow_webhook_endpoint",
      { input: createInput },
    );

    await listWorkflowWebhookEndpoints();
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "list_workflow_webhook_endpoints",
      { projectId: null, workflowSlug: null },
    );

    await listWorkflowWebhookEndpoints("proj-1", "issue-triage");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "list_workflow_webhook_endpoints",
      { projectId: "proj-1", workflowSlug: "issue-triage" },
    );

    const updateInput: UpdateWorkflowWebhookEndpointInput = {
      enabled: false,
      authMode: "either",
      replayWindowSeconds: 600,
      inputMapping: { title: "$.title" },
      filterRules: { actions: ["opened", "reopened"] },
    };
    await updateWorkflowWebhookEndpoint("ep-1", updateInput);
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "update_workflow_webhook_endpoint",
      { id: "ep-1", input: updateInput },
    );

    await deleteWorkflowWebhookEndpoint("ep-1");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "delete_workflow_webhook_endpoint",
      { id: "ep-1" },
    );

    await rotateWorkflowWebhookSecret("ep-1");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "rotate_workflow_webhook_secret",
      { id: "ep-1", customSecret: null },
    );

    await rotateWorkflowWebhookSecret("ep-1", "whsec_custom_value");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "rotate_workflow_webhook_secret",
      { id: "ep-1", customSecret: "whsec_custom_value" },
    );
  });

  it("invokes inbound delivery listing, detail, and replay RPCs with camelCase args", async () => {
    await listWorkflowWebhookDeliveries();
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "list_workflow_webhook_deliveries",
      { endpointId: null, workflowSlug: null, limit: null },
    );

    await listWorkflowWebhookDeliveries({
      endpointId: "ep-1",
      workflowSlug: "issue-triage",
      limit: 25,
    });
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "list_workflow_webhook_deliveries",
      { endpointId: "ep-1", workflowSlug: "issue-triage", limit: 25 },
    );

    await getWorkflowWebhookDelivery("del-1");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "get_workflow_webhook_delivery",
      { id: "del-1" },
    );

    await replayWorkflowWebhookDelivery("del-1");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "replay_workflow_webhook_delivery",
      { deliveryId: "del-1" },
    );
  });

  it("invokes outbound workflow webhook CRUD, secret rotation, and delivery listing RPCs with camelCase args", async () => {
    const createOutboundInput: CreateWorkflowOutboundWebhookInput = {
      projectId: "proj-1",
      name: "Slack Gate Alerts",
      url: "https://hooks.example.com/helix",
      events: [
        "workflow.run.started",
        "workflow.gate.awaiting",
        "workflow.gate.resolved",
        "workflow.run.completed",
        "workflow.run.failed",
      ],
      enabled: true,
      maxRetries: 5,
    };
    await createWorkflowOutboundWebhook(createOutboundInput);
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "create_workflow_outbound_webhook",
      { input: createOutboundInput },
    );

    await listWorkflowOutboundWebhooks();
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "list_workflow_outbound_webhooks",
      { projectId: null },
    );

    await listWorkflowOutboundWebhooks("proj-1");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "list_workflow_outbound_webhooks",
      { projectId: "proj-1" },
    );

    const updateOutboundInput: UpdateWorkflowOutboundWebhookInput = {
      name: "Updated Alerts",
      url: "https://hooks.example.com/helix-v2",
      events: ["workflow.gate.awaiting", "workflow.run.failed"],
      enabled: false,
      maxRetries: 2,
    };
    await updateWorkflowOutboundWebhook("out-1", updateOutboundInput);
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "update_workflow_outbound_webhook",
      { id: "out-1", input: updateOutboundInput },
    );

    await deleteWorkflowOutboundWebhook("out-1");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "delete_workflow_outbound_webhook",
      { id: "out-1" },
    );

    await rotateWorkflowOutboundSecret("out-1");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "rotate_workflow_outbound_secret",
      { id: "out-1", customSecret: null },
    );

    await rotateWorkflowOutboundSecret("out-1", "whsec_outbound_rotated");
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "rotate_workflow_outbound_secret",
      { id: "out-1", customSecret: "whsec_outbound_rotated" },
    );

    await listWorkflowOutboundDeliveries();
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "list_workflow_outbound_deliveries",
      { webhookId: null, runId: null, limit: null },
    );

    await listWorkflowOutboundDeliveries({
      webhookId: "out-1",
      runId: "run-42",
      limit: 100,
    });
    expect(mockedBackendInvoke).toHaveBeenCalledWith(
      "list_workflow_outbound_deliveries",
      { webhookId: "out-1", runId: "run-42", limit: 100 },
    );
  });

  it("exposes matching mocks for every workflow webhook api export in createAppApiMock", () => {
    const apiMock = createAppApiMock();
    const expectedExports = [
      "createWorkflowWebhookEndpoint",
      "listWorkflowWebhookEndpoints",
      "updateWorkflowWebhookEndpoint",
      "deleteWorkflowWebhookEndpoint",
      "rotateWorkflowWebhookSecret",
      "listWorkflowWebhookDeliveries",
      "getWorkflowWebhookDelivery",
      "replayWorkflowWebhookDelivery",
      "createWorkflowOutboundWebhook",
      "listWorkflowOutboundWebhooks",
      "updateWorkflowOutboundWebhook",
      "deleteWorkflowOutboundWebhook",
      "rotateWorkflowOutboundSecret",
      "listWorkflowOutboundDeliveries",
    ] as const;

    for (const exportName of expectedExports) {
      expect(typeof apiMock[exportName]).toBe("function");
    }
  });
});
