use serde_json::{json, Value};

/// Stable OpenAPI contract version served at `GET /api/openapi.json` and committed to `docs/openapi.json`.
pub const OPENAPI_CONTRACT_VERSION: &str = "1.0.0";

fn rpc_security() -> Value {
    json!([{
        "DeviceBearerAuth": [],
        "DeviceIdHeader": []
    }])
}

fn rpc_error_responses() -> Value {
    json!({
        "400": {
            "description": "Invalid command parameters or request payload",
            "content": {
                "application/json": {
                    "schema": { "$ref": "#/components/schemas/ErrorResponse" }
                }
            }
        },
        "401": {
            "description": "Missing or invalid paired device token",
            "content": {
                "application/json": {
                    "schema": { "$ref": "#/components/schemas/ErrorResponse" }
                }
            }
        },
        "403": {
            "description": "Paired device token lacks required rpc:full scope",
            "content": {
                "application/json": {
                    "schema": { "$ref": "#/components/schemas/ErrorResponse" }
                }
            }
        }
    })
}

fn rpc_post_operation(
    tag: &str,
    operation_id: &str,
    summary: &str,
    description: &str,
    request_schema: Value,
    response_description: &str,
    response_schema: Value,
) -> Value {
    let mut responses = rpc_error_responses();
    responses["200"] = json!({
        "description": response_description,
        "content": {
            "application/json": {
                "schema": response_schema
            }
        }
    });

    json!({
        "post": {
            "tags": [tag],
            "operationId": operation_id,
            "summary": summary,
            "description": description,
            "security": rpc_security(),
            "requestBody": {
                "required": true,
                "content": {
                    "application/json": {
                        "schema": request_schema
                    }
                }
            },
            "responses": responses
        }
    })
}

fn outbound_webhook_operation(event_name: &str, summary: &str, description: &str) -> Value {
    json!({
        "post": {
            "tags": ["Workflow Webhooks (Outbound)"],
            "operationId": format!("outboundEvent_{}", event_name.replace('.', "_")),
            "summary": summary,
            "description": description,
            "parameters": [
                {
                    "name": "X-Helix-Signature-256",
                    "in": "header",
                    "required": false,
                    "description": "HMAC-SHA256 hex digest formatted as `sha256=<hex>` computed over the exact raw request body bytes when a signing secret is configured.",
                    "schema": { "type": "string" }
                },
                {
                    "name": "X-Helix-Event",
                    "in": "header",
                    "required": true,
                    "description": "Workflow lifecycle event name.",
                    "schema": { "type": "string", "const": event_name }
                },
                {
                    "name": "X-Helix-Delivery",
                    "in": "header",
                    "required": true,
                    "description": "Unique delivery UUID for deduplication on the receiver side.",
                    "schema": { "type": "string", "format": "uuid" }
                },
                {
                    "name": "X-Helix-Timestamp",
                    "in": "header",
                    "required": true,
                    "description": "Unix epoch timestamp in seconds when Helix emitted the delivery.",
                    "schema": { "type": "string" }
                }
            ],
            "requestBody": {
                "required": true,
                "content": {
                    "application/json": {
                        "schema": { "$ref": "#/components/schemas/WorkflowOutboundEventPayload" }
                    }
                }
            },
            "responses": {
                "200": {
                    "description": "Any 2xx response acknowledges delivery."
                }
            }
        }
    })
}

/// Builds the canonical OpenAPI 3.1.0 specification document for Helix HTTP & Workflow APIs.
pub fn build_openapi_spec() -> Value {
    let mut paths = serde_json::Map::new();
    insert_core_and_workflow_paths(&mut paths);
    insert_webhook_paths(&mut paths);

    let mut schemas = serde_json::Map::new();
    insert_workflow_schemas(&mut schemas);
    insert_webhook_schemas(&mut schemas);

    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "Helix Workflow & Webhook API",
            "version": OPENAPI_CONTRACT_VERSION,
            "description": "HTTP and RPC API specification for Helix declarative workflows, inbound and outbound workflow webhooks, delivery diagnostics and replay, human approval gates, run inspection, and server health."
        },
        "servers": [
            {
                "url": "http://127.0.0.1:4177",
                "description": "Local Helix server (port configurable via --port)"
            }
        ],
        "tags": [
            {
                "name": "Health",
                "description": "Server liveness, version, and environment metadata."
            },
            {
                "name": "OpenAPI",
                "description": "Machine-readable OpenAPI 3.1.0 schema discovery."
            },
            {
                "name": "Workflows",
                "description": "Declarative workflow catalog, validation, authoring, and execution."
            },
            {
                "name": "Workflow Webhooks (Inbound)",
                "description": "Inbound HTTP workflow webhook triggers and endpoint management."
            },
            {
                "name": "Workflow Webhooks (Outbound)",
                "description": "Outbound workflow lifecycle webhook subscriptions and signed event deliveries."
            },
            {
                "name": "Workflow Deliveries",
                "description": "Inbound and outbound webhook delivery logs and one-click replay."
            },
            {
                "name": "Workflow Runs & Gates",
                "description": "Workflow run inspection, cancellation, and durable human approval gates."
            }
        ],
        "paths": Value::Object(paths),
        "webhooks": build_outbound_webhooks(),
        "components": {
            "securitySchemes": build_security_schemes(),
            "schemas": Value::Object(schemas)
        }
    })
}

fn build_outbound_webhooks() -> Value {
    json!({
        "workflow.run.started": outbound_webhook_operation(
            "workflow.run.started",
            "Workflow run started",
            "Emitted asynchronously when a declarative workflow run starts executing."
        ),
        "workflow.gate.awaiting": outbound_webhook_operation(
            "workflow.gate.awaiting",
            "Workflow human approval gate awaiting decision",
            "Emitted asynchronously when a workflow run pauses at a human_gate step."
        ),
        "workflow.gate.resolved": outbound_webhook_operation(
            "workflow.gate.resolved",
            "Workflow human approval gate resolved",
            "Emitted asynchronously when a paused human_gate step is approved, sent for rework, or aborted."
        ),
        "workflow.run.completed": outbound_webhook_operation(
            "workflow.run.completed",
            "Workflow run completed",
            "Emitted asynchronously when a workflow run finishes successfully."
        ),
        "workflow.run.failed": outbound_webhook_operation(
            "workflow.run.failed",
            "Workflow run failed",
            "Emitted asynchronously when a workflow run terminates with a failure or abort."
        )
    })
}

fn build_security_schemes() -> Value {
    json!({
        "DeviceBearerAuth": {
            "type": "http",
            "scheme": "bearer",
            "description": "Paired device bearer token obtained via /api/auth/pair."
        },
        "DeviceIdHeader": {
            "type": "apiKey",
            "in": "header",
            "name": "X-Helix-Device-Id",
            "description": "Paired device identifier matching the bearer token."
        },
        "WebhookHmacSignature": {
            "type": "apiKey",
            "in": "header",
            "name": "X-Helix-Signature-256",
            "description": "HMAC-SHA256 hex digest formatted as `sha256=<hex>` over exact raw request body bytes (`X-Hub-Signature-256` is also accepted)."
        },
        "WebhookBearerAuth": {
            "type": "http",
            "scheme": "bearer",
            "description": "Shared webhook secret supplied via `Authorization: Bearer <secret>` when authMode is `bearer` or `either`."
        },
        "WebhookSecretHeader": {
            "type": "apiKey",
            "in": "header",
            "name": "X-Helix-Secret",
            "description": "Shared webhook secret header accepted when authMode is `bearer` or `either`."
        }
    })
}

