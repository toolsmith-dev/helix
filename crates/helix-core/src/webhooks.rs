use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::OsRng;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use sqlx::{query, query_as, query_scalar};
use uuid::Uuid;

use crate::automations::{
    self, Automation, TRIGGER_TYPE_SOURCE_CONTROL_EVENT, TRIGGER_TYPE_WEBHOOK,
};
use crate::db::Db;
use crate::events::EventSink;
use crate::models::{Project, PROJECT_LIFECYCLE_ACTIVE};
use crate::notifications::{
    self, CreateNotificationInput, NOTIFICATION_KIND_WEBHOOK_FAILURE, NOTIFICATION_URGENCY_INFO,
};
use crate::secrets::SecretStore;
use crate::service::AcpSessionManager;

pub const WEBHOOK_PROVIDER_GENERIC: &str = "generic";
pub const WEBHOOK_PROVIDER_GITHUB: &str = "github";
pub const WEBHOOK_PROVIDER_GITLAB: &str = "gitlab";
pub const WEBHOOK_PROVIDER_AZURE_DEVOPS: &str = "azure_devops";

pub const DELIVERY_STATUS_ACCEPTED: &str = "accepted";
pub const DELIVERY_STATUS_FILTERED: &str = "filtered";
pub const DELIVERY_STATUS_DUPLICATE: &str = "duplicate";
pub const DELIVERY_STATUS_SKIPPED_DISABLED: &str = "skipped_disabled";
pub const DELIVERY_STATUS_SKIPPED_PROJECT_PAUSED: &str = "skipped_project_paused";
pub const DELIVERY_STATUS_REJECTED_SIGNATURE: &str = "rejected_signature";
pub const DELIVERY_STATUS_REJECTED_RATE_LIMITED: &str = "rejected_rate_limited";
pub const DELIVERY_STATUS_REJECTED_PAYLOAD: &str = "rejected_payload";
pub const DELIVERY_STATUS_FAILED: &str = "failed";

pub const EVENT_WEBHOOK_DELIVERY_RECEIVED: &str = "webhook:delivery_received";

pub const DEFAULT_RATE_LIMIT_PER_MINUTE: i64 = 30;
pub const MAX_RATE_LIMIT_PER_MINUTE: i64 = 1000;
const MAX_PAYLOAD_PREVIEW_CHARS: usize = 2000;

// ---------------------------------------------------------------------------
// Models & Filter Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebhookFieldRule {
    pub path: String,
    pub operator: String,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebhookEventFilter {
    #[serde(default)]
    pub event_types: Vec<String>,
    #[serde(default)]
    pub actions: Vec<String>,
    #[serde(default)]
    pub branches: Vec<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub rules: Vec<WebhookFieldRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WebhookDelivery {
    pub id: String,
    pub automation_id: String,
    pub trigger_id: String,
    pub delivery_id: Option<String>,
    pub event_type: Option<String>,
    pub provider: String,
    pub status: String,
    pub http_status: i64,
    pub reason: Option<String>,
    pub request_headers_json: String,
    pub payload_preview: String,
    pub resolved_prompt: Option<String>,
    pub automation_run_id: Option<String>,
    pub session_id: Option<String>,
    pub queued_task_id: Option<String>,
    pub teamwork_run_id: Option<String>,
    pub received_at: DateTime<Utc>,
    pub processed_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotateWebhookSecretResult {
    pub automation: Automation,
    pub secret: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestWebhookInput {
    #[serde(default)]
    pub automation_id: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub event_type: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub payload_json: String,
    #[serde(default)]
    pub event_filter_json: Option<String>,
    #[serde(default)]
    pub prompt_template: Option<String>,
    #[serde(default)]
    pub automation_name: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestWebhookResult {
    pub valid_payload: bool,
    pub detected_event_type: String,
    pub matched_filter: bool,
    pub filter_reason: Option<String>,
    pub project_lifecycle_status: Option<String>,
    pub would_skip_paused_project: bool,
    pub rendered_prompt: String,
    pub extracted_variables: HashMap<String, String>,
    pub missing_variables: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundWebhookOutcome {
    pub http_status: u16,
    pub status: String,
    pub delivery_record_id: Option<String>,
    pub automation_id: Option<String>,
    pub automation_run_id: Option<String>,
    pub session_id: Option<String>,
    pub queued_task_id: Option<String>,
    pub teamwork_run_id: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct WebhookEventContext {
    pub provider: String,
    pub event_type: String,
    pub delivery_id: Option<String>,
    pub normalized: Map<String, Value>,
    pub raw_payload: Value,
    pub labels: Vec<String>,
}

// ---------------------------------------------------------------------------
// Normalization & Secret Helpers
// ---------------------------------------------------------------------------

pub fn normalize_webhook_provider(value: &str) -> Result<String, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "" | "generic" => Ok(WEBHOOK_PROVIDER_GENERIC.to_string()),
        "github" => Ok(WEBHOOK_PROVIDER_GITHUB.to_string()),
        "gitlab" => Ok(WEBHOOK_PROVIDER_GITLAB.to_string()),
        "azure_devops" | "azure-devops" | "ado" => Ok(WEBHOOK_PROVIDER_AZURE_DEVOPS.to_string()),
        other => Err(format!(
            "Invalid webhookProvider '{}'. Expected 'generic', 'github', 'gitlab', or 'azure_devops'.",
            other
        )),
    }
}

pub fn normalize_rate_limit(limit: Option<i64>) -> i64 {
    limit
        .unwrap_or(DEFAULT_RATE_LIMIT_PER_MINUTE)
        .clamp(1, MAX_RATE_LIMIT_PER_MINUTE)
}

pub fn validate_event_filter_json(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok("{}".to_string());
    }
    let parsed: WebhookEventFilter = serde_json::from_str(trimmed)
        .map_err(|e| format!("Invalid eventFilterJson: {}", e))?;
    for rule in &parsed.rules {
        if rule.path.trim().is_empty() {
            return Err("Webhook filter rule path cannot be empty".to_string());
        }
        match rule.operator.trim().to_ascii_lowercase().as_str() {
            "equals" | "not_equals" | "contains" | "starts_with" | "exists" | "in" => {}
            other => {
                return Err(format!(
                    "Invalid webhook filter operator '{}'. Expected 'equals', 'not_equals', 'contains', 'starts_with', 'exists', or 'in'.",
                    other
                ));
            }
        }
    }
    serde_json::to_string(&parsed).map_err(|e| e.to_string())
}

pub fn generate_webhook_trigger_id() -> String {
    format!("whk_{}", Uuid::new_v4().simple())
}

pub fn generate_webhook_secret() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    format!("whsec_{}", hex::encode(bytes))
}

pub fn format_secret_preview(secret: &str) -> String {
    let chars: Vec<char> = secret.chars().collect();
    if chars.len() <= 4 {
        "••••".to_string()
    } else {
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("••••{}", tail)
    }
}

// ---------------------------------------------------------------------------
// RFC 2104 HMAC-SHA256 & Constant-Time Verification
// ---------------------------------------------------------------------------

pub fn compute_hmac_sha256(secret: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if secret.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(secret);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..secret.len()].copy_from_slice(secret);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner_hasher = Sha256::new();
    inner_hasher.update(ipad);
    inner_hasher.update(message);
    let inner = inner_hasher.finalize();

    let mut outer_hasher = Sha256::new();
    outer_hasher.update(opad);
    outer_hasher.update(inner);
    let outer = outer_hasher.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer);
    out
}

