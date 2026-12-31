# Workflow Webhooks & OpenAPI 3.1 API

Helix exposes a machine-readable HTTP & RPC API and signed inbound/outbound workflow webhooks so external tools such as GitHub Webhooks, GitHub Actions, Linear, Sentry, n8n, Zapier, and custom internal services can launch [Helix Workflows](workflows), inspect runs, resolve Human Approval Gates, and react to workflow lifecycle events.

- **Interactive API Explorer**: Browse every endpoint, RPC command, and schema live in the [Helix OpenAPI 3.1 API Reference](api/).
- **Download OpenAPI 3.1.0 Spec**: Fetch [openapi.json](openapi.json) directly from this docs site, or query `GET /api/openapi.json` on any running `helix-server` (verified byte-for-byte against `docs/openapi.json` in CI).
- **Inbound Workflow Trigger Endpoint**: `POST /api/webhooks/workflows/{slug}`

---

## Authentication Overview

Helix enforces two separate authentication boundaries:

### 1. Management & Control RPC API (`/api/rpc/*`)

Management operations (creating or rotating webhook endpoints, inspecting or replaying deliveries, starting workflow runs, and resolving paused human gates) use `POST /api/rpc/{command}` with a paired device Bearer token obtained via `POST /api/auth/pair` (see [Remote Access & Headless Server](remote-headless-pwa)):

```http
Authorization: Bearer <HELIX_DEVICE_TOKEN>
X-Helix-Device-Id: <HELIX_DEVICE_ID>
Content-Type: application/json
```

### 2. Inbound Workflow Webhook Triggers (`POST /api/webhooks/workflows/{slug}`)

Inbound webhooks authenticate directly against the endpoint's signing secret stored in Helix `SecretStore`. Each endpoint configures an `authMode`:

| `authMode` | Accepted Headers | Recommended For |
| --- | --- | --- |
| `hmac_sha256` *(default)* | `X-Helix-Signature-256: sha256=<hex>` or `X-Hub-Signature-256: sha256=<hex>` computed over exact raw request body bytes | GitHub Webhooks, GitHub Actions, custom services, production integrations |
| `bearer` | `Authorization: Bearer <secret>` or `X-Helix-Secret: <secret>` | No-code platforms (n8n, Zapier) that do not natively sign raw-body HMAC digests |
| `either` | Accepts either valid HMAC-SHA256 headers or valid Bearer / `X-Helix-Secret` headers | Gradual migration from shared-secret auth to HMAC-SHA256 |

All signature and secret comparisons execute in constant time. Missing or invalid credentials return HTTP `401` and are logged with redacted credential headers so unauthenticated callers can never poison delivery idempotency keys.

---

## Quickstart with `curl`

Export your local or remote Helix server variables first:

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

Helix generates a 256-bit secret (`whsec_...`), stores it in `SecretStore`, and returns `signingSecret` **once** in the creation response.

### 2. Trigger the Workflow with an HMAC-SHA256 Signed Request

Compute the HMAC-SHA256 digest over the exact raw bytes passed to `--data-binary`:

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

Pass `?projectId=proj_123` if multiple projects share the same workflow slug.

### Inbound Response Codes

| HTTP Status | `status` Field | Meaning |
| --- | --- | --- |
| `202` | `accepted` | Delivery verified, inputs mapped, and workflow run started (`runId` and `sessionId` returned). |
| `200` | `duplicate` | `X-Delivery-Id` / `X-GitHub-Delivery` / `Idempotency-Key` / `X-Helix-Delivery` was already processed for this endpoint. Returns `duplicate: true` and the original `runId` without starting a second run. |
| `200` | `filtered` | Payload did not satisfy `filterRules`. Logged in delivery history; no run launched. |
| `400` | `rejected_payload` / `rejected_replay` | Malformed JSON body or unparseable `X-Helix-Timestamp`. |
| `401` | `rejected_auth` / `rejected_replay` | Missing/invalid HMAC or Bearer credential, or `X-Helix-Timestamp` outside `replayWindowSeconds`. |
| `404` | `not_found` | No enabled inbound endpoint exists for `{slug}`. |
| `422` | `rejected_inputs` | Mapped payload fields did not satisfy required workflow input definitions or types. |
| `422` | `rejected_bindings` | Strict workflow binding resolution failed (`bindingPolicy` defaults to `strict`; no run row is created). The response body includes `code: "BINDING_UNRESOLVED"`, `error`, and per-actor `details`; the delivery row is stored with status `rejected_bindings`. Replay re-resolves on the current host; add `bindingPolicy: fallback` to the workflow or fix the referenced agents/models and replay. |