fn insert_core_and_workflow_paths(paths: &mut serde_json::Map<String, Value>) {
    paths.insert(
        "/api/health".to_string(),
        json!({
            "get": {
                "tags": ["Health"],
                "operationId": "getHealth",
                "summary": "Check server health and metadata",
                "description": "Returns liveness status, environment identifier, OS/architecture, version, and self-update support metadata.",
                "responses": {
                    "200": {
                        "description": "Server is healthy",
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/HealthResponse" }
                            }
                        }
                    }
                }
            }
        }),
    );
    paths.insert(
        "/api/openapi.json".to_string(),
        json!({
            "get": {
                "tags": ["OpenAPI"],
                "operationId": "getOpenApiSpec",
                "summary": "Fetch OpenAPI 3.1.0 specification",
                "description": "Returns the canonical OpenAPI 3.1.0 JSON document generated directly from the server builder.",
                "responses": {
                    "200": {
                        "description": "OpenAPI 3.1.0 JSON specification",
                        "content": {
                            "application/json": {
                                "schema": { "type": "object" }
                            }
                        }
                    }
                }
            }
        }),
    );
    paths.insert(
        "/api/webhooks/workflows/{slug}".to_string(),
        json!({
            "post": {
                "tags": ["Workflow Webhooks (Inbound)"],
                "operationId": "triggerWorkflowWebhook",
                "summary": "Trigger a workflow via inbound HTTP webhook",
                "description": "Verifies HMAC-SHA256 (`X-Hub-Signature-256` or `X-Helix-Signature-256`) over the exact raw request body bytes or Bearer/secret header (`Authorization: Bearer <secret>` / `X-Helix-Secret`), enforces the `X-Helix-Timestamp` replay window when provided, deduplicates delivery IDs atomically, applies filter rules and JSONPath input mappings, and starts a workflow run.",
                "security": [
                    { "WebhookHmacSignature": [] },
                    { "WebhookBearerAuth": [] },
                    { "WebhookSecretHeader": [] }
                ],
                "parameters": [
                    {
                        "name": "slug",
                        "in": "path",
                        "required": true,
                        "description": "Workflow webhook slug configured on an enabled inbound endpoint.",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "projectId",
                        "in": "query",
                        "required": false,
                        "description": "Optional project ID to disambiguate endpoints sharing a workflow slug across projects.",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "X-Hub-Signature-256",
                        "in": "header",
                        "required": false,
                        "description": "GitHub-style HMAC-SHA256 digest (`sha256=<hex>`) over exact raw request body bytes.",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "X-Helix-Signature-256",
                        "in": "header",
                        "required": false,
                        "description": "Helix HMAC-SHA256 digest (`sha256=<hex>`) over exact raw request body bytes.",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "X-Helix-Secret",
                        "in": "header",
                        "required": false,
                        "description": "Shared secret header accepted when endpoint authMode is `bearer` or `either`.",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "X-Helix-Timestamp",
                        "in": "header",
                        "required": false,
                        "description": "Unix epoch seconds (or RFC 3339 timestamp) checked against the endpoint's `replayWindowSeconds`.",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "X-Delivery-Id",
                        "in": "header",
                        "required": false,
                        "description": "Idempotency delivery identifier. `X-GitHub-Delivery` and `Idempotency-Key` are also supported.",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "Idempotency-Key",
                        "in": "header",
                        "required": false,
                        "description": "Standard idempotency key header used for atomic deduplication.",
                        "schema": { "type": "string" }
                    },
                    {
                        "name": "X-GitHub-Event",
                        "in": "header",
                        "required": false,
                        "description": "Optional provider event type header used by filter predicates.",
                        "schema": { "type": "string" }
                    }
                ],
                "requestBody": {
                    "required": true,
                    "description": "Arbitrary JSON webhook payload mapped into typed workflow inputs.",
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "additionalProperties": true
                            }
                        }
                    }
                },
                "responses": {
                    "200": {
                        "description": "Delivery was deduplicated (`status: duplicate`, returning the original `runId`) or filtered (`status: filtered`, no run launched).",
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/InboundWorkflowWebhookOutcome" }
                            }
                        }
                    },
                    "202": {
                        "description": "Delivery accepted and workflow run launched.",
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/InboundWorkflowWebhookOutcome" }
                            }
                        }
                    },
                    "400": {
                        "description": "Malformed JSON payload or unparseable `X-Helix-Timestamp` header.",
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/InboundWorkflowWebhookOutcome" }
                            }
                        }
                    },
                    "401": {
                        "description": "Missing or invalid webhook authentication, or timestamp outside the configured replay window.",
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/InboundWorkflowWebhookOutcome" }
                            }
                        }
                    },
                    "404": {
                        "description": "No enabled inbound workflow webhook endpoint exists for the requested slug.",
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/InboundWorkflowWebhookOutcome" }
                            }
                        }
                    },
                    "413": {
                        "description": "Request body exceeded the 2 MiB inbound workflow webhook payload limit.",
                        "content": {
                            "text/plain": {
                                "schema": { "type": "string" }
                            }
                        }
                    },
                    "422": {
                        "description": "Mapped inputs failed required workflow input validation, or strict workflow binding/target resolution failed (`code: BINDING_UNRESOLVED` or `TARGET_NODE_NOT_FOUND` with per-actor `details`, delivery status `rejected_bindings`; no run is created).",
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/InboundWorkflowWebhookOutcome" }
                            }
                        }
                    },
                    "429": {
                        "description": "Inbound workflow webhook rate limit exceeded.",
                        "content": {
                            "application/json": {
                                "schema": { "$ref": "#/components/schemas/InboundWorkflowWebhookOutcome" }
                            }
                        }
                    }
                }
            }
        }),
    );

    paths.insert(
        "/api/rpc/list_workflows".to_string(),
        rpc_post_operation(
            "Workflows",
            "listWorkflows",
            "List available workflows",
            "Lists declarative workflows across Repo, Workspace, and Built-in Blueprint scopes. Set allProjects to true for All-projects scope: repo workflows from every non-archived project with a working directory (with project-qualified workflow ids) plus workspace and built-in workflows. allProjects cannot be combined with projectId.",
            json!({
                "type": "object",
                "properties": {
                    "projectId": { "type": ["string", "null"] },
                    "allProjects": { "type": ["boolean", "null"], "default": false }
                }
            }),
            "Array of workflow summaries",
            json!({
                "type": "array",
                "items": { "$ref": "#/components/schemas/WorkflowSummary" }
            }),
        ),
    );
    paths.insert(
        "/api/rpc/get_workflow".to_string(),
        rpc_post_operation(
            "Workflows",
            "getWorkflow",
            "Get a workflow definition",
            "Fetches a workflow record including raw YAML/Markdown content and parsed definition.",
            json!({
                "type": "object",
                "required": ["workflowId"],
                "properties": {
                    "workflowId": { "type": "string" },
                    "projectId": { "type": ["string", "null"] }
                }
            }),
            "Workflow record",
            json!({ "$ref": "#/components/schemas/WorkflowRecord" }),
        ),
    );
    paths.insert(
        "/api/rpc/validate_workflow".to_string(),
        rpc_post_operation(
            "Workflows",
            "validateWorkflow",
            "Validate workflow YAML or Markdown",
            "Validates raw workflow content against schema, DAG, check, loop, and input/output rules plus persisted agent catalogs for explicit agent/model bindings. Pass projectId to resolve project default agent context.",
            json!({
                "type": "object",
                "required": ["rawContent"],
                "properties": {
                    "rawContent": { "type": "string" },
                    "format": { "type": ["string", "null"], "enum": ["yaml", "markdown", null] },
                    "projectId": { "type": ["string", "null"] },
                    "targetScope": { "type": ["string", "null"], "enum": ["repo", "workspace", null] }
                }
            }),
            "Validation diagnostics",
            json!({ "$ref": "#/components/schemas/WorkflowValidationResult" }),
        ),
    );
    paths.insert(
        "/api/rpc/save_workflow".to_string(),
        rpc_post_operation(
            "Workflows",
            "saveWorkflow",
            "Create or update a workflow",
            "Saves a workflow definition into Repo or Workspace scope.",
            json!({
                "type": "object",
                "required": ["input"],
                "properties": {
                    "input": { "$ref": "#/components/schemas/SaveWorkflowInput" }
                }
            }),
            "Saved workflow record",
            json!({ "$ref": "#/components/schemas/WorkflowRecord" }),
        ),
    );
    paths.insert(
        "/api/rpc/delete_workflow".to_string(),
        rpc_post_operation(
            "Workflows",
            "deleteWorkflow",
            "Delete a workflow",
            "Deletes a Repo or Workspace scoped workflow.",
            json!({
                "type": "object",
                "required": ["workflowId"],
                "properties": {
                    "workflowId": { "type": "string" },
                    "projectId": { "type": ["string", "null"] }
                }
            }),
            "Workflow deleted",
            json!({ "type": "null" }),
        ),
    );
    paths.insert(
        "/api/rpc/fork_workflow".to_string(),
        rpc_post_operation(
            "Workflows",
            "forkWorkflow",
            "Fork a workflow",
            "Clones an existing workflow into a target Repo or Workspace scope.",
            json!({
                "type": "object",
                "required": ["input"],
                "properties": {
                    "input": { "$ref": "#/components/schemas/ForkWorkflowInput" }
                }
            }),
            "Forked workflow record",
            json!({ "$ref": "#/components/schemas/WorkflowRecord" }),
        ),
    );
    paths.insert(
        "/api/rpc/generate_workflow_with_ai".to_string(),
        rpc_post_operation(
            "Workflows",
            "generateWorkflowWithAi",
            "Generate or refine a workflow with AI",
            "Generates a new helix.workflow/v1 workflow from a natural-language prompt or refines an existing workflow using the configured ACP agent, grounded in detected repository stack commands and bounded project context, and up to 3 automatic validation-driven repair passes. When `clarifyFirst` is true, missing material details may produce a `needsInput` outcome with one round of clarifying questions; after answers are supplied the draft is forced. Impossible requests return an `unsupported` outcome with a friendly explanation and alternatives instead of an error. Progress is broadcast on the `workflow-ai-progress` event.",
            json!({
                "type": "object",
                "required": ["input"],
                "properties": {
                    "input": { "$ref": "#/components/schemas/GenerateWorkflowWithAiInput" }
                }
            }),
            "Generated workflow draft, validation diagnostics, summary, and detected stack signals",
            json!({ "$ref": "#/components/schemas/GeneratedWorkflowResult" }),
        ),
    );
    paths.insert(
        "/api/rpc/start_workflow_run".to_string(),
        rpc_post_operation(
            "Workflow Runs & Gates",
            "startWorkflowRun",
            "Start a workflow run",
            "Compiles a declarative workflow into a DAG run and begins execution.",
            json!({
                "type": "object",
                "required": ["input"],
                "properties": {
                    "input": { "$ref": "#/components/schemas/StartWorkflowRunInput" }
                }
            }),
            "Started workflow run",
            json!({ "$ref": "#/components/schemas/TeamworkRun" }),
        ),
    );
    paths.insert(
        "/api/rpc/preview_workflow_run".to_string(),
        rpc_post_operation(
            "Workflow Runs & Gates",
            "previewWorkflowRun",
            "Preview a workflow run's binding resolution",
            "Dry-run launch preflight: resolves agent/model bindings for every actor under the effective binding policy without persisting a run. For strict workflows that fail strict resolution but resolve under fallback, returns the fallback binding report/warnings with `requiresFallbackConfirmation: true` and the strict failure details in `errors`.",
            json!({
                "type": "object",
                "required": ["input"],
                "properties": {
                    "input": { "$ref": "#/components/schemas/StartWorkflowRunInput" }
                }
            }),
            "Workflow binding preview",
            json!({ "$ref": "#/components/schemas/WorkflowBindingPreview" }),
        ),
    );
    paths.insert(
        "/api/rpc/resolve_workflow_gate".to_string(),
        rpc_post_operation(
            "Workflow Runs & Gates",
            "resolveWorkflowGate",
            "Resolve a paused human approval gate",
            "Atomically approves, requests rework on, or aborts a paused human_gate step.",
            json!({
                "type": "object",
                "required": ["input"],
                "properties": {
                    "input": { "$ref": "#/components/schemas/ResolveWorkflowGateInput" }
                }
            }),
            "Gate resolution result",
            json!({ "$ref": "#/components/schemas/ResolveWorkflowGateResult" }),
        ),
    );
    paths.insert(
        "/api/rpc/get_teamwork_run_snapshot".to_string(),
        rpc_post_operation(
            "Workflow Runs & Gates",
            "getTeamworkRunSnapshot",
            "Inspect a workflow or teamwork run snapshot",
            "Returns the run record, stage/task execution states, gate payloads, outputs, and board notes.",
            json!({
                "type": "object",
                "required": ["runId"],
                "properties": {
                    "runId": { "type": "string" }
                }
            }),
            "Run snapshot",
            json!({ "$ref": "#/components/schemas/TeamworkRunSnapshot" }),
        ),
    );
    paths.insert(
        "/api/rpc/list_teamwork_runs_for_session".to_string(),
        rpc_post_operation(
            "Workflow Runs & Gates",
            "listTeamworkRunsForSession",
            "List runs for a session",
            "Lists workflow and teamwork runs attached to a session.",
            json!({
                "type": "object",
                "required": ["sessionId"],
                "properties": {
                    "sessionId": { "type": "string" }
                }
            }),
            "Array of runs",
            json!({
                "type": "array",
                "items": { "$ref": "#/components/schemas/TeamworkRun" }
            }),
        ),
    );
    paths.insert(
        "/api/rpc/cancel_teamwork_run".to_string(),
        rpc_post_operation(
            "Workflow Runs & Gates",
            "cancelTeamworkRun",
            "Cancel an active workflow run",
            "Cancels a running or gate-paused workflow run.",
            json!({
                "type": "object",
                "required": ["runId"],
                "properties": {
                    "runId": { "type": "string" }
                }
            }),
            "Cancelled run",
            json!({ "$ref": "#/components/schemas/TeamworkRun" }),
        ),
    );
    paths.insert(
        "/api/rpc/list_worker_agent_connections".to_string(),
        rpc_post_operation(
            "Worker Nodes",
            "listWorkerAgentConnections",
            "List a worker node's ACP agent connections",
            "Lists the agent connections configured on a remote_helix or ssh_remote worker node (via the worker's own list_agent_connections RPC) for remote-target workflow pickers and validation.",
            json!({
                "type": "object",
                "required": ["nodeId"],
                "properties": {
                    "nodeId": { "type": "string" }
                }
            }),
            "Array of worker-local agent connection summaries",
            json!({
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["id", "name", "isDefault"],
                    "properties": {
                        "id": { "type": "string" },
                        "name": { "type": "string" },
                        "kind": { "type": ["string", "null"] },
                        "isDefault": { "type": "boolean" }
                    }
                }
            }),
        ),
    );
}