pub fn compute_hmac_sha256_hex(secret: &str, message: &[u8]) -> String {
    hex::encode(compute_hmac_sha256(secret.as_bytes(), message))
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn verify_sha256_signature_header(secret: &str, body: &[u8], header_val: &str) -> bool {
    let trimmed = header_val.trim();
    let hex_part = trimmed
        .strip_prefix("sha256=")
        .or_else(|| trimmed.strip_prefix("SHA256="))
        .unwrap_or(trimmed);
    let Ok(provided_bytes) = hex::decode(hex_part) else {
        return false;
    };
    let expected = compute_hmac_sha256(secret.as_bytes(), body);
    constant_time_eq(&expected, &provided_bytes)
}

fn header_ci<'a>(headers: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.trim())
        .filter(|v| !v.is_empty())
}

/// Strictly verify inbound webhook signature headers:
/// - `X-Hub-Signature-256` (GitHub: `sha256=<hex>`)
/// - `X-Helix-Signature-256` (Helix/Generic: `sha256=<hex>` or `<hex>`)
/// - `X-Gitlab-Token` (GitLab: shared secret token)
pub fn verify_webhook_signature(
    secret: &str,
    headers: &HashMap<String, String>,
    raw_body: &[u8],
) -> Result<&'static str, String> {
    if secret.is_empty() {
        return Err("Webhook signing secret is not configured".to_string());
    }

    if let Some(sig) = header_ci(headers, "x-hub-signature-256") {
        return if verify_sha256_signature_header(secret, raw_body, sig) {
            Ok("x-hub-signature-256")
        } else {
            Err("Invalid X-Hub-Signature-256 HMAC signature".to_string())
        };
    }

    if let Some(sig) = header_ci(headers, "x-helix-signature-256") {
        return if verify_sha256_signature_header(secret, raw_body, sig) {
            Ok("x-helix-signature-256")
        } else {
            Err("Invalid X-Helix-Signature-256 HMAC signature".to_string())
        };
    }

    if let Some(token) = header_ci(headers, "x-gitlab-token") {
        return if constant_time_eq(secret.as_bytes(), token.as_bytes()) {
            Ok("x-gitlab-token")
        } else {
            Err("Invalid X-Gitlab-Token header".to_string())
        };
    }

    Err(
        "Missing webhook signature header (expected X-Hub-Signature-256, X-Helix-Signature-256, or X-Gitlab-Token)"
            .to_string(),
    )
}

// ---------------------------------------------------------------------------
// Sliding-Window Per-Automation Rate Limiter
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct WebhookRateLimiter {
    windows: StdMutex<HashMap<String, VecDeque<Instant>>>,
}

impl WebhookRateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a request for `automation_id` and return `true` if within `limit_per_minute`,
    /// or `false` if rate limited.
    pub fn check_and_record(&self, automation_id: &str, limit_per_minute: i64) -> bool {
        let limit = limit_per_minute.max(1) as usize;
        let now = Instant::now();
        let cutoff = now.checked_sub(Duration::from_secs(60)).unwrap_or(now);

        let Ok(mut guard) = self.windows.lock() else {
            return true;
        };
        let queue = guard.entry(automation_id.to_string()).or_default();
        while let Some(&front) = queue.front() {
            if front < cutoff {
                queue.pop_front();
            } else {
                break;
            }
        }
        if queue.len() >= limit {
            return false;
        }
        queue.push_back(now);
        true
    }
}

// ---------------------------------------------------------------------------
// Event Normalization, Filtering & {{event.*}} Templating
// ---------------------------------------------------------------------------

fn value_at_path<'a>(root: &'a Value, path: &str) -> Option<&'a Value> {
    let mut current = root;
    for segment in path.split('.').map(str::trim).filter(|s| !s.is_empty()) {
        match current {
            Value::Object(map) => {
                current = map.get(segment)?;
            }
            Value::Array(arr) => {
                let idx = segment.parse::<usize>().ok()?;
                current = arr.get(idx)?;
            }
            _ => return None,
        }
    }
    Some(current)
}

fn value_to_string(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(value_to_string)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        Value::Object(_) => serde_json::to_string(val).unwrap_or_default(),
    }
}

fn first_str_path(root: &Value, paths: &[&str]) -> Option<String> {
    for p in paths {
        if let Some(v) = value_at_path(root, p) {
            let s = value_to_string(v);
            if !s.trim().is_empty() {
                return Some(s);
            }
        }
    }
    None
}

fn strip_git_ref_prefix(raw: &str) -> String {
    raw.strip_prefix("refs/heads/")
        .or_else(|| raw.strip_prefix("refs/tags/"))
        .unwrap_or(raw)
        .to_string()
}

fn extract_labels(payload: &Value) -> Vec<String> {
    let mut labels = Vec::new();
    let candidates = [
        value_at_path(payload, "issue.labels"),
        value_at_path(payload, "pull_request.labels"),
        value_at_path(payload, "labels"),
    ];
    for opt in candidates {
        if let Some(Value::Array(arr)) = opt {
            for item in arr {
                if let Some(s) = item.as_str() {
                    if !s.trim().is_empty() {
                        labels.push(s.trim().to_string());
                    }
                } else if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    if !name.trim().is_empty() {
                        labels.push(name.trim().to_string());
                    }
                } else if let Some(title) = item.get("title").and_then(|v| v.as_str()) {
                    if !title.trim().is_empty() {
                        labels.push(title.trim().to_string());
                    }
                }
            }
        }
    }
    if let Some(single) = first_str_path(payload, &["label.name", "label"]) {
        if !labels.iter().any(|l| l.eq_ignore_ascii_case(&single)) {
            labels.push(single);
        }
    }
    labels.sort();
    labels.dedup();
    labels
}

