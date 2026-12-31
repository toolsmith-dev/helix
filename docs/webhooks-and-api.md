# Helix Workflow Webhooks & HTTP API Integration Guide

Helix exposes a machine-readable HTTP & RPC API and signed inbound/outbound workflow webhooks so external tools—such as GitHub Actions, GitHub Webhooks, Linear, Sentry, n8n, Zapier, and custom internal services—can launch declarative workflows, inspect runs, resolve human approval gates, and react to workflow lifecycle events.

- **Live OpenAPI 3.1.0 Spec:** `GET /api/openapi.json`
- **Committed OpenAPI 3.1.0 Spec:** [`docs/openapi.json`](./openapi.json) (generated from the exact same server builder and verified byte-for-byte in CI)
- **Inbound Workflow Trigger Endpoint:** `POST /api/webhooks/workflows/{slug}`

---

## Table of Contents

1. [Authentication Overview](#authentication-overview)
2. [`curl` Quickstart](#curl-quickstart)
3. [Declarative `triggers.webhook` in Workflow YAML](#declarative-triggerswebhook-in-workflow-yaml)
4. [Integration Recipes](#integration-recipes)
   - [GitHub Webhooks & GitHub Actions](#github-webhooks--github-actions)
   - [Linear](#linear)
   - [Sentry](#sentry)
   - [n8n & Zapier](#n8n--zapier)
5. [Outbound Lifecycle Webhooks](#outbound-lifecycle-webhooks)
6. [Verifying Outbound Signatures (Node.js, Python, Go)](#verifying-outbound-signatures-nodejs-python-go)
7. [Security, Replay Protection & Secret Rotation](#security-replay-protection--secret-rotation)
8. [OpenAPI 3.1.0 Spec & Client Tooling](#openapi-310-spec--client-tooling)
9. [RPC, TypeScript Client & MCP Parity](#rpc-typescript-client--mcp-parity)

---

## Authentication Overview

Helix uses two separate authentication boundaries:

### 1. Management & Control RPC API (`/api/rpc/*`)

Management operations—creating/updating/deleting webhook endpoints, listing deliveries, replaying deliveries, inspecting runs, and resolving human gates—are called over `POST /api/rpc/{command}` using a paired device bearer token obtained via `POST /api/auth/pair`:

```http
Authorization: Bearer <HELIX_DEVICE_TOKEN>
X-Helix-Device-Id: <HELIX_DEVICE_ID>
Content-Type: application/json
```

### 2. Inbound Workflow Webhook Triggers (`POST /api/webhooks/workflows/{slug}`)

Inbound webhooks authenticate directly against the endpoint's secret stored in Helix `SecretStore`. Each endpoint configures an `authMode`:

| `authMode` | Accepted Headers | Recommended For |
| --- | --- | --- |
| `hmac_sha256` *(default)* | `X-Helix-Signature-256: sha256=<hex>` or `X-Hub-Signature-256: sha256=<hex>` computed over the exact raw request body bytes | GitHub Webhooks, GitHub Actions, custom services, production integrations |
| `bearer` | `Authorization: Bearer <secret>` or `X-Helix-Secret: <secret>` | No-code platforms (n8n, Zapier) that do not natively sign HMAC request bodies |
| `either` | Accepts either valid HMAC-SHA256 headers or valid Bearer/`X-Helix-Secret` headers | Gradual migration from shared-secret auth to HMAC-SHA256 |

All signature and secret comparisons execute in constant time. Missing or invalid credentials return HTTP `401` and are logged with redacted credential headers so attackers cannot poison delivery idempotency keys.

---

## `curl` Quickstart

Set your local or remote Helix server variables first:

```bash
export HELIX_URL="http://127.0.0.1:4177"
export HELIX_TOKEN="your-paired-device-bearer-token"
export HELIX_DEVICE_ID="your-paired-device-id"
```

### 1. Create an Inbound Workflow Webhook Endpoint

```bash
curl -sS -X POST "${HELIX_URL}/api/rpc/create_workflow_webhook_endpoint" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{
    "input": {
      "projectId": "proj_123",
      "workflowId": "repo:issue-triage",
      "workflowSlug": "issue-triage",
      "enabled": true,
      "authMode": "hmac_sha256",
      "replayWindowSeconds": 300,
      "inputMapping": {
        "issue_number": "$.issue.number",
        "issue_title": "$.issue.title",
        "commit_sha": "$.commits[0].id"
      },
      "filterRules": {
        "actions": ["opened"],
        "rules": [
          { "path": "$.issue.state", "operator": "equals", "value": "open" }
        ]
      }
    }
  }'
```

Helix automatically generates a 256-bit secret (`whsec_...`), stores it in `SecretStore`, and returns `signingSecret` **once** in the creation response:

```json
{
  "endpoint": {
    "id": "ep_9f2a...",
    "projectId": "proj_123",
    "workflowId": "repo:issue-triage",
    "workflowSlug": "issue-triage",
    "enabled": true,
    "authMode": "hmac_sha256",
    "secretRef": "wf-webhook-ep9f2a...",
    "replayWindowSeconds": 300,
    "inputMappingJson": "{\"commit_sha\":\"$.commits[0].id\",\"issue_number\":\"$.issue.number\",\"issue_title\":\"$.issue.title\"}",
    "filterRulesJson": "{\"actions\":[\"opened\"],\"rules\":[{\"operator\":\"equals\",\"path\":\"$.issue.state\",\"value\":\"open\"}]}"
  },
  "signingSecret": "whsec_..."
}
```

### 2. Trigger the Workflow with an HMAC-SHA256 Signed Request

Compute the HMAC-SHA256 digest over the exact raw bytes sent in `--data-binary`:

```bash
export WEBHOOK_SECRET="whsec_your_signing_secret"
PAYLOAD='{"action":"opened","issue":{"number":42,"title":"Fix flaky checkout","state":"open"},"commits":[{"id":"abc123def"}]}'
TIMESTAMP="$(date +%s)"
SIG="sha256=$(printf '%s' "${PAYLOAD}" | openssl dgst -sha256 -hmac "${WEBHOOK_SECRET}" | awk '{print $2}')"

curl -i -sS -X POST "${HELIX_URL}/api/webhooks/workflows/issue-triage" \
  -H "Content-Type: application/json" \
  -H "X-Helix-Signature-256: ${SIG}" \
  -H "X-Helix-Timestamp: ${TIMESTAMP}" \
  -H "X-Delivery-Id: deliv-issue-42-opened" \
  --data-binary "${PAYLOAD}"
```

Optional query parameter: pass `?projectId=proj_123` if multiple projects share the same workflow slug.

#### Inbound Response Codes

| HTTP Status | `status` Field | Meaning |
| --- | --- | --- |
| `202` | `accepted` | Delivery verified, inputs mapped, and workflow run started (`runId` and `sessionId` returned). |
| `200` | `duplicate` | `X-Delivery-Id` / `X-GitHub-Delivery` / `Idempotency-Key` was already processed for this endpoint. Returns `duplicate: true` and the original `runId` without launching a second run. |
| `200` | `filtered` | Payload did not satisfy `filterRules`. Recorded in delivery history; 0 runs launched. |
| `400` | `rejected_payload` / `rejected_replay` | Malformed JSON body or unparseable `X-Helix-Timestamp`. |
| `401` | `rejected_auth` / `rejected_replay` | Missing/invalid HMAC or Bearer credential, or `X-Helix-Timestamp` outside `replayWindowSeconds`. |
| `404` | `not_found` | No enabled inbound endpoint exists for `{slug}`. |
| `422` | `rejected_inputs` | Mapped payload fields did not satisfy required workflow input definitions or types. |

### 3. Inspect Deliveries & Trigger a One-Click Replay

List recent inbound deliveries for an endpoint or workflow slug:

```bash
curl -sS -X POST "${HELIX_URL}/api/rpc/list_workflow_webhook_deliveries" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{
    "workflowSlug": "issue-triage",
    "limit": 20
  }'
```

Inspect a single delivery record (including redacted headers, raw payload, mapped inputs, and any error diagnostics):

```bash
curl -sS -X POST "${HELIX_URL}/api/rpc/get_workflow_webhook_delivery" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{ "id": "DELIVERY_RECORD_ID" }'
```

Replay any persisted delivery to launch a fresh workflow run linked via `replayedFromId`:

```bash
curl -sS -X POST "${HELIX_URL}/api/rpc/replay_workflow_webhook_delivery" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{ "deliveryId": "DELIVERY_RECORD_ID" }'
```

### 4. Subscribe to Outbound Workflow Lifecycle Webhooks

```bash
curl -sS -X POST "${HELIX_URL}/api/rpc/create_workflow_outbound_webhook" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{
    "input": {
      "projectId": "proj_123",
      "name": "Engineering Alerts",
      "url": "https://hooks.example.com/helix-events",
      "events": [
        "workflow.run.started",
        "workflow.gate.awaiting",
        "workflow.gate.resolved",
        "workflow.run.completed",
        "workflow.run.failed"
      ],
      "enabled": true,
      "maxRetries": 3
    }
  }'
```

Inspect outbound delivery attempts, HTTP status codes, and retry counts:

```bash
curl -sS -X POST "${HELIX_URL}/api/rpc/list_workflow_outbound_deliveries" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{ "runId": "RUN_ID", "limit": 25 }'
```

### 5. Resolve a Paused Human Approval Gate

When a workflow pauses at a `human_gate` step (and emits `workflow.gate.awaiting`), inspect the run snapshot (`POST /api/rpc/get_teamwork_run_snapshot`) and resolve the gate via `POST /api/rpc/resolve_workflow_gate`:

```bash
curl -sS -X POST "${HELIX_URL}/api/rpc/resolve_workflow_gate" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{
    "input": {
      "runId": "RUN_ID",
      "taskId": "GATE_TASK_ID",
      "decision": "approve",
      "note": "Verified staging diff and CI checks."
    }
  }'
```

Supported `decision` values: `approve`, `request_changes` (or `rework`, optionally paired with `routeTo`), and `abort`.

---

## Declarative `triggers.webhook` in Workflow YAML

You can declare default webhook authentication, replay-window settings, JSONPath input mappings, and filter rules directly inside a workflow definition under `triggers.webhook`. When you create an inbound endpoint for that workflow without overriding those fields, Helix inherits them automatically.

```yaml
apiVersion: helix.workflow/v1
id: issue-triage
name: Inbound Issue Triage
description: Triage incoming issues and propose an implementation plan
version: 1
category: automation
mode: strict
inputs:
  issue_number:
    type: number
    required: true
  issue_title:
    type: string
    required: true
    primary: true
  delivery_event:
    type: string
    required: false
  is_draft:
    type: boolean
    required: false
    default: false
triggers:
  webhook:
    enabled: true
    authMode: hmac_sha256
    requireTimestamp: false
    replayWindowSeconds: 300
    inputMapping:
      issue_number: $.issue.number
      issue_title: $.issue.title
      delivery_event: $headers.x-github-event
      is_draft: $.issue.draft
    filterRules:
      eventTypes:
        - issues
      actions:
        - opened
        - labeled
      labels:
        - triage
      rules:
        - path: $.issue.state
          operator: equals
          value: open
stages:
  - id: triage
    name: Triage
    steps:
      - id: analyze_issue
        kind: agent
        title: Analyze Issue
        role: engineer
        prompt: "Inspect issue #${{ inputs.issue_number }}: ${{ inputs.issue_title }}"
```

### Supported `inputMapping` Expressions

- **JSONPath body expressions:** `$.field`, `$.nested.key`, `$.commits[0].id`, `$.items[0]['display-name']`, or dot notation (`issue.number`, `commits.0.id`).
- **Request header extraction:** `$headers.<header-name>` or `$header.<header-name>` (case-insensitive, e.g., `$headers.x-github-event`).
- **Automatic type coercion:** Extracted values are coerced to the target workflow input's declared type (`string`, `text`, `number`, `boolean`, `enum`). Missing required inputs return HTTP `422` (`status: "rejected_inputs"`).

### Supported `filterRules` Fields & Operators

- Top-level convenience matchers: `eventTypes`, `actions`, `branches` (supports wildcard patterns), and `labels`.
- Field predicate `rules` (`{ path, operator, value }`):
  - `equals` — exact string equality
  - `not_equals` — string inequality
  - `contains` — substring match
  - `starts_with` — prefix match
  - `exists` — field is present and non-empty
  - `in` — comma-separated allowlist (e.g., `"high,urgent"`)

---

## Integration Recipes

### GitHub Webhooks & GitHub Actions

#### Option A: Native GitHub Repository/Org Webhook

GitHub natively sends `X-Hub-Signature-256`, `X-GitHub-Delivery`, and `X-GitHub-Event`—all of which Helix supports out of the box with `authMode: "hmac_sha256"`.

1. Create an inbound endpoint in Helix:
   ```json
   {
     "input": {
       "workflowId": "repo:issue-triage",
       "workflowSlug": "github-issue-triage",
       "authMode": "hmac_sha256",
       "inputMapping": {
         "issue_number": "$.issue.number",
         "issue_title": "$.issue.title",
         "issue_url": "$.issue.html_url",
         "author": "$.issue.user.login"
       },
       "filterRules": {
         "eventTypes": ["issues"],
         "actions": ["opened", "labeled"],
         "labels": ["helix-auto"]
       }
     }
   }
   ```
2. In GitHub: **Settings → Webhooks → Add webhook**:
   - **Payload URL:** `https://<your-helix-host>/api/webhooks/workflows/github-issue-triage`
   - **Content type:** `application/json`
   - **Secret:** paste the one-time `signingSecret` returned by Helix
   - **Events:** select *Issues* (or *Pull requests*)

Because GitHub sends `X-GitHub-Delivery`, retries from GitHub are automatically deduplicated by Helix and return the original `runId`.

#### Option B: Triggering from GitHub Actions

Add a step to any `.github/workflows/*.yml` file using a repository secret `HELIX_WEBHOOK_SECRET`:

```yaml
- name: Trigger Helix Release Verification Workflow
  env:
    HELIX_WEBHOOK_URL: https://helix.example.com/api/webhooks/workflows/release-verify
    HELIX_WEBHOOK_SECRET: ${{ secrets.HELIX_WEBHOOK_SECRET }}
  run: |
    PAYLOAD=$(jq -nc \
      --arg repo "${GITHUB_REPOSITORY}" \
      --arg sha "${GITHUB_SHA}" \
      --arg ref "${GITHUB_REF_NAME}" \
      --arg run_id "${GITHUB_RUN_ID}" \
      '{repo: $repo, commit_sha: $sha, branch: $ref, ci_run_id: $run_id}')
    TIMESTAMP=$(date +%s)
    SIG="sha256=$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "$HELIX_WEBHOOK_SECRET" | awk '{print $2}')"

    curl --fail-with-body -sS -X POST "$HELIX_WEBHOOK_URL" \
      -H "Content-Type: application/json" \
      -H "X-Helix-Signature-256: $SIG" \
      -H "X-Helix-Timestamp: $TIMESTAMP" \
      -H "Idempotency-Key: gha-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}" \
      --data-binary "$PAYLOAD"
```

---

### Linear

Linear webhooks deliver JSON envelopes with `action` (`create`, `update`), `type` (`Issue`, `Comment`), and `data.*` fields.

1. Create a Helix inbound endpoint (use `authMode: "bearer"` with `X-Helix-Secret` or a custom header/proxy that forwards `X-Helix-Signature-256`):
   ```json
   {
     "input": {
       "workflowId": "repo:linear-bugfix",
       "workflowSlug": "linear-bugfix",
       "authMode": "either",
       "inputMapping": {
         "ticket_key": "$.data.identifier",
         "title": "$.data.title",
         "description": "$.data.description",
         "team_key": "$.data.team.key",
         "priority": "$.data.priority"
       },
       "filterRules": {
         "actions": ["create", "update"],
         "rules": [
           { "path": "$.type", "operator": "equals", "value": "Issue" },
           { "path": "$.data.state.name", "operator": "equals", "value": "Ready for Agent" }
         ]
       }
     }
   }
   ```
2. In Linear: **Settings → API → Webhooks → New webhook**:
   - **URL:** `https://<your-helix-host>/api/webhooks/workflows/linear-bugfix`
   - Configure signing/auth forwarding (`X-Helix-Signature-256` or `Authorization: Bearer <secret>`) and subscribe to **Issues**.
   - Note: Linear signs its own payloads with `Linear-Signature` (raw hex HMAC-SHA256 without a `sha256=` prefix). If routing directly from Linear without a header-mapping proxy, set `authMode: "bearer"` and attach `X-Helix-Secret` or forward `Linear-Signature` as `X-Helix-Signature-256: sha256=<Linear-Signature>` at your reverse proxy/edge worker.

---

### Sentry

Trigger an automated root-cause analysis workflow whenever a high-severity Sentry alert fires.

1. Create a Helix inbound endpoint:
   ```json
   {
     "input": {
       "workflowId": "repo:incident-investigate",
       "workflowSlug": "sentry-alert",
       "authMode": "either",
       "inputMapping": {
         "issue_id": "$.data.issue.id",
         "title": "$.data.issue.title",
         "culprit": "$.data.issue.culprit",
         "level": "$.data.issue.level",
         "permalink": "$.data.issue.permalink"
       },
       "filterRules": {
         "actions": ["triggered", "created"],
         "rules": [
           { "path": "$.data.issue.level", "operator": "in", "value": "error,fatal" }
         ]
       }
     }
   }
   ```
2. In Sentry: configure an **Internal Integration** or **Alert Rule Webhook** targeting:
   - **URL:** `https://<your-helix-host>/api/webhooks/workflows/sentry-alert`
   - Send `X-Helix-Signature-256: sha256=<hmac>` (or `Authorization: Bearer <secret>` when `authMode` is `bearer` or `either`) along with `Idempotency-Key` / `X-Delivery-Id` for deduplication across alert retries.

---

### n8n & Zapier

#### Triggering Helix Workflows from n8n or Zapier

For no-code tools where generating raw-body HMAC signatures is inconvenient, create the inbound endpoint with `authMode: "bearer"` (or `"either"`):

```json
{
  "input": {
    "workflowId": "repo:customer-onboarding",
    "workflowSlug": "customer-onboarding",
    "authMode": "bearer",
    "inputMapping": {
      "account_id": "$.accountId",
      "customer_name": "$.customerName",
      "tier": "$.planTier"
    },
    "filterRules": {
      "rules": [
        { "path": "$.planTier", "operator": "in", "value": "pro,enterprise" }
      ]
    }
  }
}
```

- **n8n (HTTP Request node):**
  - **Method:** `POST`
  - **URL:** `https://<your-helix-host>/api/webhooks/workflows/customer-onboarding`
  - **Authentication:** Header Auth → Name: `X-Helix-Secret` (or `Authorization` with `Bearer <signingSecret>`)
  - **Headers:** `Idempotency-Key: {{ $execution.id }}`, `X-Helix-Timestamp: {{ Math.floor(Date.now() / 1000) }}`
  - **Body (JSON):** `{ "accountId": "...", "customerName": "...", "planTier": "enterprise" }`
- **Zapier (Webhooks by Zapier → Custom Request / POST):**
  - **URL:** `https://<your-helix-host>/api/webhooks/workflows/customer-onboarding`
  - **Payload Type:** `json`
  - **Headers:** `Authorization: Bearer <signingSecret>`, `Idempotency-Key: <unique-event-id>`

#### Receiving Helix Outbound Events in n8n or Zapier

1. Create a **Webhook** trigger node in n8n (or **Catch Hook** in Zapier) and copy the receiver URL.
2. Register it in Helix via `POST /api/rpc/create_workflow_outbound_webhook`, subscribing to the desired lifecycle events (for example, `["workflow.gate.awaiting", "workflow.run.completed", "workflow.run.failed"]`).
3. Verify `X-Helix-Signature-256` in a Code step (see snippets below) before routing Slack/Teams/PagerDuty notifications or invoking `POST /api/rpc/resolve_workflow_gate`.

---

## Outbound Lifecycle Webhooks

Helix emits outbound webhook deliveries asynchronously so network latency or receiver outages never block workflow execution.

Outbound webhook URLs must use `http://` or `https://` and may not target link-local, metadata, multicast, reserved, or unspecified addresses (including IPv4-mapped IPv6 forms and AWS IPv6 metadata `fd00:ec2::254`). Hostnames are re-resolved at delivery time and rejected if they resolve into those ranges. Loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks, and IPv6 ULA (`fc00::/7`) remain allowed intentionally so local QA and local workflow receivers keep working.

### Lifecycle Events

| Event Name | Emitted When |
| --- | --- |
| `workflow.run.started` | A declarative workflow run begins executing. |
| `workflow.gate.awaiting` | A workflow run pauses at a `human_gate` step awaiting approval or rework. |
| `workflow.gate.resolved` | A paused `human_gate` step is approved, routed for rework, or aborted. |
| `workflow.run.completed` | A workflow run finishes successfully. |
| `workflow.run.failed` | A workflow run terminates with a failure or abort. |

Use `["*"]` (or omit `events`) when creating a subscription to receive all 5 events.

### Outbound HTTP Headers

Every outbound delivery includes:

- `Content-Type: application/json`
- `X-Helix-Event`: lifecycle event name (e.g., `workflow.gate.awaiting`)
- `X-Helix-Delivery`: unique delivery UUID (use for receiver-side idempotency)
- `X-Helix-Timestamp`: Unix epoch seconds when the delivery attempt was sent
- `X-Helix-Signature-256`: `sha256=<hex>` HMAC-SHA256 digest over the exact raw UTF-8 request body bytes (present whenever a signing secret is configured)

### Outbound Payload Envelope

```json
{
  "event": "workflow.gate.awaiting",
  "deliveryId": "5a0f9f8e-3c12-4a2b-9f31-9d4f7b1a0c21",
  "timestamp": "2026-12-30T03:45:12.408Z",
  "projectId": "proj_123",
  "run": {
    "id": "run_01J...",
    "sessionId": "sess_01J...",
    "status": "awaiting_gate",
    "executionMode": "strict_workflow",
    "workflowId": "repo:feature-ship",
    "workflowSlug": "feature-ship",
    "workflowVersion": 1,
    "goalPrompt": "Ship feature #42",
    "error": null
  },
  "taskId": "task_gate_1",
  "data": {
    "taskKey": "approve_spec",
    "title": "Approve Technical Spec"
  }
}
```

### Retry & Delivery Semantics

- Any `2xx` HTTP response marks the delivery `delivered`.
- Transient failures—HTTP `408`, `429`, `5xx`, and network/timeout errors—are retried with bounded exponential backoff up to `maxRetries` times (default `3`, configurable `0`–`10`, capped at 30 seconds per wait).
- Non-retryable `4xx` responses (e.g., `400`, `401`, `403`, `404`) stop immediately and record `status: "failed"` with `lastHttpStatus` and `lastError`.
- Inspect delivery logs at any time via `POST /api/rpc/list_workflow_outbound_deliveries`.

---

## Verifying Outbound Signatures (Node.js, Python, Go)

Always verify `X-Helix-Signature-256` against the **exact raw request body bytes** (before JSON parsing) using a **constant-time comparison**, and validate `X-Helix-Timestamp` against a replay window (for example, 300 seconds).

### Node.js (Express / Fastify / Native HTTP)

```js
import crypto from "node:crypto";

/**
 * Verifies a Helix outbound webhook request.
 * IMPORTANT: pass the unparsed raw request body Buffer (e.g. express.raw({ type: "application/json" })).
 */
export function verifyHelixWebhook({
  rawBody,
  signatureHeader,
  timestampHeader,
  secret,
  maxSkewSeconds = 300,
}) {
  if (!Buffer.isBuffer(rawBody)) {
    throw new Error("rawBody must be a Buffer");
  }
  if (!signatureHeader || !timestampHeader) {
    return false;
  }

  // 1. Replay-window check on X-Helix-Timestamp (Unix epoch seconds)
  const sentAt = Number.parseInt(timestampHeader.trim(), 10);
  if (!Number.isFinite(sentAt)) {
    return false;
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - sentAt) > maxSkewSeconds) {
    return false;
  }

  // 2. Parse sha256=<hex>
  const providedHex = signatureHeader.trim().replace(/^sha256=/i, "");
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }

  // 3. Compute expected HMAC-SHA256 over raw bytes and compare in constant time
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
  const provided = Buffer.from(providedHex, "hex");
  return (
    expected.length === provided.length &&
    crypto.timingSafeEqual(expected, provided)
  );
}
```

### Python (FastAPI / Flask / Django)

```python
import hashlib
import hmac
import time


def verify_helix_webhook(
    raw_body: bytes,
    signature_header: str | None,
    timestamp_header: str | None,
    secret: str,
    max_skew_seconds: int = 300,
) -> bool:
    """Verify X-Helix-Signature-256 and X-Helix-Timestamp over exact raw request bytes."""
    if not signature_header or not timestamp_header:
        return False

    # 1. Replay-window check on X-Helix-Timestamp (Unix epoch seconds)
    try:
        sent_at = int(timestamp_header.strip())
    except ValueError:
        return False

    if abs(int(time.time()) - sent_at) > max_skew_seconds:
        return False

    # 2. Strip optional sha256= prefix
    provided_hex = signature_header.strip()
    if provided_hex.lower().startswith("sha256="):
        provided_hex = provided_hex[7:]

    # 3. Compute expected HMAC-SHA256 digest and compare in constant time
    expected_hex = hmac.new(
        secret.encode("utf-8"),
        raw_body,
        hashlib.sha256,
    ).hexdigest()

    return hmac.compare_digest(expected_hex, provided_hex.lower())
```

### Go (`net/http`)

```go
package webhookverify

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"strconv"
	"strings"
	"time"
)

// VerifyHelixWebhook validates X-Helix-Timestamp and X-Helix-Signature-256
// over the exact raw request body bytes using constant-time comparison.
func VerifyHelixWebhook(
	rawBody []byte,
	signatureHeader string,
	timestampHeader string,
	secret string,
	maxSkewSeconds int64,
) bool {
	if signatureHeader == "" || timestampHeader == "" {
		return false
	}

	sentAt, err := strconv.ParseInt(strings.TrimSpace(timestampHeader), 10, 64)
	if err != nil {
		return false
	}
	if math.Abs(float64(time.Now().Unix()-sentAt)) > float64(maxSkewSeconds) {
		return false
	}

	providedHex := strings.TrimSpace(signatureHeader)
	if strings.HasPrefix(strings.ToLower(providedHex), "sha256=") {
		providedHex = providedHex[7:]
	}
	providedBytes, err := hex.DecodeString(providedHex)
	if err != nil || len(providedBytes) != sha256.Size {
		return false
	}

	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(rawBody)
	expectedBytes := mac.Sum(nil)

	return hmac.Equal(expectedBytes, providedBytes)
}
```

---

## Security, Replay Protection & Secret Rotation

### Replay-Window Enforcement

- When a caller sends `X-Helix-Timestamp` (Unix epoch seconds or RFC 3339 timestamp), Helix rejects requests whose clock skew exceeds the endpoint's `replayWindowSeconds` (default `300` seconds; configurable between `1` and `86400` seconds) with HTTP `401` (`status: "rejected_replay"`).
- To reject requests that omit `X-Helix-Timestamp` entirely, set `triggers.webhook.requireTimestamp: true` in your workflow YAML.
- Always keep server clocks synchronized via NTP.

### Atomic Idempotency & Deduplication

- Inbound requests carrying `X-Delivery-Id`, `X-GitHub-Delivery`, `Idempotency-Key`, or `X-Helix-Delivery` are claimed atomically via a unique SQLite index on `(endpoint_id, delivery_id)`.
- Duplicate deliveries return HTTP `200` with `duplicate: true` and the original `runId` without launching a second workflow run.
- Unauthenticated requests (`401`) are logged with `delivery_id: null` so spoofed requests can never pre-claim legitimate delivery IDs.
- Outbound deliveries carry a unique `X-Helix-Delivery` UUID; persist processed delivery IDs on your receiver to make retries idempotent.

### Secret Storage & Header Redaction

- Raw signing secrets are stored exclusively in Helix `SecretStore` and referenced by `secretRef`; they are never persisted in webhook database rows or emitted in logs or error messages.
- Sensitive inbound request headers (`Authorization`, `*secret*`, `*token*`, `*api-key*`, `Cookie`, `*password*`, `*credential*`) are automatically replaced with `[REDACTED]` before persisting delivery diagnostics.

### Secret Rotation Playbook

#### Rotating an Outbound Webhook Secret (Zero Downtime)

1. Call `POST /api/rpc/rotate_workflow_outbound_secret` with `{ "id": "<webhookId>" }` (or pass `"customSecret"` to supply your own secret from a vault) to generate a new secret, OR pre-provision the new secret in your receiver first:
   - **Recommended zero-downtime sequence:**
     1. Generate a new 32-byte secret in your secret manager (e.g., `whsec_<64-hex>`).
     2. Configure your webhook receiver to accept **both** the current secret and the new secret during the rollout window.
     3. Call `POST /api/rpc/rotate_workflow_outbound_secret` with `{ "id": "<webhookId>", "customSecret": "<new-secret>" }`.
     4. Wait until in-flight deliveries signed with the previous secret complete (typically < 1 minute), then remove the old secret from your receiver.

#### Rotating an Inbound Webhook Secret

1. Call `POST /api/rpc/rotate_workflow_webhook_secret` with `{ "id": "<endpointId>" }` (optionally supplying `"customSecret"`).
2. Update the signing secret in your upstream provider (GitHub, GitHub Actions, Linear, Sentry, n8n, Zapier) immediately with the returned `signingSecret`.
3. For strict zero-downtime cutovers on high-traffic inbound triggers:
   - Create a second temporary workflow slug or update your upstream sender in lockstep using a vault-supplied `customSecret`, then delete the old endpoint once traffic has migrated.

```bash
curl -sS -X POST "${HELIX_URL}/api/rpc/rotate_workflow_webhook_secret" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{ "id": "ENDPOINT_ID" }'
```

---

## OpenAPI 3.1.0 Spec & Client Tooling

Helix serves its canonical OpenAPI 3.1.0 specification directly from the server:

```bash
curl -sS "${HELIX_URL}/api/openapi.json" | jq '{openapi, info, pathCount: (.paths | keys | length), webhookEvents: (.webhooks | keys)}'
```

The committed copy at [`docs/openapi.json`](./openapi.json) is generated from the exact same Rust builder (`crates/helix-server/src/openapi.rs`) and verified byte-for-byte in integration tests so documentation and runtime schemas never drift.

### Generating TypeScript Types from `docs/openapi.json`

```bash
npx openapi-typescript docs/openapi.json -o helix-api.d.ts
```

You can also import `docs/openapi.json` or `http://127.0.0.1:4177/api/openapi.json` directly into Scalar, Swagger UI, Postman, Insomnia, or Bruno.

---

## RPC, TypeScript Client & MCP Parity

All 14 workflow webhook management commands share identical camelCase schemas across HTTP RPC (`/api/rpc/{command}`), Tauri IPC, the frontend TypeScript client (`src/api.ts`), and the `helix-app` MCP tool `app_manage_workflow_webhooks`:

| RPC / Tauri Command | TypeScript Client (`src/api.ts`) | `app_manage_workflow_webhooks` Action |
| --- | --- | --- |
| `create_workflow_webhook_endpoint` | `createWorkflowWebhookEndpoint(input)` | `create_inbound` |
| `list_workflow_webhook_endpoints` | `listWorkflowWebhookEndpoints(projectId?, workflowSlug?)` | `list_inbound` |
| `update_workflow_webhook_endpoint` | `updateWorkflowWebhookEndpoint(id, input)` | `update_inbound` |
| `delete_workflow_webhook_endpoint` | `deleteWorkflowWebhookEndpoint(id)` | `delete_inbound` |
| `rotate_workflow_webhook_secret` | `rotateWorkflowWebhookSecret(id, customSecret?)` | `rotate_inbound_secret` |
| `list_workflow_webhook_deliveries` | `listWorkflowWebhookDeliveries({ endpointId?, workflowSlug?, limit? })` | `list_inbound_deliveries` |
| `get_workflow_webhook_delivery` | `getWorkflowWebhookDelivery(id)` | `get_inbound_delivery` |
| `replay_workflow_webhook_delivery` | `replayWorkflowWebhookDelivery(deliveryId)` | `replay_delivery` |
| `create_workflow_outbound_webhook` | `createWorkflowOutboundWebhook(input)` | `create_outbound` |
| `list_workflow_outbound_webhooks` | `listWorkflowOutboundWebhooks(projectId?)` | `list_outbound` |
| `update_workflow_outbound_webhook` | `updateWorkflowOutboundWebhook(id, input)` | `update_outbound` |
| `delete_workflow_outbound_webhook` | `deleteWorkflowOutboundWebhook(id)` | `delete_outbound` |
| `rotate_workflow_outbound_secret` | `rotateWorkflowOutboundSecret(id, customSecret?)` | `rotate_outbound_secret` |
| `list_workflow_outbound_deliveries` | `listWorkflowOutboundDeliveries({ webhookId?, runId?, limit? })` | `list_outbound_deliveries` |
