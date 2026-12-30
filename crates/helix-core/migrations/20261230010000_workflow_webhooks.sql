-- Additive schema for Workflow Inbound & Outbound Webhooks (Issue #384)
-- Creates inbound endpoint configs, atomic idempotent inbound delivery logs,
-- outbound webhook subscriptions, and outbound delivery logs.

CREATE TABLE IF NOT EXISTS workflow_webhook_endpoints (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    workflow_id TEXT NOT NULL,
    workflow_slug TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    auth_mode TEXT NOT NULL DEFAULT 'hmac_sha256',
    secret_ref TEXT,
    replay_window_seconds INTEGER NOT NULL DEFAULT 300,
    input_mapping_json TEXT NOT NULL DEFAULT '{}',
    filter_rules_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workflow_webhook_endpoints_slug
    ON workflow_webhook_endpoints(workflow_slug);

CREATE INDEX IF NOT EXISTS idx_workflow_webhook_endpoints_project_slug
    ON workflow_webhook_endpoints(project_id, workflow_slug);

CREATE INDEX IF NOT EXISTS idx_workflow_webhook_endpoints_workflow_id
    ON workflow_webhook_endpoints(workflow_id);

CREATE TABLE IF NOT EXISTS workflow_webhook_deliveries (
    id TEXT PRIMARY KEY NOT NULL,
    endpoint_id TEXT NOT NULL REFERENCES workflow_webhook_endpoints(id) ON DELETE CASCADE,
    workflow_slug TEXT NOT NULL,
    delivery_id TEXT,
    status TEXT NOT NULL,
    signature_status TEXT NOT NULL,
    request_headers_json TEXT NOT NULL DEFAULT '{}',
    payload_json TEXT NOT NULL DEFAULT '{}',
    mapped_inputs_json TEXT,
    run_id TEXT,
    session_id TEXT,
    error_message TEXT,
    replayed_from_id TEXT REFERENCES workflow_webhook_deliveries(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_webhook_deliveries_idempotency
    ON workflow_webhook_deliveries(endpoint_id, delivery_id)
    WHERE delivery_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_workflow_webhook_deliveries_endpoint_created
    ON workflow_webhook_deliveries(endpoint_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_workflow_webhook_deliveries_slug_created
    ON workflow_webhook_deliveries(workflow_slug, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_workflow_webhook_deliveries_run_id
    ON workflow_webhook_deliveries(run_id);

CREATE TABLE IF NOT EXISTS workflow_outbound_webhooks (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    secret_ref TEXT,
    events_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    max_retries INTEGER NOT NULL DEFAULT 3,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workflow_outbound_webhooks_project
    ON workflow_outbound_webhooks(project_id);

CREATE INDEX IF NOT EXISTS idx_workflow_outbound_webhooks_enabled
    ON workflow_outbound_webhooks(enabled);

CREATE TABLE IF NOT EXISTS workflow_outbound_deliveries (
    id TEXT PRIMARY KEY NOT NULL,
    webhook_id TEXT NOT NULL REFERENCES workflow_outbound_webhooks(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    run_id TEXT NOT NULL,
    task_id TEXT,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    last_http_status INTEGER,
    last_error TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_workflow_outbound_deliveries_webhook_created
    ON workflow_outbound_deliveries(webhook_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_workflow_outbound_deliveries_run_id
    ON workflow_outbound_deliveries(run_id);