fn insert_webhook_paths(paths: &mut serde_json::Map<String, Value>) {
    paths.insert(
        "/api/rpc/create_workflow_webhook_endpoint".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Inbound)",
            "createWorkflowWebhookEndpoint",
            "Create an inbound workflow webhook endpoint",
            "Creates an inbound webhook endpoint bound to a workflow, generating or storing a signing secret in SecretStore.",
            json!({
                "type": "object",
                "required": ["input"],
                "properties": {
                    "input": { "$ref": "#/components/schemas/CreateWorkflowWebhookEndpointInput" }
                }
            }),
            "Created inbound endpoint and one-time signing secret",
            json!({ "$ref": "#/components/schemas/CreateWorkflowWebhookEndpointResult" }),
        ),
    );
    paths.insert(
        "/api/rpc/list_workflow_webhook_endpoints".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Inbound)",
            "listWorkflowWebhookEndpoints",
            "List inbound workflow webhook endpoints",
            "Lists configured inbound workflow webhook endpoints with optional project or workflowSlug filtering.",
            json!({
                "type": "object",
                "properties": {
                    "projectId": { "type": ["string", "null"] },
                    "workflowSlug": { "type": ["string", "null"] }
                }
            }),
            "Array of inbound workflow webhook endpoints",
            json!({
                "type": "array",
                "items": { "$ref": "#/components/schemas/WorkflowWebhookEndpoint" }
            }),
        ),
    );
    paths.insert(
        "/api/rpc/update_workflow_webhook_endpoint".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Inbound)",
            "updateWorkflowWebhookEndpoint",
            "Update an inbound workflow webhook endpoint",
            "Updates enabled state, authentication mode, replay window, input mappings, or filter rules on an inbound endpoint.",
            json!({
                "type": "object",
                "required": ["id", "input"],
                "properties": {
                    "id": { "type": "string" },
                    "input": { "$ref": "#/components/schemas/UpdateWorkflowWebhookEndpointInput" }
                }
            }),
            "Updated inbound workflow webhook endpoint",
            json!({ "$ref": "#/components/schemas/WorkflowWebhookEndpoint" }),
        ),
    );
    paths.insert(
        "/api/rpc/delete_workflow_webhook_endpoint".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Inbound)",
            "deleteWorkflowWebhookEndpoint",
            "Delete an inbound workflow webhook endpoint",
            "Deletes an inbound workflow webhook endpoint and cleans up any Helix-managed signing secret.",
            json!({
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" }
                }
            }),
            "Inbound endpoint deleted",
            json!({ "type": "null" }),
        ),
    );
    paths.insert(
        "/api/rpc/rotate_workflow_webhook_secret".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Inbound)",
            "rotateWorkflowWebhookSecret",
            "Rotate an inbound workflow webhook secret",
            "Rotates the SecretStore signing secret for an inbound workflow webhook endpoint and returns the new secret once.",
            json!({
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "customSecret": { "type": ["string", "null"] }
                }
            }),
            "Updated endpoint and rotated signing secret",
            json!({ "$ref": "#/components/schemas/RotateWorkflowWebhookSecretResult" }),
        ),
    );
    paths.insert(
        "/api/rpc/list_workflow_webhook_deliveries".to_string(),
        rpc_post_operation(
            "Workflow Deliveries",
            "listWorkflowWebhookDeliveries",
            "List inbound workflow webhook deliveries",
            "Lists persisted inbound delivery diagnostics with redacted headers and mapped inputs.",
            json!({
                "type": "object",
                "properties": {
                    "endpointId": { "type": ["string", "null"] },
                    "workflowSlug": { "type": ["string", "null"] },
                    "limit": { "type": ["integer", "null"], "minimum": 1, "maximum": 200 }
                }
            }),
            "Array of inbound delivery records",
            json!({
                "type": "array",
                "items": { "$ref": "#/components/schemas/WorkflowWebhookDelivery" }
            }),
        ),
    );
    paths.insert(
        "/api/rpc/get_workflow_webhook_delivery".to_string(),
        rpc_post_operation(
            "Workflow Deliveries",
            "getWorkflowWebhookDelivery",
            "Get an inbound workflow webhook delivery record",
            "Retrieves a single persisted inbound delivery record by ID.",
            json!({
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" }
                }
            }),
            "Inbound delivery record",
            json!({ "$ref": "#/components/schemas/WorkflowWebhookDelivery" }),
        ),
    );
    paths.insert(
        "/api/rpc/replay_workflow_webhook_delivery".to_string(),
        rpc_post_operation(
            "Workflow Deliveries",
            "replayWorkflowWebhookDelivery",
            "Replay an inbound workflow webhook delivery",
            "Replays a persisted inbound webhook delivery, recording a linked delivery row (`replayedFromId`) and starting a fresh workflow run.",
            json!({
                "type": "object",
                "required": ["deliveryId"],
                "properties": {
                    "deliveryId": { "type": "string" }
                }
            }),
            "Replay execution outcome",
            json!({ "$ref": "#/components/schemas/InboundWorkflowWebhookOutcome" }),
        ),
    );
    paths.insert(
        "/api/rpc/create_workflow_outbound_webhook".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Outbound)",
            "createWorkflowOutboundWebhook",
            "Create an outbound workflow webhook subscription",
            "Subscribes an HTTP(S) target URL to workflow lifecycle events with HMAC-SHA256 signing and bounded exponential-backoff retries.",
            json!({
                "type": "object",
                "required": ["input"],
                "properties": {
                    "input": { "$ref": "#/components/schemas/CreateWorkflowOutboundWebhookInput" }
                }
            }),
            "Created outbound webhook subscription and one-time signing secret",
            json!({ "$ref": "#/components/schemas/CreateWorkflowOutboundWebhookResult" }),
        ),
    );
    paths.insert(
        "/api/rpc/list_workflow_outbound_webhooks".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Outbound)",
            "listWorkflowOutboundWebhooks",
            "List outbound workflow webhook subscriptions",
            "Lists configured outbound workflow webhook subscriptions with optional project filtering.",
            json!({
                "type": "object",
                "properties": {
                    "projectId": { "type": ["string", "null"] }
                }
            }),
            "Array of outbound workflow webhooks",
            json!({
                "type": "array",
                "items": { "$ref": "#/components/schemas/WorkflowOutboundWebhook" }
            }),
        ),
    );
    paths.insert(
        "/api/rpc/update_workflow_outbound_webhook".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Outbound)",
            "updateWorkflowOutboundWebhook",
            "Update an outbound workflow webhook subscription",
            "Updates name, target URL, subscribed lifecycle events, enabled flag, or retry limit on an outbound subscription.",
            json!({
                "type": "object",
                "required": ["id", "input"],
                "properties": {
                    "id": { "type": "string" },
                    "input": { "$ref": "#/components/schemas/UpdateWorkflowOutboundWebhookInput" }
                }
            }),
            "Updated outbound workflow webhook",
            json!({ "$ref": "#/components/schemas/WorkflowOutboundWebhook" }),
        ),
    );
    paths.insert(
        "/api/rpc/delete_workflow_outbound_webhook".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Outbound)",
            "deleteWorkflowOutboundWebhook",
            "Delete an outbound workflow webhook subscription",
            "Deletes an outbound workflow webhook subscription and cleans up any Helix-managed signing secret.",
            json!({
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" }
                }
            }),
            "Outbound webhook deleted",
            json!({ "type": "null" }),
        ),
    );
    paths.insert(
        "/api/rpc/rotate_workflow_outbound_secret".to_string(),
        rpc_post_operation(
            "Workflow Webhooks (Outbound)",
            "rotateWorkflowOutboundSecret",
            "Rotate an outbound workflow webhook signing secret",
            "Rotates the SecretStore signing secret used for `X-Helix-Signature-256` headers on outbound lifecycle deliveries.",
            json!({
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "customSecret": { "type": ["string", "null"] }
                }
            }),
            "Updated outbound webhook and rotated signing secret",
            json!({ "$ref": "#/components/schemas/RotateWorkflowOutboundSecretResult" }),
        ),
    );
    paths.insert(
        "/api/rpc/list_workflow_outbound_deliveries".to_string(),
        rpc_post_operation(
            "Workflow Deliveries",
            "listWorkflowOutboundDeliveries",
            "List outbound workflow webhook deliveries",
            "Lists outbound lifecycle webhook delivery attempts, HTTP status codes, and errors.",
            json!({
                "type": "object",
                "properties": {
                    "webhookId": { "type": ["string", "null"] },
                    "runId": { "type": ["string", "null"] },
                    "limit": { "type": ["integer", "null"], "minimum": 1, "maximum": 200 }
                }
            }),
            "Array of outbound delivery records",
            json!({
                "type": "array",
                "items": { "$ref": "#/components/schemas/WorkflowOutboundDelivery" }
            }),
        ),
    );
}