pub fn extract_delivery_id(
    provider: &str,
    headers: &HashMap<String, String>,
    payload: &Value,
) -> Option<String> {
    if let Some(v) = header_ci(headers, "x-github-delivery")
        .or_else(|| header_ci(headers, "x-gitlab-event-uuid"))
        .or_else(|| header_ci(headers, "x-helix-delivery"))
        .or_else(|| header_ci(headers, "x-webhook-id"))
    {
        return Some(v.to_string());
    }
    if provider == WEBHOOK_PROVIDER_AZURE_DEVOPS {
        if let Some(id) = first_str_path(payload, &["notificationId", "id"]) {
            return Some(id);
        }
    }
    first_str_path(payload, &["delivery_id", "deliveryId"])
}

pub fn detect_event_type(
    provider: &str,
    headers: &HashMap<String, String>,
    payload: &Value,
    explicit_override: Option<&str>,
) -> String {
    if let Some(ov) = explicit_override.map(str::trim).filter(|s| !s.is_empty()) {
        return ov.to_string();
    }
    if let Some(v) = header_ci(headers, "x-github-event")
        .or_else(|| header_ci(headers, "x-helix-event"))
        .or_else(|| header_ci(headers, "x-gitlab-event"))
    {
        return v.to_string();
    }
    if provider == WEBHOOK_PROVIDER_AZURE_DEVOPS {
        if let Some(et) = first_str_path(payload, &["eventType"]) {
            return et;
        }
    }
    first_str_path(
        payload,
        &["object_kind", "eventType", "event_type", "event", "type"],
    )
    .unwrap_or_else(|| "webhook".to_string())
}

pub fn build_webhook_event_context(
    provider: &str,
    headers: &HashMap<String, String>,
    payload: Value,
    explicit_event_type: Option<&str>,
) -> WebhookEventContext {
    let event_type = detect_event_type(provider, headers, &payload, explicit_event_type);
    let delivery_id = extract_delivery_id(provider, headers, &payload);
    let labels = extract_labels(&payload);

    let mut normalized = Map::new();
    normalized.insert("type".to_string(), Value::String(event_type.clone()));
    normalized.insert("provider".to_string(), Value::String(provider.to_string()));
    if let Some(ref did) = delivery_id {
        normalized.insert("delivery_id".to_string(), Value::String(did.clone()));
    }
    if let Some(action) = first_str_path(&payload, &["action", "object_attributes.action"]) {
        normalized.insert("action".to_string(), Value::String(action));
    }
    if let Some(repo) = first_str_path(
        &payload,
        &[
            "repository.full_name",
            "repository.name",
            "project.path_with_namespace",
            "project.name",
            "resource.repository.name",
        ],
    ) {
        normalized.insert("repo".to_string(), Value::String(repo.clone()));
        normalized.insert("repository".to_string(), Value::String(repo));
    }
    if let Some(branch_raw) = first_str_path(
        &payload,
        &[
            "pull_request.head.ref",
            "object_attributes.source_branch",
            "resource.sourceRefName",
            "ref",
            "branch",
        ],
    ) {
        normalized.insert(
            "branch".to_string(),
            Value::String(strip_git_ref_prefix(&branch_raw)),
        );
    }
    if let Some(base_raw) = first_str_path(
        &payload,
        &[
            "pull_request.base.ref",
            "object_attributes.target_branch",
            "resource.targetRefName",
            "base_branch",
        ],
    ) {
        normalized.insert(
            "base_branch".to_string(),
            Value::String(strip_git_ref_prefix(&base_raw)),
        );
    }
    if let Some(title) = first_str_path(
        &payload,
        &[
            "issue.title",
            "pull_request.title",
            "object_attributes.title",
            "resource.title",
            "resource.fields.System.Title",
            "title",
        ],
    ) {
        normalized.insert("title".to_string(), Value::String(title));
    }
    if let Some(body) = first_str_path(
        &payload,
        &[
            "comment.body",
            "issue.body",
            "pull_request.body",
            "object_attributes.description",
            "resource.description",
            "body",
            "message",
        ],
    ) {
        normalized.insert("body".to_string(), Value::String(body));
    }
    if let Some(url) = first_str_path(
        &payload,
        &[
            "comment.html_url",
            "issue.html_url",
            "pull_request.html_url",
            "object_attributes.url",
            "resource.url",
            "url",
        ],
    ) {
        normalized.insert("url".to_string(), Value::String(url));
    }
    if let Some(number) = first_str_path(
        &payload,
        &[
            "issue.number",
            "pull_request.number",
            "object_attributes.iid",
            "resource.pullRequestId",
            "resource.id",
            "number",
        ],
    ) {
        normalized.insert("number".to_string(), Value::String(number));
    }
    if let Some(author) = first_str_path(
        &payload,
        &[
            "sender.login",
            "user.username",
            "issue.user.login",
            "pull_request.user.login",
            "resource.createdBy.displayName",
            "author",
        ],
    ) {
        normalized.insert("author".to_string(), Value::String(author.clone()));
        normalized.insert("sender".to_string(), Value::String(author));
    }
    if !labels.is_empty() {
        normalized.insert("labels".to_string(), Value::String(labels.join(", ")));
    }
    normalized.insert("payload".to_string(), payload.clone());

    WebhookEventContext {
        provider: provider.to_string(),
        event_type,
        delivery_id,
        normalized,
        raw_payload: payload,
        labels,
    }
}

impl WebhookEventContext {
    pub fn resolve_path(&self, path: &str) -> Option<String> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return None;
        }
        let norm_val = Value::Object(self.normalized.clone());
        if let Some(v) = value_at_path(&norm_val, trimmed) {
            return Some(value_to_string(v));
        }
        if let Some(v) = value_at_path(&self.raw_payload, trimmed) {
            return Some(value_to_string(v));
        }
        None
    }

    pub fn flat_variables(&self) -> HashMap<String, String> {
        let mut out = HashMap::new();
        for (k, v) in &self.normalized {
            if k == "payload" {
                continue;
            }
            let rendered = value_to_string(v);
            if !rendered.is_empty() {
                out.insert(format!("event.{}", k), rendered);
            }
        }
        out
    }
}

fn branch_pattern_matches(pattern: &str, branch: &str) -> bool {
    let p = pattern.trim();
    if p.is_empty() || p == "*" {
        return true;
    }
    if let Some(prefix) = p.strip_suffix('*') {
        branch.starts_with(prefix)
    } else if let Some(suffix) = p.strip_prefix('*') {
        branch.ends_with(suffix)
    } else {
        branch == p
    }
}