### 3. Inspect Deliveries & One-Click Replay

List recent deliveries, inspect full diagnostics (redacted headers, raw JSON payload, mapped inputs, error details), or replay any persisted delivery to launch a fresh run linked via `replayedFromId`:

```bash
# List deliveries
curl -sS -X POST "${HELIX_URL}/api/rpc/list_workflow_webhook_deliveries" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{ "workflowSlug": "issue-triage", "limit": 20 }'

# Replay a persisted delivery
curl -sS -X POST "${HELIX_URL}/api/rpc/replay_workflow_webhook_delivery" \
  -H "Authorization: Bearer ${HELIX_TOKEN}" \
  -H "X-Helix-Device-Id: ${HELIX_DEVICE_ID}" \
  -H "Content-Type: application/json" \
  -d '{ "deliveryId": "DELIVERY_RECORD_ID" }'
```

---

## Declarative `triggers.webhook`, JSONPath Mapping & Filter Rules

You can declare default webhook auth mode, replay-window settings, JSONPath input mappings, and filter rules directly inside a `.helix/workflows/*.yaml` file under `triggers.webhook`. When you create an inbound endpoint for that workflow without overriding those fields, Helix inherits them automatically:

```yaml
apiVersion: helix.workflow/v1
id: issue-triage
name: Inbound Issue Triage
description: Triage incoming issues and propose an implementation plan
version: 1
category: ops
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

- **JSONPath body extraction**: `$.field`, `$.nested.key`, `$.commits[0].id`, `$.items[0]['display-name']`, or bare dot notation (`issue.number`, `commits.0.id`). Recursive descent (`..`) is intentionally rejected for predictable evaluation.
- **Request header extraction**: `$headers.<header-name>` or `$header.<header-name>` (case-insensitive, such as `$headers.x-github-event`).
- **Automatic type coercion**: Extracted values are coerced to the target workflow input's declared type (`string`, `text`, `number`, `boolean`, `enum`). Missing required inputs return HTTP `422` (`status: "rejected_inputs"`).

### Supported `filterRules` Matchers & Operators

- **Top-level matchers**: `eventTypes`, `actions`, `branches` (supports wildcard patterns), and `labels`.
- **Field predicate `rules` (`{ path, operator, value }`)**:
  - `equals`: exact string equality
  - `not_equals`: string inequality
  - `contains`: substring match
  - `starts_with`: prefix match
  - `exists`: field is present and non-empty
  - `in`: comma-separated allowlist (for example, `"error,fatal"`)

---

## Integration Recipes (GitHub, Linear, Sentry, n8n & Zapier)

### GitHub Webhooks & GitHub Actions

GitHub natively sends `X-Hub-Signature-256`, `X-GitHub-Delivery`, and `X-GitHub-Event`, all of which Helix supports out of the box with `authMode: "hmac_sha256"`:

1. Create an inbound endpoint in Helix with `authMode: "hmac_sha256"`, `inputMapping` (`$.issue.number`, `$.issue.title`, `$.issue.html_url`, `$.issue.user.login`), and `filterRules` (`eventTypes: ["issues"]`, `actions: ["opened", "labeled"]`, `labels: ["helix-auto"]`).
2. In GitHub (**Settings -> Webhooks -> Add webhook**), set **Payload URL** to `https://<your-helix-host>/api/webhooks/workflows/github-issue-triage`, **Content type** to `application/json`, paste the one-time `signingSecret` as **Secret**, and subscribe to *Issues* or *Pull requests*. Because GitHub includes `X-GitHub-Delivery`, retries deduplicate automatically.

To trigger a workflow from **GitHub Actions**, sign the JSON body and attach `Idempotency-Key`:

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

### Linear

Linear webhooks deliver JSON envelopes with `action` (`create`, `update`), `type` (`Issue`, `Comment`), and `data.*` fields:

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