fn insert_workflow_schemas(schemas: &mut serde_json::Map<String, Value>) {
    schemas.insert(
        "ErrorResponse".to_string(),
        json!({
            "type": "object",
            "required": ["error"],
            "properties": {
                "error": { "type": "string" }
            }
        }),
    );
    schemas.insert(
        "HealthResponse".to_string(),
        json!({
            "type": "object",
            "required": ["status", "os", "arch", "version", "selfUpdateSupported", "updateTarget"],
            "properties": {
                "status": { "type": "string", "const": "ok" },
                "environmentId": { "type": ["string", "null"] },
                "os": { "type": "string" },
                "arch": { "type": "string" },
                "version": { "type": "string" },
                "selfUpdateSupported": { "type": "boolean" },
                "updateTarget": { "type": "string" }
            }
        }),
    );
    schemas.insert(
        "WorkflowSummary".to_string(),
        json!({
            "type": "object",
            "required": ["workflowId", "slug", "name", "description", "version", "category", "sourceKind", "format", "isValid"],
            "properties": {
                "workflowId": { "type": "string" },
                "slug": { "type": "string" },
                "name": { "type": "string" },
                "description": { "type": "string" },
                "version": { "type": "integer" },
                "category": { "type": "string" },
                "bindingPolicy": { "type": "string", "enum": ["strict", "fallback"] },
                "sourceKind": { "type": "string", "enum": ["repo", "workspace", "builtin"] },
                "format": { "type": "string", "enum": ["yaml", "markdown"] },
                "projectId": { "type": ["string", "null"] },
                "filePath": { "type": ["string", "null"] },
                "isValid": { "type": "boolean" },
                "shadowedBy": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "WorkflowRecord".to_string(),
        json!({
            "type": "object",
            "required": ["summary", "rawContent", "diagnostics"],
            "properties": {
                "summary": { "$ref": "#/components/schemas/WorkflowSummary" },
                "rawContent": { "type": "string" },
                "definition": { "type": ["object", "null"] },
                "diagnostics": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/WorkflowValidationDiagnostic" }
                }
            }
        }),
    );
    schemas.insert(
        "WorkflowValidationDiagnostic".to_string(),
        json!({
            "type": "object",
            "required": ["severity", "code", "message"],
            "properties": {
                "severity": { "type": "string", "enum": ["error", "warning"] },
                "code": { "type": "string" },
                "message": { "type": "string" },
                "path": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "WorkflowValidationResult".to_string(),
        json!({
            "type": "object",
            "required": ["valid", "diagnostics"],
            "properties": {
                "valid": { "type": "boolean" },
                "definition": { "type": ["object", "null"] },
                "diagnostics": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/WorkflowValidationDiagnostic" }
                }
            }
        }),
    );
    schemas.insert(
        "SaveWorkflowInput".to_string(),
        json!({
            "type": "object",
            "required": ["targetScope", "rawContent"],
            "properties": {
                "targetScope": { "type": "string", "enum": ["repo", "workspace"] },
                "projectId": { "type": ["string", "null"] },
                "slug": { "type": ["string", "null"] },
                "workflowId": { "type": ["string", "null"] },
                "format": { "type": ["string", "null"], "enum": ["yaml", "markdown", null] },
                "rawContent": { "type": "string" }
            }
        }),
    );
    schemas.insert(
        "ForkWorkflowInput".to_string(),
        json!({
            "type": "object",
            "required": ["sourceWorkflowId", "targetScope"],
            "properties": {
                "sourceWorkflowId": { "type": "string" },
                "targetScope": { "type": "string", "enum": ["repo", "workspace"] },
                "slug": { "type": ["string", "null"] },
                "projectId": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "GenerateWorkflowWithAiInput".to_string(),
        json!({
            "type": "object",
            "required": ["prompt"],
            "properties": {
                "projectId": { "type": ["string", "null"] },
                "prompt": { "type": "string" },
                "currentYaml": { "type": ["string", "null"] },
                "format": { "type": ["string", "null"], "enum": ["yaml", "markdown", null] },
                "agentConnectionId": { "type": ["string", "null"] },
                "configOptions": {
                    "type": ["object", "null"],
                    "additionalProperties": { "type": "string" }
                },
                "requestId": { "type": ["string", "null"] },
                "history": {
                    "type": ["array", "null"],
                    "items": { "$ref": "#/components/schemas/WorkflowAiConversationTurn" }
                },
                "clarifyFirst": {
                    "type": "boolean",
                    "default": false,
                    "description": "When true, the model may ask one round of clarifying questions before drafting. Follow-up requests after answers must set this to false to force a draft."
                },
                "attachments": {
                    "type": ["array", "null"],
                    "description": "Optional files attached in the AI Builder composer. Text-like files carry decoded text (32 KiB per file, 96 KiB total); binary and image files are referenced by name only.",
                    "items": { "$ref": "#/components/schemas/WorkflowAiAttachment" }
                }
            }
        }),
    );
    schemas.insert(
        "WorkflowAiAttachment".to_string(),
        json!({
            "type": "object",
            "required": ["name"],
            "properties": {
                "name": { "type": "string" },
                "mimeType": { "type": ["string", "null"] },
                "path": { "type": ["string", "null"] },
                "text": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "WorkflowAiQuestionOption".to_string(),
        json!({
            "type": "object",
            "required": ["label"],
            "properties": {
                "label": { "type": "string" },
                "description": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "WorkflowAiQuestion".to_string(),
        json!({
            "type": "object",
            "required": ["question", "options", "multiSelect"],
            "properties": {
                "header": { "type": ["string", "null"] },
                "question": { "type": "string" },
                "options": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/WorkflowAiQuestionOption" }
                },
                "multiSelect": { "type": "boolean" }
            }
        }),
    );
    schemas.insert(
        "WorkflowAiConversationTurn".to_string(),
        json!({
            "type": "object",
            "required": ["role", "content"],
            "properties": {
                "role": { "type": "string", "enum": ["user", "assistant"] },
                "content": { "type": "string" }
            }
        }),
    );
    schemas.insert(
        "WorkflowAiProgressEvent".to_string(),
        json!({
            "type": "object",
            "required": ["phase", "attempt", "maxRepairAttempts"],
            "properties": {
                "requestId": { "type": ["string", "null"] },
                "phase": { "type": "string", "enum": ["generating", "repairing"] },
                "attempt": { "type": "integer", "minimum": 0 },
                "maxRepairAttempts": { "type": "integer", "minimum": 0 }
            }
        }),
    );
    schemas.insert(
        "GeneratedWorkflowResult".to_string(),
        json!({
            "type": "object",
            "required": [
                "rawContent",
                "format",
                "diagnostics",
                "valid",
                "summary",
                "repairAttempts",
                "stackSignals",
                "outcome",
                "suggestions"
            ],
            "properties": {
                "rawContent": { "type": "string" },
                "format": { "type": "string", "enum": ["yaml", "markdown"] },
                "definition": { "type": ["object", "null"] },
                "diagnostics": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/WorkflowValidationDiagnostic" }
                },
                "valid": { "type": "boolean" },
                "summary": { "type": "string" },
                "repairAttempts": { "type": "integer", "minimum": 0 },
                "stackSignals": {
                    "type": "array",
                    "items": { "type": "string" }
                },
                "outcome": {
                    "type": "string",
                    "enum": ["generated", "invalid", "unsupported", "needsInput"],
                    "description": "`generated` = valid draft, `invalid` = still has validation errors after all repair attempts, `unsupported` = request cannot be expressed as a Helix workflow, `needsInput` = clarifying questions are required before drafting."
                },
                "assistantMessage": {
                    "type": ["string", "null"],
                    "description": "Friendly assistant explanation for unsupported or invalid outcomes."
                },
                "suggestions": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Concrete alternative workflow requests for unsupported outcomes."
                },
                "questions": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/WorkflowAiQuestion" },
                    "description": "Clarifying questions for `needsInput` outcomes; omitted otherwise."
                }
            }
        }),
    );
    schemas.insert(
        "StartWorkflowRunInput".to_string(),
        json!({
            "type": "object",
            "required": ["sessionId", "workflowId"],
            "properties": {
                "sessionId": { "type": "string" },
                "projectId": { "type": ["string", "null"] },
                "workflowId": { "type": "string" },
                "inputs": {
                    "type": "object",
                    "additionalProperties": true
                },
                "presetId": { "type": ["string", "null"] },
                "workerNodeId": { "type": ["string", "null"] },
                "goalOverride": { "type": ["string", "null"] },
                "agentConnectionId": { "type": ["string", "null"] },
                "configOptions": {
                    "type": ["object", "null"],
                    "additionalProperties": { "type": "string" }
                },
                "bindingPolicyOverride": { "type": ["string", "null"], "enum": ["strict", "fallback", null] },
                "workingDir": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "WorkflowLaunchErrorDetail".to_string(),
        json!({
            "type": "object",
            "required": ["code", "message"],
            "properties": {
                "code": { "type": "string" },
                "path": { "type": ["string", "null"] },
                "actor": { "type": ["string", "null"] },
                "message": { "type": "string" },
                "details": { "type": ["object", "array", "string", "number", "boolean", "null"] }
            }
        }),
    );
    schemas.insert(
        "BindingWarning".to_string(),
        json!({
            "type": "object",
            "required": ["code", "layer", "reference", "reason"],
            "properties": {
                "code": { "type": "string" },
                "layer": { "type": "string" },
                "reference": { "type": "string" },
                "reason": { "type": "string" }
            }
        }),
    );
    schemas.insert(
        "AgentBindingReport".to_string(),
        json!({
            "type": "object",
            "required": ["refKind", "ref", "source", "pinned", "status"],
            "properties": {
                "refKind": { "type": "string", "enum": ["id", "kind", "name", "default"] },
                "ref": { "type": "string" },
                "resolvedId": { "type": ["string", "null"] },
                "resolvedName": { "type": ["string", "null"] },
                "resolvedKind": { "type": ["string", "null"] },
                "source": { "type": "string" },
                "pinned": { "type": "boolean" },
                "status": { "type": "string" }
            }
        }),
    );
    schemas.insert(
        "ModelBindingReport".to_string(),
        json!({
            "type": "object",
            "required": ["ref", "status"],
            "properties": {
                "ref": { "type": ["string", "null"] },
                "resolvedValue": { "type": ["string", "null"] },
                "displayName": { "type": ["string", "null"] },
                "source": { "type": ["string", "null"] },
                "status": { "type": "string" }
            }
        }),
    );
    schemas.insert(
        "BindingReportEntry".to_string(),
        json!({
            "type": "object",
            "required": ["actor", "agent", "model"],
            "properties": {
                "actor": { "type": "string" },
                "role": { "type": ["string", "null"] },
                "agent": { "$ref": "#/components/schemas/AgentBindingReport" },
                "model": { "$ref": "#/components/schemas/ModelBindingReport" },
                "warnings": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/BindingWarning" }
                }
            }
        }),
    );
    schemas.insert(
        "WorkflowBindingPreview".to_string(),
        json!({
            "type": "object",
            "required": ["policy", "requiresFallbackConfirmation"],
            "properties": {
                "policy": { "type": "string", "enum": ["strict", "fallback"] },
                "bindingReport": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/BindingReportEntry" }
                },
                "bindingWarnings": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/BindingWarning" }
                },
                "errors": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/WorkflowLaunchErrorDetail" }
                },
                "requiresFallbackConfirmation": { "type": "boolean" }
            }
        }),
    );
    schemas.insert(
        "ResolveWorkflowGateInput".to_string(),
        json!({
            "type": "object",
            "required": ["runId", "taskId", "decision"],
            "properties": {
                "runId": { "type": "string" },
                "taskId": { "type": "string" },
                "decision": {
                    "type": "string",
                    "enum": ["approve", "request_changes", "rework", "abort"]
                },
                "note": { "type": ["string", "null"] },
                "routeTo": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "ResolveWorkflowGateResult".to_string(),
        json!({
            "type": "object",
            "required": [
                "runId",
                "taskId",
                "taskKey",
                "decision",
                "resetTaskKeys",
                "alreadyResolved",
                "taskStatus",
                "runStatus",
                "run",
                "task"
            ],
            "properties": {
                "runId": { "type": "string" },
                "taskId": { "type": "string" },
                "taskKey": { "type": "string" },
                "decision": { "type": "string" },
                "note": { "type": ["string", "null"] },
                "routedToTaskKey": { "type": ["string", "null"] },
                "resetTaskKeys": {
                    "type": "array",
                    "items": { "type": "string" }
                },
                "alreadyResolved": { "type": "boolean" },
                "taskStatus": { "type": "string" },
                "runStatus": { "type": "string" },
                "run": { "$ref": "#/components/schemas/TeamworkRun" },
                "task": { "$ref": "#/components/schemas/TeamworkTask" }
            }
        }),
    );
    schemas.insert(
        "TeamworkRun".to_string(),
        json!({
            "type": "object",
            "required": ["id", "session_id", "goal_prompt", "status", "execution_mode", "created_at", "updated_at"],
            "properties": {
                "id": { "type": "string" },
                "session_id": { "type": "string" },
                "goal_prompt": { "type": "string" },
                "status": {
                    "type": "string",
                    "enum": [
                        "queued",
                        "planning",
                        "awaiting_approval",
                        "awaiting_gate",
                        "running",
                        "synthesizing",
                        "paused",
                        "completed",
                        "failed",
                        "cancelled"
                    ]
                },
                "error": { "type": ["string", "null"] },
                "execution_mode": {
                    "type": "string",
                    "enum": ["auto_dag", "strict_workflow", "guided_workflow"]
                },
                "workflow_id": { "type": ["string", "null"] },
                "workflow_slug": { "type": ["string", "null"] },
                "workflow_version": { "type": ["integer", "null"] },
                "workflow_inputs_json": { "type": ["string", "null"] },
                "created_at": { "type": "string", "format": "date-time" },
                "updated_at": { "type": "string", "format": "date-time" }
            }
        }),
    );
    schemas.insert(
        "TeamworkTask".to_string(),
        json!({
            "type": "object",
            "required": ["id", "run_id", "task_key", "title", "status", "node_kind"],
            "properties": {
                "id": { "type": "string" },
                "run_id": { "type": "string" },
                "task_key": { "type": "string" },
                "title": { "type": "string" },
                "status": { "type": "string" },
                "node_kind": { "type": "string", "enum": ["agent", "check", "human_gate"] },
                "outputs_json": { "type": ["string", "null"] },
                "gate_payload_json": { "type": ["string", "null"] },
                "loop_iteration": { "type": ["integer", "null"] },
                "loop_max_iterations": { "type": ["integer", "null"] }
            }
        }),
    );
    schemas.insert(
        "TeamworkRunSnapshot".to_string(),
        json!({
            "type": "object",
            "required": ["run", "tasks", "notes", "stats", "artifacts"],
            "properties": {
                "run": { "$ref": "#/components/schemas/TeamworkRun" },
                "tasks": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/TeamworkTask" }
                },
                "notes": {
                    "type": "array",
                    "items": { "type": "object", "additionalProperties": true }
                },
                "stats": {
                    "type": "object",
                    "additionalProperties": true
                },
                "artifacts": {
                    "type": "array",
                    "items": { "type": "object", "additionalProperties": true }
                }
            }
        }),
    );
}

fn insert_webhook_schemas(schemas: &mut serde_json::Map<String, Value>) {
    schemas.insert(
        "WebhookFieldRule".to_string(),
        json!({
            "type": "object",
            "required": ["path", "operator"],
            "properties": {
                "path": { "type": "string", "description": "JSONPath or dot-path expression into the inbound payload." },
                "operator": {
                    "type": "string",
                    "enum": ["equals", "not_equals", "contains", "starts_with", "in", "exists"]
                },
                "value": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "WebhookEventFilter".to_string(),
        json!({
            "type": "object",
            "properties": {
                "eventTypes": { "type": "array", "items": { "type": "string" } },
                "actions": { "type": "array", "items": { "type": "string" } },
                "branches": { "type": "array", "items": { "type": "string" } },
                "labels": { "type": "array", "items": { "type": "string" } },
                "rules": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/WebhookFieldRule" }
                }
            }
        }),
    );
    schemas.insert(
        "WorkflowWebhookEndpoint".to_string(),
        json!({
            "type": "object",
            "required": [
                "id",
                "workflowId",
                "workflowSlug",
                "enabled",
                "authMode",
                "replayWindowSeconds",
                "inputMappingJson",
                "filterRulesJson",
                "createdAt",
                "updatedAt"
            ],
            "properties": {
                "id": { "type": "string" },
                "projectId": { "type": ["string", "null"] },
                "workflowId": { "type": "string" },
                "workflowSlug": { "type": "string" },
                "enabled": { "type": "boolean" },
                "authMode": { "type": "string", "enum": ["hmac_sha256", "bearer", "either"] },
                "secretRef": { "type": ["string", "null"], "description": "SecretStore reference name (raw secrets are never returned after creation/rotation)." },
                "replayWindowSeconds": { "type": "integer", "minimum": 1, "maximum": 86400 },
                "inputMappingJson": { "type": "string" },
                "filterRulesJson": { "type": "string" },
                "createdAt": { "type": "string", "format": "date-time" },
                "updatedAt": { "type": "string", "format": "date-time" }
            }
        }),
    );
    schemas.insert(
        "CreateWorkflowWebhookEndpointInput".to_string(),
        json!({
            "type": "object",
            "required": ["workflowId"],
            "properties": {
                "projectId": { "type": ["string", "null"] },
                "workflowId": { "type": "string" },
                "workflowSlug": { "type": ["string", "null"] },
                "enabled": { "type": ["boolean", "null"] },
                "authMode": { "type": ["string", "null"], "enum": ["hmac_sha256", "bearer", "either", null] },
                "secretRef": { "type": ["string", "null"] },
                "customSecret": { "type": ["string", "null"] },
                "replayWindowSeconds": { "type": ["integer", "null"], "minimum": 1, "maximum": 86400 },
                "inputMapping": {
                    "type": ["object", "null"],
                    "additionalProperties": { "type": "string" }
                },
                "inputMappingJson": { "type": ["string", "null"] },
                "filterRules": {
                    "oneOf": [
                        { "$ref": "#/components/schemas/WebhookEventFilter" },
                        { "type": "null" }
                    ]
                },
                "filterRulesJson": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "CreateWorkflowWebhookEndpointResult".to_string(),
        json!({
            "type": "object",
            "required": ["endpoint"],
            "properties": {
                "endpoint": { "$ref": "#/components/schemas/WorkflowWebhookEndpoint" },
                "signingSecret": {
                    "type": ["string", "null"],
                    "description": "Returned once on creation when Helix generated or stored a new signing secret."
                }
            }
        }),
    );
    schemas.insert(
        "UpdateWorkflowWebhookEndpointInput".to_string(),
        json!({
            "type": "object",
            "properties": {
                "enabled": { "type": ["boolean", "null"] },
                "authMode": { "type": ["string", "null"], "enum": ["hmac_sha256", "bearer", "either", null] },
                "secretRef": { "type": ["string", "null"] },
                "replayWindowSeconds": { "type": ["integer", "null"], "minimum": 1, "maximum": 86400 },
                "inputMapping": {
                    "type": ["object", "null"],
                    "additionalProperties": { "type": "string" }
                },
                "inputMappingJson": { "type": ["string", "null"] },
                "filterRules": {
                    "oneOf": [
                        { "$ref": "#/components/schemas/WebhookEventFilter" },
                        { "type": "null" }
                    ]
                },
                "filterRulesJson": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "RotateWorkflowWebhookSecretResult".to_string(),
        json!({
            "type": "object",
            "required": ["endpoint", "signingSecret"],
            "properties": {
                "endpoint": { "$ref": "#/components/schemas/WorkflowWebhookEndpoint" },
                "signingSecret": { "type": "string" }
            }
        }),
    );
    schemas.insert(
        "WorkflowWebhookDelivery".to_string(),
        json!({
            "type": "object",
            "required": [
                "id",
                "endpointId",
                "workflowSlug",
                "status",
                "signatureStatus",
                "requestHeadersJson",
                "payloadJson",
                "createdAt"
            ],
            "properties": {
                "id": { "type": "string" },
                "endpointId": { "type": "string" },
                "workflowSlug": { "type": "string" },
                "deliveryId": { "type": ["string", "null"] },
                "status": {
                    "type": "string",
                    "enum": [
                        "processing",
                        "accepted",
                        "duplicate",
                        "filtered",
                        "rejected_auth",
                        "rejected_replay",
                        "rejected_payload",
                        "rejected_inputs",
                        "rejected_bindings",
                        "failed"
                    ]
                },
                "signatureStatus": {
                    "type": "string",
                    "enum": [
                        "valid_hmac",
                        "valid_bearer",
                        "invalid",
                        "missing",
                        "expired_timestamp",
                        "replayed"
                    ]
                },
                "requestHeadersJson": { "type": "string", "description": "JSON map of request headers with sensitive credentials redacted." },
                "payloadJson": { "type": "string" },
                "mappedInputsJson": { "type": ["string", "null"] },
                "runId": { "type": ["string", "null"] },
                "sessionId": { "type": ["string", "null"] },
                "errorMessage": { "type": ["string", "null"] },
                "replayedFromId": { "type": ["string", "null"] },
                "createdAt": { "type": "string", "format": "date-time" }
            }
        }),
    );
    schemas.insert(
        "InboundWorkflowWebhookOutcome".to_string(),
        json!({
            "type": "object",
            "required": ["httpStatus", "status", "signatureStatus", "workflowSlug", "duplicate"],
            "properties": {
                "httpStatus": { "type": "integer" },
                "status": { "type": "string" },
                "signatureStatus": { "type": "string" },
                "deliveryRecordId": { "type": ["string", "null"] },
                "endpointId": { "type": ["string", "null"] },
                "workflowId": { "type": ["string", "null"] },
                "workflowSlug": { "type": "string" },
                "deliveryId": { "type": ["string", "null"] },
                "runId": { "type": ["string", "null"] },
                "sessionId": { "type": ["string", "null"] },
                "mappedInputs": {
                    "type": ["object", "null"],
                    "additionalProperties": true
                },
                "replayedFromId": { "type": ["string", "null"] },
                "error": { "type": ["string", "null"] },
                "code": { "type": ["string", "null"] },
                "details": {
                    "type": ["array", "null"],
                    "items": { "$ref": "#/components/schemas/WorkflowLaunchErrorDetail" }
                },
                "bindingReport": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/BindingReportEntry" }
                },
                "bindingWarnings": {
                    "type": "array",
                    "items": { "$ref": "#/components/schemas/BindingWarning" }
                },
                "duplicate": { "type": "boolean" }
            }
        }),
    );
    schemas.insert(
        "WorkflowOutboundWebhook".to_string(),
        json!({
            "type": "object",
            "required": ["id", "name", "url", "eventsJson", "enabled", "maxRetries", "createdAt", "updatedAt"],
            "properties": {
                "id": { "type": "string" },
                "projectId": { "type": ["string", "null"] },
                "name": { "type": "string" },
                "url": { "type": "string", "format": "uri" },
                "secretRef": { "type": ["string", "null"] },
                "eventsJson": { "type": "string" },
                "enabled": { "type": "boolean" },
                "maxRetries": { "type": "integer", "minimum": 0, "maximum": 10 },
                "createdAt": { "type": "string", "format": "date-time" },
                "updatedAt": { "type": "string", "format": "date-time" }
            }
        }),
    );
    schemas.insert(
        "CreateWorkflowOutboundWebhookInput".to_string(),
        json!({
            "type": "object",
            "required": ["name", "url"],
            "properties": {
                "projectId": { "type": ["string", "null"] },
                "name": { "type": "string" },
                "url": { "type": "string", "format": "uri" },
                "secretRef": { "type": ["string", "null"] },
                "customSecret": { "type": ["string", "null"] },
                "events": {
                    "type": "array",
                    "items": {
                        "type": "string",
                        "enum": [
                            "*",
                            "workflow.run.started",
                            "workflow.gate.awaiting",
                            "workflow.gate.resolved",
                            "workflow.run.completed",
                            "workflow.run.failed"
                        ]
                    }
                },
                "enabled": { "type": ["boolean", "null"] },
                "maxRetries": { "type": ["integer", "null"], "minimum": 0, "maximum": 10 }
            }
        }),
    );
    schemas.insert(
        "CreateWorkflowOutboundWebhookResult".to_string(),
        json!({
            "type": "object",
            "required": ["webhook"],
            "properties": {
                "webhook": { "$ref": "#/components/schemas/WorkflowOutboundWebhook" },
                "signingSecret": { "type": ["string", "null"] }
            }
        }),
    );
    schemas.insert(
        "UpdateWorkflowOutboundWebhookInput".to_string(),
        json!({
            "type": "object",
            "properties": {
                "name": { "type": ["string", "null"] },
                "url": { "type": ["string", "null"], "format": "uri" },
                "secretRef": { "type": ["string", "null"] },
                "events": {
                    "type": ["array", "null"],
                    "items": {
                        "type": "string",
                        "enum": [
                            "*",
                            "workflow.run.started",
                            "workflow.gate.awaiting",
                            "workflow.gate.resolved",
                            "workflow.run.completed",
                            "workflow.run.failed"
                        ]
                    }
                },
                "enabled": { "type": ["boolean", "null"] },
                "maxRetries": { "type": ["integer", "null"], "minimum": 0, "maximum": 10 }
            }
        }),
    );
    schemas.insert(
        "RotateWorkflowOutboundSecretResult".to_string(),
        json!({
            "type": "object",
            "required": ["webhook", "signingSecret"],
            "properties": {
                "webhook": { "$ref": "#/components/schemas/WorkflowOutboundWebhook" },
                "signingSecret": { "type": "string" }
            }
        }),
    );
    schemas.insert(
        "WorkflowOutboundDelivery".to_string(),
        json!({
            "type": "object",
            "required": ["id", "webhookId", "eventType", "runId", "payloadJson", "status", "attemptCount", "createdAt"],
            "properties": {
                "id": { "type": "string" },
                "webhookId": { "type": "string" },
                "eventType": {
                    "type": "string",
                    "enum": [
                        "workflow.run.started",
                        "workflow.gate.awaiting",
                        "workflow.gate.resolved",
                        "workflow.run.completed",
                        "workflow.run.failed"
                    ]
                },
                "runId": { "type": "string" },
                "taskId": { "type": ["string", "null"] },
                "payloadJson": { "type": "string" },
                "status": { "type": "string", "enum": ["pending", "delivered", "failed"] },
                "attemptCount": { "type": "integer" },
                "lastHttpStatus": { "type": ["integer", "null"] },
                "lastError": { "type": ["string", "null"] },
                "createdAt": { "type": "string", "format": "date-time" },
                "completedAt": { "type": ["string", "null"], "format": "date-time" }
            }
        }),
    );
    schemas.insert(
        "WorkflowOutboundEventPayload".to_string(),
        json!({
            "type": "object",
            "required": ["event", "deliveryId", "timestamp", "projectId", "run", "data"],
            "properties": {
                "event": {
                    "type": "string",
                    "enum": [
                        "workflow.run.started",
                        "workflow.gate.awaiting",
                        "workflow.gate.resolved",
                        "workflow.run.completed",
                        "workflow.run.failed"
                    ]
                },
                "deliveryId": { "type": "string", "format": "uuid" },
                "timestamp": { "type": "string", "format": "date-time" },
                "projectId": { "type": ["string", "null"] },
                "run": {
                    "type": "object",
                    "required": ["id", "sessionId", "status", "executionMode", "goalPrompt"],
                    "properties": {
                        "id": { "type": "string" },
                        "sessionId": { "type": "string" },
                        "status": { "type": "string" },
                        "executionMode": {
                            "type": "string",
                            "enum": ["auto_dag", "strict_workflow", "guided_workflow"]
                        },
                        "workflowId": { "type": ["string", "null"] },
                        "workflowSlug": { "type": ["string", "null"] },
                        "workflowVersion": { "type": ["integer", "null"] },
                        "goalPrompt": { "type": "string" },
                        "error": { "type": ["string", "null"] }
                    }
                },
                "taskId": { "type": ["string", "null"] },
                "data": {
                    "type": "object",
                    "additionalProperties": true
                }
            }
        }),
    );
}

/// Renders the canonical OpenAPI 3.1.0 JSON string (pretty-printed with trailing LF).
/// Both `GET /api/openapi.json` and `docs/openapi.json` use this exact output.
pub fn render_openapi_json() -> String {
    let mut text = serde_json::to_string_pretty(&build_openapi_spec())
        .expect("OpenAPI 3.1.0 spec serialization should never fail");
    text.push('\n');
    text
}