pub fn evaluate_event_filter(
    filter: &WebhookEventFilter,
    ctx: &WebhookEventContext,
) -> Result<(), String> {
    if !filter.event_types.is_empty() {
        let matched = filter
            .event_types
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .any(|expected| expected == "*" || expected.eq_ignore_ascii_case(&ctx.event_type));
        if !matched {
            return Err(format!(
                "Event type '{}' did not match allowed eventTypes [{}]",
                ctx.event_type,
                filter.event_types.join(", ")
            ));
        }
    }

    if !filter.actions.is_empty() {
        let actual_action = ctx.resolve_path("action").unwrap_or_default();
        let matched = filter
            .actions
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .any(|expected| expected == "*" || expected.eq_ignore_ascii_case(&actual_action));
        if !matched {
            return Err(format!(
                "Event action '{}' did not match allowed actions [{}]",
                actual_action,
                filter.actions.join(", ")
            ));
        }
    }

    if !filter.branches.is_empty() {
        let branch = ctx.resolve_path("branch").unwrap_or_default();
        let base_branch = ctx.resolve_path("base_branch").unwrap_or_default();
        let matched = filter
            .branches
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .any(|pat| {
                (!branch.is_empty() && branch_pattern_matches(pat, &branch))
                    || (!base_branch.is_empty() && branch_pattern_matches(pat, &base_branch))
            });
        if !matched {
            return Err(format!(
                "Branch '{}' (base '{}') did not match allowed branches [{}]",
                branch,
                base_branch,
                filter.branches.join(", ")
            ));
        }
    }

    if !filter.labels.is_empty() {
        let matched = filter
            .labels
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .any(|expected| {
                ctx.labels
                    .iter()
                    .any(|actual| actual.eq_ignore_ascii_case(expected))
            });
        if !matched {
            return Err(format!(
                "Labels [{}] did not match required labels [{}]",
                ctx.labels.join(", "),
                filter.labels.join(", ")
            ));
        }
    }

    for rule in &filter.rules {
        let path = rule.path.trim();
        let op = rule.operator.trim().to_ascii_lowercase();
        let actual = ctx.resolve_path(path);
        let expected = rule.value.as_deref().unwrap_or("");
        let passed = match op.as_str() {
            "exists" => actual.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
            "equals" => actual
                .as_deref()
                .map(|s| s == expected)
                .unwrap_or(false),
            "not_equals" => actual.as_deref().unwrap_or("") != expected,
            "contains" => actual
                .as_deref()
                .map(|s| s.contains(expected))
                .unwrap_or(false),
            "starts_with" => actual
                .as_deref()
                .map(|s| s.starts_with(expected))
                .unwrap_or(false),
            "in" => {
                let act = actual.as_deref().unwrap_or("");
                expected
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .any(|item| item == act)
            }
            _ => false,
        };
        if !passed {
            return Err(format!(
                "Rule '{} {} {}' failed (actual: '{}')",
                path,
                op,
                expected,
                actual.unwrap_or_default()
            ));
        }
    }

    Ok(())
}

/// Render `{{event.*}}` placeholders in `template`, returning `(rendered_text, missing_variables)`.
pub fn render_event_template(
    template: &str,
    ctx: &WebhookEventContext,
) -> (String, Vec<String>) {
    let mut out = String::with_capacity(template.len());
    let mut missing = Vec::new();
    let mut rest = template;

    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            out.push_str(&rest[start..]);
            return (out, missing);
        };
        let token = after_open[..end].trim();
        if let Some(event_path) = token.strip_prefix("event.") {
            match ctx.resolve_path(event_path) {
                Some(val) if !val.is_empty() => out.push_str(&val),
                _ => {
                    let var_name = format!("event.{}", event_path);
                    if !missing.contains(&var_name) {
                        missing.push(var_name);
                    }
                }
            }
        } else {
            // Preserve non-event placeholders (e.g. {{date}}, {{project}}) for standard rendering.
            out.push_str("{{");
            out.push_str(&after_open[..end]);
            out.push_str("}}");
        }
        rest = &after_open[end + 2..];
    }
    out.push_str(rest);
    (out, missing)
}

pub fn render_automation_prompt_with_event(
    template: &str,
    automation_name: &str,
    project_name: Option<&str>,
    now_utc: DateTime<Utc>,
    timezone: &str,
    event_ctx: Option<&WebhookEventContext>,
) -> (String, Vec<String>) {
    let base = automations::render_prompt_template(
        template,
        automation_name,
        project_name,
        now_utc,
        timezone,
    );
    match event_ctx {
        Some(ctx) => render_event_template(&base, ctx),
        None => (base, Vec::new()),
    }
}

// ---------------------------------------------------------------------------
// Secret Rotation, Delivery Logs & Test Webhook Preview
// ---------------------------------------------------------------------------