Linear signs its own requests with `Linear-Signature` (raw hex HMAC-SHA256 without a `sha256=` prefix). Either route with `authMode: "bearer"` and `X-Helix-Secret`, or forward `Linear-Signature` as `X-Helix-Signature-256: sha256=<Linear-Signature>` at your reverse proxy or edge worker.

### Sentry

Launch an automated root-cause workflow whenever a high-severity Sentry alert fires:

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

Point a Sentry **Internal Integration** or **Alert Rule Webhook** at `https://<your-helix-host>/api/webhooks/workflows/sentry-alert` with `X-Helix-Signature-256` (or `Authorization: Bearer <secret>`) and `Idempotency-Key` / `X-Delivery-Id`.

### n8n & Zapier

For no-code tools where raw-body HMAC signing is inconvenient, configure the inbound endpoint with `authMode: "bearer"` (or `"either"`) and authenticate via `X-Helix-Secret: <signingSecret>` or `Authorization: Bearer <signingSecret>`. Attach `Idempotency-Key` (such as `{{ $execution.id }}` in n8n) and `X-Helix-Timestamp` so retries remain idempotent.

---

## Outbound Lifecycle Webhooks & Gate Resolution

Helix emits signed outbound webhook deliveries asynchronously so receiver latency or outages never block workflow execution.

Outbound webhook URLs must use `http://` or `https://` and may not target link-local, metadata, multicast, reserved, or unspecified addresses (including IPv4-mapped IPv6 forms and AWS IPv6 metadata `fd00:ec2::254`). Hostnames are re-resolved at delivery time and rejected if they resolve into those ranges. Loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks, and IPv6 ULA (`fc00::/7`) remain allowed intentionally so local QA and local workflow receivers keep working.

### Lifecycle Events

| Event Name | Emitted When |
| --- | --- |
| `workflow.run.started` | A declarative workflow run begins executing. |
| `workflow.gate.awaiting` | A workflow run pauses at a `human_gate` step awaiting approval or rework. |
| `workflow.gate.resolved` | A paused `human_gate` step is approved, routed for rework, or aborted. |
| `workflow.run.completed` | A workflow run finishes successfully. |
| `workflow.run.failed` | A workflow run terminates with a failure or abort. |

Pass `events: ["*"]` (or omit `events`) when calling `POST /api/rpc/create_workflow_outbound_webhook` to subscribe to all five lifecycle events.

### Outbound Headers & Retry Semantics

Every outbound request includes:

- `Content-Type: application/json`
- `X-Helix-Event`: lifecycle event name (for example, `workflow.gate.awaiting`)
- `X-Helix-Delivery`: unique delivery UUID for receiver-side deduplication
- `X-Helix-Timestamp`: Unix epoch seconds when the attempt was sent
- `X-Helix-Signature-256`: `sha256=<hex>` HMAC-SHA256 digest over exact raw UTF-8 body bytes

Any `2xx` response marks the delivery `delivered`. Transient failures (`408`, `429`, `5xx`, network/timeout errors) retry with bounded exponential backoff up to `maxRetries` times (default `3`, configurable `0` to `10`). Non-retryable `4xx` responses stop immediately and record `lastHttpStatus` and `lastError` in `list_workflow_outbound_deliveries`.

### Resolving a Paused Human Approval Gate via API

When your receiver handles `workflow.gate.awaiting`, inspect the run via `POST /api/rpc/get_teamwork_run_snapshot` and resolve the gate via `POST /api/rpc/resolve_workflow_gate`:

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

Supported `decision` values: `approve`, `request_changes` (or `rework`, optionally with `routeTo`), and `abort`.

### Verifying Outbound Signatures (Node.js & Python)

Always verify `X-Helix-Signature-256` against the **unparsed raw request body bytes** using constant-time comparison and enforce a replay window on `X-Helix-Timestamp`:

```js
import crypto from "node:crypto";

export function verifyHelixWebhook({
  rawBody,
  signatureHeader,
  timestampHeader,
  secret,
  maxSkewSeconds = 300,
}) {
  if (!Buffer.isBuffer(rawBody) || !signatureHeader || !timestampHeader) return false;
  const sentAt = Number.parseInt(timestampHeader.trim(), 10);
  if (!Number.isFinite(sentAt) || Math.abs(Math.floor(Date.now() / 1000) - sentAt) > maxSkewSeconds) {
    return false;
  }
  const providedHex = signatureHeader.trim().replace(/^sha256=/i, "");
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();
  const provided = Buffer.from(providedHex, "hex");
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}
```

```python
import hashlib, hmac, time

def verify_helix_webhook(
    raw_body: bytes,
    signature_header: str | None,
    timestamp_header: str | None,
    secret: str,
    max_skew_seconds: int = 300,
) -> bool:
    if not signature_header or not timestamp_header:
        return False
    try:
        sent_at = int(timestamp_header.strip())
    except ValueError:
        return False
    if abs(int(time.time()) - sent_at) > max_skew_seconds:
        return False
    provided_hex = signature_header.strip()
    if provided_hex.lower().startswith("sha256="):
        provided_hex = provided_hex[7:]
    expected_hex = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected_hex, provided_hex.lower())
```

---

## Security, Replay Protection, Idempotency & Secret Rotation

- **Replay-Window Protection**: When `X-Helix-Timestamp` (Unix epoch seconds or RFC 3339) is sent, Helix rejects requests whose clock skew exceeds `replayWindowSeconds` (default `300`, range `1` to `86400`) with HTTP `401` (`status: "rejected_replay"`). Set `triggers.webhook.requireTimestamp: true` to require the header on every request.
- **Atomic Idempotency**: Requests carrying `X-Delivery-Id`, `X-GitHub-Delivery`, `Idempotency-Key`, or `X-Helix-Delivery` are claimed atomically via a unique SQLite index on `(endpoint_id, delivery_id)`. Duplicate deliveries return HTTP `200` with `duplicate: true` and the original `runId`.
- **Encrypted Secret Storage & Redaction**: Signing secrets live in Helix `SecretStore` (referenced by `secretRef`) and never appear in delivery rows or error messages. Sensitive headers (`Authorization`, `*secret*`, `*token*`, `*api-key*`, `Cookie`, `*password*`, `*credential*`) are redacted to `[REDACTED]` before persisting delivery logs.
- **Secret Rotation**: Rotate inbound or outbound secrets at any time via `POST /api/rpc/rotate_workflow_webhook_secret` or `POST /api/rpc/rotate_workflow_outbound_secret` (optionally passing `"customSecret"` for zero-downtime dual-secret rollouts).

---

## Interactive OpenAPI 3.1 Reference & Client Tooling

Explore every workflow, webhook, delivery, and gate endpoint interactively in the [Helix API Reference](api/), or generate strongly typed clients directly from the OpenAPI 3.1.0 specification:

```bash
# Inspect live OpenAPI 3.1.0 spec from helix-server
curl -sS "${HELIX_URL}/api/openapi.json" | jq '{openapi, info, pathCount: (.paths | keys | length), webhookEvents: (.webhooks | keys)}'

# Generate TypeScript definitions from the committed OpenAPI spec
npx openapi-typescript docs/openapi.json -o helix-api.d.ts
```

All 14 workflow webhook management commands share identical `camelCase` schemas across HTTP RPC (`/api/rpc/{command}`), Tauri IPC, the TypeScript client (`src/api.ts`), and the `helix-app` MCP tool `app_manage_workflow_webhooks`:

| RPC / Tauri Command | `app_manage_workflow_webhooks` Action |
| --- | --- |
| `create_workflow_webhook_endpoint` / `list_workflow_webhook_endpoints` | `create_inbound` / `list_inbound` |
| `update_workflow_webhook_endpoint` / `delete_workflow_webhook_endpoint` | `update_inbound` / `delete_inbound` |
| `rotate_workflow_webhook_secret` | `rotate_inbound_secret` |
| `list_workflow_webhook_deliveries` / `get_workflow_webhook_delivery` | `list_inbound_deliveries` / `get_inbound_delivery` |
| `replay_workflow_webhook_delivery` | `replay_delivery` |
| `create_workflow_outbound_webhook` / `list_workflow_outbound_webhooks` | `create_outbound` / `list_outbound` |
| `update_workflow_outbound_webhook` / `delete_workflow_outbound_webhook` | `update_outbound` / `delete_outbound` |
| `rotate_workflow_outbound_secret` / `list_workflow_outbound_deliveries` | `rotate_outbound_secret` / `list_outbound_deliveries` |