pub async fn rotate_automation_webhook_secret(
    db: &Db,
    secret_store: &SecretStore,
    automation_id: &str,
    custom_secret: Option<String>,
) -> Result<RotateWebhookSecretResult, String> {
    let existing = automations::get_automation(db, automation_id).await?;
    let secret = custom_secret
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(generate_webhook_secret);

    let (ciphertext, nonce) = secret_store.encrypt(&secret)?;
    let preview = format_secret_preview(&secret);
    let trigger_id = existing
        .webhook_trigger_id
        .clone()
        .unwrap_or_else(generate_webhook_trigger_id);
    let now = Utc::now();

    query(
        "UPDATE automations
         SET webhook_trigger_id = ?,
             webhook_secret_ciphertext = ?,
             webhook_secret_nonce = ?,
             webhook_secret_preview = ?,
             updated_at = ?
         WHERE id = ?",
    )
    .bind(&trigger_id)
    .bind(&ciphertext)
    .bind(&nonce)
    .bind(&preview)
    .bind(&now)
    .bind(automation_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let updated = automations::get_automation(db, automation_id).await?;
    Ok(RotateWebhookSecretResult {
        automation: updated,
        secret,
    })
}

pub async fn decrypt_automation_webhook_secret(
    db: &Db,
    secret_store: &SecretStore,
    automation_id: &str,
) -> Result<Option<String>, String> {
    let row: Option<(Option<Vec<u8>>, Option<Vec<u8>>)> = query_as(
        "SELECT webhook_secret_ciphertext, webhook_secret_nonce FROM automations WHERE id = ?",
    )
    .bind(automation_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?;

    let Some((Some(ct), Some(nonce))) = row else {
        return Ok(None);
    };
    let decrypted = secret_store.decrypt(&ct, &nonce)?;
    Ok(Some(decrypted.to_string()))
}

pub async fn list_webhook_deliveries(
    db: &Db,
    automation_id: &str,
    limit: Option<i64>,
) -> Result<Vec<WebhookDelivery>, String> {
    let clamped = limit.unwrap_or(50).clamp(1, 200);
    query_as::<_, WebhookDelivery>(
        "SELECT * FROM webhook_deliveries WHERE automation_id = ? ORDER BY received_at DESC LIMIT ?",
    )
    .bind(automation_id)
    .bind(clamped)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn get_webhook_delivery(db: &Db, id: &str) -> Result<WebhookDelivery, String> {
    query_as::<_, WebhookDelivery>("SELECT * FROM webhook_deliveries WHERE id = ?")
        .bind(id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Webhook delivery '{}' not found", id))
}

pub async fn test_automation_webhook(
    db: &Db,
    input: TestWebhookInput,
) -> Result<TestWebhookResult, String> {
    let existing = match input.automation_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(id) => Some(automations::get_automation(db, id).await?),
        None => None,
    };

    let provider = input
        .provider
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| existing.as_ref().map(|a| a.webhook_provider.as_str()))
        .unwrap_or(WEBHOOK_PROVIDER_GENERIC);
    let provider = normalize_webhook_provider(provider)?;

    let filter_raw = input
        .event_filter_json
        .as_deref()
        .or_else(|| existing.as_ref().map(|a| a.event_filter_json.as_str()))
        .unwrap_or("{}");
    let validated_filter = validate_event_filter_json(filter_raw)?;
    let filter: WebhookEventFilter =
        serde_json::from_str(&validated_filter).unwrap_or_default();

    let prompt_template = input
        .prompt_template
        .as_deref()
        .or_else(|| existing.as_ref().map(|a| a.prompt_template.as_str()))
        .unwrap_or("");
    let automation_name = input
        .automation_name
        .as_deref()
        .or_else(|| existing.as_ref().map(|a| a.name.as_str()))
        .unwrap_or("Preview Automation");
    let timezone = input
        .timezone
        .as_deref()
        .or_else(|| existing.as_ref().map(|a| a.timezone.as_str()))
        .unwrap_or("UTC");
    let project_id = input
        .project_id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| existing.as_ref().and_then(|a| a.project_id.clone()));

    let project: Option<Project> = match project_id.as_deref() {
        Some(pid) => query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
            .bind(pid)
            .fetch_optional(db)
            .await
            .ok()
            .flatten(),
        None => None,
    };
    let project_lifecycle_status = project.as_ref().map(|p| p.lifecycle_status.clone());
    let would_skip_paused_project = project_lifecycle_status
        .as_deref()
        .map(|s| s != PROJECT_LIFECYCLE_ACTIVE)
        .unwrap_or(false);

    let parsed_payload: Value = match serde_json::from_str(&input.payload_json) {
        Ok(v) => v,
        Err(err) => {
            return Ok(TestWebhookResult {
                valid_payload: false,
                detected_event_type: String::new(),
                matched_filter: false,
                filter_reason: Some(format!("Invalid JSON payload: {}", err)),
                project_lifecycle_status,
                would_skip_paused_project,
                rendered_prompt: String::new(),
                extracted_variables: HashMap::new(),
                missing_variables: Vec::new(),
                error: Some(format!("Invalid JSON payload: {}", err)),
            });
        }
    };

    let ctx = build_webhook_event_context(
        &provider,
        &input.headers,
        parsed_payload,
        input.event_type.as_deref(),
    );

    let (matched_filter, filter_reason) = match evaluate_event_filter(&filter, &ctx) {
        Ok(()) => (true, None),
        Err(reason) => (false, Some(reason)),
    };

    let (rendered_prompt, missing_variables) = render_automation_prompt_with_event(
        prompt_template,
        automation_name,
        project.as_ref().map(|p| p.name.as_str()),
        Utc::now(),
        timezone,
        Some(&ctx),
    );

    Ok(TestWebhookResult {
        valid_payload: true,
        detected_event_type: ctx.event_type.clone(),
        matched_filter,
        filter_reason,
        project_lifecycle_status,
        would_skip_paused_project,
        rendered_prompt,
        extracted_variables: ctx.flat_variables(),
        missing_variables,
        error: None,
    })
}

// ---------------------------------------------------------------------------
// Inbound Webhook Processing (`POST /api/webhooks/{trigger_id}`)
// ---------------------------------------------------------------------------

fn sanitize_headers_for_log(headers: &HashMap<String, String>) -> String {
    let mut safe = Map::new();
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        let redacted = lower.contains("token")
            || lower.contains("authorization")
            || lower.contains("secret")
            || lower.contains("cookie");
        let val = if redacted {
            "[REDACTED]".to_string()
        } else {
            v.clone()
        };
        safe.insert(lower, Value::String(val));
    }
    serde_json::to_string(&Value::Object(safe)).unwrap_or_else(|_| "{}".to_string())
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let truncated: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{}…", truncated)
}

#[allow(clippy::too_many_arguments)]
async fn insert_webhook_delivery(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    automation_id: &str,
    trigger_id: &str,
    delivery_id: Option<&str>,
    event_type: Option<&str>,
    provider: &str,
    status: &str,
    http_status: u16,
    reason: Option<&str>,
    headers_json: &str,
    payload_preview: &str,
    resolved_prompt: Option<&str>,
    automation_run_id: Option<&str>,
    session_id: Option<&str>,
    queued_task_id: Option<&str>,
    teamwork_run_id: Option<&str>,
) -> Result<WebhookDelivery, String> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query(
        "INSERT INTO webhook_deliveries (
            id, automation_id, trigger_id, delivery_id, event_type, provider,
            status, http_status, reason, request_headers_json, payload_preview,
            resolved_prompt, automation_run_id, session_id, queued_task_id,
            teamwork_run_id, received_at, processed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(automation_id)
    .bind(trigger_id)
    .bind(delivery_id)
    .bind(event_type)
    .bind(provider)
    .bind(status)
    .bind(http_status as i64)
    .bind(reason)
    .bind(headers_json)
    .bind(payload_preview)
    .bind(resolved_prompt)
    .bind(automation_run_id)
    .bind(session_id)
    .bind(queued_task_id)
    .bind(teamwork_run_id)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let delivery = get_webhook_delivery(db, &id).await?;
    if let Some(s) = sink {
        if let Ok(val) = serde_json::to_value(&delivery) {
            s.emit(EVENT_WEBHOOK_DELIVERY_RECEIVED, val);
        }
    }
    Ok(delivery)
}

async fn emit_webhook_failure_notification(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    automation: &Automation,
    delivery_record_id: &str,
    status: &str,
    reason: &str,
) {
    if !automation.notify_on_failure {
        return;
    }
    let _ = notifications::create_notification(
        db,
        sink,
        CreateNotificationInput {
            project_id: automation.project_id.clone(),
            session_id: None,
            kind: Some(NOTIFICATION_KIND_WEBHOOK_FAILURE.to_string()),
            urgency: Some(NOTIFICATION_URGENCY_INFO.to_string()),
            title: format!("Webhook failed: {}", automation.name),
            body: Some(reason.to_string()),
            action_payload_json: Some(
                json!({
                    "automationId": automation.id,
                    "deliveryRecordId": delivery_record_id,
                    "status": status,
                })
                .to_string(),
            ),
        },
    )
    .await;
}

pub async fn process_inbound_webhook(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    rate_limiter: &WebhookRateLimiter,
    trigger_id: &str,
    headers: HashMap<String, String>,
    raw_body: &[u8],
) -> InboundWebhookOutcome {
    let automation = match automations::get_automation_by_webhook_trigger_id(&db, trigger_id).await {
        Ok(Some(a)) => a,
        Ok(None) => {
            return InboundWebhookOutcome {
                http_status: 404,
                status: "not_found".to_string(),
                delivery_record_id: None,
                automation_id: None,
                automation_run_id: None,
                session_id: None,
                queued_task_id: None,
                teamwork_run_id: None,
                reason: Some(format!("Webhook trigger '{}' not found", trigger_id)),
            };
        }
        Err(err) => {
            return InboundWebhookOutcome {
                http_status: 500,
                status: DELIVERY_STATUS_FAILED.to_string(),
                delivery_record_id: None,
                automation_id: None,
                automation_run_id: None,
                session_id: None,
                queued_task_id: None,
                teamwork_run_id: None,
                reason: Some(err),
            };
        }
    };

    if automation.trigger_type != TRIGGER_TYPE_WEBHOOK
        && automation.trigger_type != TRIGGER_TYPE_SOURCE_CONTROL_EVENT
    {
        return InboundWebhookOutcome {
            http_status: 404,
            status: "not_found".to_string(),
            delivery_record_id: None,
            automation_id: Some(automation.id),
            automation_run_id: None,
            session_id: None,
            queued_task_id: None,
            teamwork_run_id: None,
            reason: Some("Automation is not configured for webhook triggers".to_string()),
        };
    }

    let headers_json = sanitize_headers_for_log(&headers);
    let body_text = String::from_utf8_lossy(raw_body);
    let payload_preview = truncate_chars(&body_text, MAX_PAYLOAD_PREVIEW_CHARS);

    // 1. Strict HMAC / token signature verification
    let secret = match decrypt_automation_webhook_secret(
        &db,
        &acp_manager.secret_store,
        &automation.id,
    )
    .await
    {
        Ok(Some(s)) => s,
        Ok(None) => {
            let reason = "Webhook signing secret is not configured".to_string();
            let rec = insert_webhook_delivery(
                &db,
                sink.as_ref(),
                &automation.id,
                trigger_id,
                header_ci(&headers, "x-github-delivery")
                    .or_else(|| header_ci(&headers, "x-gitlab-event-uuid"))
                    .or_else(|| header_ci(&headers, "x-helix-delivery")),
                header_ci(&headers, "x-github-event")
                    .or_else(|| header_ci(&headers, "x-gitlab-event"))
                    .or_else(|| header_ci(&headers, "x-helix-event")),
                &automation.webhook_provider,
                DELIVERY_STATUS_REJECTED_SIGNATURE,
                401,
                Some(&reason),
                &headers_json,
                &payload_preview,
                None,
                None,
                None,
                None,
                None,
            )
            .await
            .ok();
            if let Some(ref d) = rec {
                emit_webhook_failure_notification(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &d.id,
                    DELIVERY_STATUS_REJECTED_SIGNATURE,
                    &reason,
                )
                .await;
            }
            return InboundWebhookOutcome {
                http_status: 401,
                status: DELIVERY_STATUS_REJECTED_SIGNATURE.to_string(),
                delivery_record_id: rec.map(|d| d.id),
                automation_id: Some(automation.id),
                automation_run_id: None,
                session_id: None,
                queued_task_id: None,
                teamwork_run_id: None,
                reason: Some(reason),
            };
        }
        Err(err) => {
            let reason = format!("Failed to decrypt webhook signing secret: {}", err);
            let rec = insert_webhook_delivery(
                &db,
                sink.as_ref(),
                &automation.id,
                trigger_id,
                None,
                None,
                &automation.webhook_provider,
                DELIVERY_STATUS_FAILED,
                500,
                Some(&reason),
                &headers_json,
                &payload_preview,
                None,
                None,
                None,
                None,
                None,
            )
            .await
            .ok();
            if let Some(ref d) = rec {
                emit_webhook_failure_notification(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &d.id,
                    DELIVERY_STATUS_FAILED,
                    &reason,
                )
                .await;
            }
            return InboundWebhookOutcome {
                http_status: 500,
                status: DELIVERY_STATUS_FAILED.to_string(),
                delivery_record_id: rec.map(|d| d.id),
                automation_id: Some(automation.id),
                automation_run_id: None,
                session_id: None,
                queued_task_id: None,
                teamwork_run_id: None,
                reason: Some(reason),
            };
        }
    };

    if let Err(sig_err) = verify_webhook_signature(&secret, &headers, raw_body) {
        let rec = insert_webhook_delivery(
            &db,
            sink.as_ref(),
            &automation.id,
            trigger_id,
            header_ci(&headers, "x-github-delivery")
                .or_else(|| header_ci(&headers, "x-gitlab-event-uuid"))
                .or_else(|| header_ci(&headers, "x-helix-delivery")),
            header_ci(&headers, "x-github-event")
                .or_else(|| header_ci(&headers, "x-gitlab-event"))
                .or_else(|| header_ci(&headers, "x-helix-event")),
            &automation.webhook_provider,
            DELIVERY_STATUS_REJECTED_SIGNATURE,
            401,
            Some(&sig_err),
            &headers_json,
            &payload_preview,
            None,
            None,
            None,
            None,
            None,
        )
        .await
        .ok();
        if let Some(ref d) = rec {
            emit_webhook_failure_notification(
                &db,
                sink.as_ref(),
                &automation,
                &d.id,
                DELIVERY_STATUS_REJECTED_SIGNATURE,
                &sig_err,
            )
            .await;
        }
        return InboundWebhookOutcome {
            http_status: 401,
            status: DELIVERY_STATUS_REJECTED_SIGNATURE.to_string(),
            delivery_record_id: rec.map(|d| d.id),
            automation_id: Some(automation.id),
            automation_run_id: None,
            session_id: None,
            queued_task_id: None,
            teamwork_run_id: None,
            reason: Some(sig_err),
        };
    }

    // 2. Per-automation rate limiting
    if !rate_limiter.check_and_record(&automation.id, automation.rate_limit_per_minute) {
        let reason = format!(
            "Rate limit exceeded (max {} deliveries/minute)",
            automation.rate_limit_per_minute
        );
        let rec = insert_webhook_delivery(
            &db,
            sink.as_ref(),
            &automation.id,
            trigger_id,
            header_ci(&headers, "x-github-delivery")
                .or_else(|| header_ci(&headers, "x-gitlab-event-uuid"))
                .or_else(|| header_ci(&headers, "x-helix-delivery")),
            header_ci(&headers, "x-github-event")
                .or_else(|| header_ci(&headers, "x-gitlab-event"))
                .or_else(|| header_ci(&headers, "x-helix-event")),
            &automation.webhook_provider,
            DELIVERY_STATUS_REJECTED_RATE_LIMITED,
            429,
            Some(&reason),
            &headers_json,
            &payload_preview,
            None,
            None,
            None,
            None,
            None,
        )
        .await
        .ok();
        if let Some(ref d) = rec {
            emit_webhook_failure_notification(
                &db,
                sink.as_ref(),
                &automation,
                &d.id,
                DELIVERY_STATUS_REJECTED_RATE_LIMITED,
                &reason,
            )
            .await;
        }
        return InboundWebhookOutcome {
            http_status: 429,
            status: DELIVERY_STATUS_REJECTED_RATE_LIMITED.to_string(),
            delivery_record_id: rec.map(|d| d.id),
            automation_id: Some(automation.id),
            automation_run_id: None,
            session_id: None,
            queued_task_id: None,
            teamwork_run_id: None,
            reason: Some(reason),
        };
    }

    // 3. Parse JSON payload
    let payload: Value = match serde_json::from_slice(raw_body) {
        Ok(v) => v,
        Err(err) => {
            let reason = format!("Invalid JSON webhook payload: {}", err);
            let rec = insert_webhook_delivery(
                &db,
                sink.as_ref(),
                &automation.id,
                trigger_id,
                header_ci(&headers, "x-github-delivery")
                    .or_else(|| header_ci(&headers, "x-gitlab-event-uuid"))
                    .or_else(|| header_ci(&headers, "x-helix-delivery")),
                header_ci(&headers, "x-github-event")
                    .or_else(|| header_ci(&headers, "x-gitlab-event"))
                    .or_else(|| header_ci(&headers, "x-helix-event")),
                &automation.webhook_provider,
                DELIVERY_STATUS_REJECTED_PAYLOAD,
                400,
                Some(&reason),
                &headers_json,
                &payload_preview,
                None,
                None,
                None,
                None,
                None,
            )
            .await
            .ok();
            if let Some(ref d) = rec {
                emit_webhook_failure_notification(
                    &db,
                    sink.as_ref(),
                    &automation,
                    &d.id,
                    DELIVERY_STATUS_REJECTED_PAYLOAD,
                    &reason,
                )
                .await;
            }
            return InboundWebhookOutcome {
                http_status: 400,
                status: DELIVERY_STATUS_REJECTED_PAYLOAD.to_string(),
                delivery_record_id: rec.map(|d| d.id),
                automation_id: Some(automation.id),
                automation_run_id: None,
                session_id: None,
                queued_task_id: None,
                teamwork_run_id: None,
                reason: Some(reason),
            };
        }
    };

    let ctx = build_webhook_event_context(&automation.webhook_provider, &headers, payload, None);

    // 4. Delivery ID deduplication (ignores previously rejected signature/rate-limit attempts)
    if let Some(ref ext_delivery_id) = ctx.delivery_id {
        let already_seen: i64 = query_scalar(
            "SELECT COUNT(1) FROM webhook_deliveries
             WHERE automation_id = ?
               AND delivery_id = ?
               AND status NOT IN (?, ?, ?)",
        )
        .bind(&automation.id)
        .bind(ext_delivery_id)
        .bind(DELIVERY_STATUS_REJECTED_SIGNATURE)
        .bind(DELIVERY_STATUS_REJECTED_RATE_LIMITED)
        .bind(DELIVERY_STATUS_DUPLICATE)
        .fetch_one(&db)
        .await
        .unwrap_or(0);

        if already_seen > 0 {
            let reason = format!("Duplicate webhook delivery '{}'", ext_delivery_id);
            let rec = insert_webhook_delivery(
                &db,
                sink.as_ref(),
                &automation.id,
                trigger_id,
                Some(ext_delivery_id),
                Some(&ctx.event_type),
                &automation.webhook_provider,
                DELIVERY_STATUS_DUPLICATE,
                200,
                Some(&reason),
                &headers_json,
                &payload_preview,
                None,
                None,
                None,
                None,
                None,
            )
            .await
            .ok();
            return InboundWebhookOutcome {
                http_status: 200,
                status: DELIVERY_STATUS_DUPLICATE.to_string(),
                delivery_record_id: rec.map(|d| d.id),
                automation_id: Some(automation.id),
                automation_run_id: None,
                session_id: None,
                queued_task_id: None,
                teamwork_run_id: None,
                reason: Some(reason),
            };
        }
    }

    // 5. Automation enabled check
    if !automation.enabled {
        let reason = "Automation is disabled".to_string();
        let rec = insert_webhook_delivery(
            &db,
            sink.as_ref(),
            &automation.id,
            trigger_id,
            ctx.delivery_id.as_deref(),
            Some(&ctx.event_type),
            &automation.webhook_provider,
            DELIVERY_STATUS_SKIPPED_DISABLED,
            200,
            Some(&reason),
            &headers_json,
            &payload_preview,
            None,
            None,
            None,
            None,
            None,
        )
        .await
        .ok();
        return InboundWebhookOutcome {
            http_status: 200,
            status: DELIVERY_STATUS_SKIPPED_DISABLED.to_string(),
            delivery_record_id: rec.map(|d| d.id),
            automation_id: Some(automation.id),
            automation_run_id: None,
            session_id: None,
            queued_task_id: None,
            teamwork_run_id: None,
            reason: Some(reason),
        };
    }

    // 6. Project lifecycle gating (paused / archived -> skipped_project_paused)
    if let Some(ref pid) = automation.project_id {
        let lifecycle: Option<String> =
            query_scalar("SELECT lifecycle_status FROM projects WHERE id = ?")
                .bind(pid)
                .fetch_optional(&db)
                .await
                .ok()
                .flatten();
        if let Some(status_str) = lifecycle {
            if status_str != PROJECT_LIFECYCLE_ACTIVE {
                let reason = format!(
                    "Skipped webhook because target project is {}",
                    status_str
                );
                let rec = insert_webhook_delivery(
                    &db,
                    sink.as_ref(),
                    &automation.id,
                    trigger_id,
                    ctx.delivery_id.as_deref(),
                    Some(&ctx.event_type),
                    &automation.webhook_provider,
                    DELIVERY_STATUS_SKIPPED_PROJECT_PAUSED,
                    200,
                    Some(&reason),
                    &headers_json,
                    &payload_preview,
                    None,
                    None,
                    None,
                    None,
                    None,
                )
                .await
                .ok();
                return InboundWebhookOutcome {
                    http_status: 200,
                    status: DELIVERY_STATUS_SKIPPED_PROJECT_PAUSED.to_string(),
                    delivery_record_id: rec.map(|d| d.id),
                    automation_id: Some(automation.id),
                    automation_run_id: None,
                    session_id: None,
                    queued_task_id: None,
                    teamwork_run_id: None,
                    reason: Some(reason),
                };
            }
        }
    }

    // 7. Payload filter evaluation
    let filter: WebhookEventFilter =
        serde_json::from_str(&automation.event_filter_json).unwrap_or_default();
    if let Err(filter_reason) = evaluate_event_filter(&filter, &ctx) {
        let rec = insert_webhook_delivery(
            &db,
            sink.as_ref(),
            &automation.id,
            trigger_id,
            ctx.delivery_id.as_deref(),
            Some(&ctx.event_type),
            &automation.webhook_provider,
            DELIVERY_STATUS_FILTERED,
            200,
            Some(&filter_reason),
            &headers_json,
            &payload_preview,
            None,
            None,
            None,
            None,
            None,
        )
        .await
        .ok();
        return InboundWebhookOutcome {
            http_status: 200,
            status: DELIVERY_STATUS_FILTERED.to_string(),
            delivery_record_id: rec.map(|d| d.id),
            automation_id: Some(automation.id),
            automation_run_id: None,
            session_id: None,
            queued_task_id: None,
            teamwork_run_id: None,
            reason: Some(filter_reason),
        };
    }

    // 8. Insert accepted delivery record first so run can reference it, then dispatch
    let delivery_rec = match insert_webhook_delivery(
        &db,
        sink.as_ref(),
        &automation.id,
        trigger_id,
        ctx.delivery_id.as_deref(),
        Some(&ctx.event_type),
        &automation.webhook_provider,
        DELIVERY_STATUS_ACCEPTED,
        202,
        None,
        &headers_json,
        &payload_preview,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    {
        Ok(d) => d,
        Err(err) => {
            return InboundWebhookOutcome {
                http_status: 500,
                status: DELIVERY_STATUS_FAILED.to_string(),
                delivery_record_id: None,
                automation_id: Some(automation.id),
                automation_run_id: None,
                session_id: None,
                queued_task_id: None,
                teamwork_run_id: None,
                reason: Some(err),
            };
        }
    };

    let run_trigger = if automation.trigger_type == TRIGGER_TYPE_SOURCE_CONTROL_EVENT {
        automations::RUN_TRIGGER_SOURCE_CONTROL_EVENT
    } else {
        automations::RUN_TRIGGER_WEBHOOK
    };

    match automations::spawn_automation_execution_with_context(
        db.clone(),
        acp_manager,
        sink.clone(),
        automation.clone(),
        run_trigger,
        Some(ctx),
        Some(delivery_rec.id.clone()),
    )
    .await
    {
        Ok(run) => {
            let _ = query(
                "UPDATE webhook_deliveries
                 SET resolved_prompt = ?,
                     automation_run_id = ?,
                     session_id = COALESCE(?, session_id),
                     queued_task_id = COALESCE(?, queued_task_id),
                     teamwork_run_id = COALESCE(?, teamwork_run_id),
                     processed_at = ?
                 WHERE id = ?",
            )
            .bind(&run.resolved_prompt)
            .bind(&run.id)
            .bind(&run.session_id)
            .bind(&run.queued_task_id)
            .bind(&run.teamwork_run_id)
            .bind(Utc::now())
            .bind(&delivery_rec.id)
            .execute(&db)
            .await;

            if let Some(ref s) = sink {
                if let Ok(updated_delivery) = get_webhook_delivery(&db, &delivery_rec.id).await {
                    if let Ok(val) = serde_json::to_value(&updated_delivery) {
                        s.emit(EVENT_WEBHOOK_DELIVERY_RECEIVED, val);
                    }
                }
            }

            InboundWebhookOutcome {
                http_status: 202,
                status: DELIVERY_STATUS_ACCEPTED.to_string(),
                delivery_record_id: Some(delivery_rec.id),
                automation_id: Some(automation.id),
                automation_run_id: Some(run.id),
                session_id: run.session_id,
                queued_task_id: run.queued_task_id,
                teamwork_run_id: run.teamwork_run_id,
                reason: None,
            }
        }
        Err(err) => {
            let _ = query(
                "UPDATE webhook_deliveries SET status = ?, http_status = 500, reason = ?, processed_at = ? WHERE id = ?",
            )
            .bind(DELIVERY_STATUS_FAILED)
            .bind(&err)
            .bind(Utc::now())
            .bind(&delivery_rec.id)
            .execute(&db)
            .await;

            emit_webhook_failure_notification(
                &db,
                sink.as_ref(),
                &automation,
                &delivery_rec.id,
                DELIVERY_STATUS_FAILED,
                &err,
            )
            .await;

            InboundWebhookOutcome {
                http_status: 500,
                status: DELIVERY_STATUS_FAILED.to_string(),
                delivery_record_id: Some(delivery_rec.id),
                automation_id: Some(automation.id),
                automation_run_id: None,
                session_id: None,
                queued_task_id: None,
                teamwork_run_id: None,
                reason: Some(err),
            }
        }
    }
}
