use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sqlx::{query, query_as, query_scalar};
use url::{Host, Url};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::db::Db;
use crate::events::EventSink;
use crate::secrets::SecretStore;
use crate::service::{self, AcpSessionManager};
use crate::teamwork::TeamworkRun;
use crate::webhooks::{
    build_webhook_event_context, compute_hmac_sha256, compute_hmac_sha256_hex, constant_time_eq,
    evaluate_event_filter, extract_delivery_id, generate_webhook_secret,
    validate_event_filter_json, WebhookEventFilter, WEBHOOK_PROVIDER_GENERIC,
};

use super::compiler::start_workflow_run_detailed;
use super::schema::{StartWorkflowRunInput, WorkflowDefinition, WorkflowInputType};
use super::store::get_workflow;
use super::template::validate_and_resolve_inputs;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

pub const WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256: &str = "hmac_sha256";
pub const WORKFLOW_WEBHOOK_AUTH_BEARER: &str = "bearer";
pub const WORKFLOW_WEBHOOK_AUTH_EITHER: &str = "either";

pub const DEFAULT_REPLAY_WINDOW_SECONDS: i64 = 300;
pub const MAX_REPLAY_WINDOW_SECONDS: i64 = 86_400;

pub const DEFAULT_OUTBOUND_MAX_RETRIES: i64 = 3;
pub const MAX_OUTBOUND_RETRIES: i64 = 10;
pub const DEFAULT_OUTBOUND_RETRY_BASE_DELAY_MS: u64 = 500;

pub const WORKFLOW_DELIVERY_STATUS_PROCESSING: &str = "processing";
pub const WORKFLOW_DELIVERY_STATUS_ACCEPTED: &str = "accepted";
pub const WORKFLOW_DELIVERY_STATUS_DUPLICATE: &str = "duplicate";
pub const WORKFLOW_DELIVERY_STATUS_FILTERED: &str = "filtered";
pub const WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH: &str = "rejected_auth";
pub const WORKFLOW_DELIVERY_STATUS_REJECTED_RATE_LIMITED: &str = "rejected_rate_limited";
pub const WORKFLOW_DELIVERY_STATUS_REJECTED_REPLAY: &str = "rejected_replay";
pub const WORKFLOW_DELIVERY_STATUS_REJECTED_PAYLOAD: &str = "rejected_payload";
pub const WORKFLOW_DELIVERY_STATUS_REJECTED_INPUTS: &str = "rejected_inputs";
pub const WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS: &str = "rejected_bindings";
pub const WORKFLOW_DELIVERY_STATUS_FAILED: &str = "failed";

pub const SIGNATURE_STATUS_VALID_HMAC: &str = "valid_hmac";
pub const SIGNATURE_STATUS_VALID_BEARER: &str = "valid_bearer";
pub const SIGNATURE_STATUS_INVALID: &str = "invalid";
pub const SIGNATURE_STATUS_MISSING: &str = "missing";
pub const SIGNATURE_STATUS_EXPIRED_TIMESTAMP: &str = "expired_timestamp";
pub const SIGNATURE_STATUS_REPLAYED: &str = "replayed";

pub const WORKFLOW_EVENT_RUN_STARTED: &str = "workflow.run.started";
pub const WORKFLOW_EVENT_GATE_AWAITING: &str = "workflow.gate.awaiting";
pub const WORKFLOW_EVENT_GATE_RESOLVED: &str = "workflow.gate.resolved";
pub const WORKFLOW_EVENT_RUN_COMPLETED: &str = "workflow.run.completed";
pub const WORKFLOW_EVENT_RUN_FAILED: &str = "workflow.run.failed";

pub const ALL_WORKFLOW_OUTBOUND_EVENTS: &[&str] = &[
    WORKFLOW_EVENT_RUN_STARTED,
    WORKFLOW_EVENT_GATE_AWAITING,
    WORKFLOW_EVENT_GATE_RESOLVED,
    WORKFLOW_EVENT_RUN_COMPLETED,
    WORKFLOW_EVENT_RUN_FAILED,
];

pub const OUTBOUND_DELIVERY_STATUS_PENDING: &str = "pending";
pub const OUTBOUND_DELIVERY_STATUS_DELIVERED: &str = "delivered";
pub const OUTBOUND_DELIVERY_STATUS_FAILED: &str = "failed";

const AUTO_INBOUND_SECRET_PREFIX: &str = "wf-webhook-";
const AUTO_OUTBOUND_SECRET_PREFIX: &str = "wf-outbound-";
const MAX_STORED_PAYLOAD_BYTES: usize = 512 * 1024;
pub const MAX_UNAUTHENTICATED_PAYLOAD_BYTES: usize = 4 * 1024;
pub const DEFAULT_WORKFLOW_WEBHOOK_RATE_LIMIT_PER_MINUTE: i64 =
    crate::webhooks::DEFAULT_RATE_LIMIT_PER_MINUTE;
const OUTBOUND_CONNECT_TIMEOUT_SECS: u64 = 5;
const OUTBOUND_REQUEST_TIMEOUT_SECS: u64 = 15;

static OUTBOUND_RETRY_BASE_DELAY_MS: AtomicU64 =
    AtomicU64::new(DEFAULT_OUTBOUND_RETRY_BASE_DELAY_MS);

/// Overrides the default exponential-backoff base delay (in milliseconds) for outbound webhook
/// delivery retries. Primarily useful for fast deterministic integration tests.
pub fn set_outbound_retry_base_delay_ms(delay_ms: u64) {
    OUTBOUND_RETRY_BASE_DELAY_MS.store(delay_ms, Ordering::Relaxed);
}

pub fn outbound_retry_base_delay() -> Duration {
    Duration::from_millis(OUTBOUND_RETRY_BASE_DELAY_MS.load(Ordering::Relaxed))
}

// ---------------------------------------------------------------------------
// Data Models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowWebhookEndpoint {
    pub id: String,
    pub project_id: Option<String>,
    pub workflow_id: String,
    pub workflow_slug: String,
    pub enabled: bool,
    pub auth_mode: String,
    pub secret_ref: Option<String>,
    pub replay_window_seconds: i64,
    pub input_mapping_json: String,
    pub filter_rules_json: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowWebhookDelivery {
    pub id: String,
    pub endpoint_id: String,
    pub workflow_slug: String,
    pub delivery_id: Option<String>,
    pub status: String,
    pub signature_status: String,
    pub request_headers_json: String,
    pub payload_json: String,
    pub mapped_inputs_json: Option<String>,
    pub run_id: Option<String>,
    pub session_id: Option<String>,
    pub error_message: Option<String>,
    pub replayed_from_id: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowOutboundWebhook {
    pub id: String,
    pub project_id: Option<String>,
    pub name: String,
    pub url: String,
    pub secret_ref: Option<String>,
    pub events_json: String,
    pub enabled: bool,
    pub max_retries: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowOutboundDelivery {
    pub id: String,
    pub webhook_id: String,
    pub event_type: String,
    pub run_id: String,
    pub task_id: Option<String>,
    pub payload_json: String,
    pub status: String,
    pub attempt_count: i64,
    pub last_http_status: Option<i64>,
    pub last_error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub completed_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkflowWebhookEndpointInput {
    #[serde(default)]
    pub project_id: Option<String>,
    pub workflow_id: String,
    #[serde(default)]
    pub workflow_slug: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub auth_mode: Option<String>,
    #[serde(default)]
    pub secret_ref: Option<String>,
    #[serde(default)]
    pub custom_secret: Option<String>,
    #[serde(default)]
    pub replay_window_seconds: Option<i64>,
    #[serde(default)]
    pub input_mapping: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub input_mapping_json: Option<String>,
    #[serde(default)]
    pub filter_rules: Option<WebhookEventFilter>,
    #[serde(default)]
    pub filter_rules_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkflowWebhookEndpointResult {
    pub endpoint: WorkflowWebhookEndpoint,
    /// Returned once on creation when Helix generated or stored a new secret in `SecretStore`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signing_secret: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateWorkflowWebhookEndpointInput {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub auth_mode: Option<String>,
    #[serde(default)]
    pub secret_ref: Option<String>,
    #[serde(default)]
    pub replay_window_seconds: Option<i64>,
    #[serde(default)]
    pub input_mapping: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub input_mapping_json: Option<String>,
    #[serde(default)]
    pub filter_rules: Option<WebhookEventFilter>,
    #[serde(default)]
    pub filter_rules_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotateWorkflowWebhookSecretResult {
    pub endpoint: WorkflowWebhookEndpoint,
    pub signing_secret: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkflowOutboundWebhookInput {
    #[serde(default)]
    pub project_id: Option<String>,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub secret_ref: Option<String>,
    #[serde(default)]
    pub custom_secret: Option<String>,
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub max_retries: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorkflowOutboundWebhookResult {
    pub webhook: WorkflowOutboundWebhook,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signing_secret: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateWorkflowOutboundWebhookInput {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub secret_ref: Option<String>,
    #[serde(default)]
    pub events: Option<Vec<String>>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub max_retries: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotateWorkflowOutboundSecretResult {
    pub webhook: WorkflowOutboundWebhook,
    pub signing_secret: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboundWorkflowWebhookOutcome {
    pub http_status: u16,
    pub status: String,
    pub signature_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_record_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<String>,
    pub workflow_slug: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mapped_inputs: Option<BTreeMap<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replayed_from_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Structured error code for non-retryable rejections (e.g. `BINDING_UNRESOLVED`
    /// on HTTP 422 with delivery status `rejected_bindings`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// Structured per-actor binding failure details when `code` is `BINDING_UNRESOLVED`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Vec<super::binding_policy::WorkflowLaunchErrorDetail>>,
    /// Binding audit report included on accepted/fallback responses (decision 10).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_report: Vec<super::bindings::BindingReportEntry>,
    /// Binding warnings included on accepted/fallback responses (decision 10).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binding_warnings: Vec<super::bindings::BindingWarning>,
    #[serde(default)]
    pub duplicate: bool,
}

// ---------------------------------------------------------------------------
// Normalization & Validation Helpers
// ---------------------------------------------------------------------------

pub fn normalize_workflow_webhook_auth_mode(raw: &str) -> Result<String, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "hmac_sha256" | "hmac-sha256" | "hmac" => {
            Ok(WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256.to_string())
        }
        "bearer" | "secret" => Ok(WORKFLOW_WEBHOOK_AUTH_BEARER.to_string()),
        "either" | "any" => Ok(WORKFLOW_WEBHOOK_AUTH_EITHER.to_string()),
        other => Err(format!(
            "Invalid workflow webhook authMode '{}'. Expected 'hmac_sha256', 'bearer', or 'either'.",
            other
        )),
    }
}

pub fn normalize_replay_window_seconds(raw: Option<i64>) -> Result<i64, String> {
    let val = raw.unwrap_or(DEFAULT_REPLAY_WINDOW_SECONDS);
    if !(1..=MAX_REPLAY_WINDOW_SECONDS).contains(&val) {
        return Err(format!(
            "replayWindowSeconds must be between 1 and {} (got {})",
            MAX_REPLAY_WINDOW_SECONDS, val
        ));
    }
    Ok(val)
}

pub fn normalize_outbound_max_retries(raw: Option<i64>) -> i64 {
    raw.unwrap_or(DEFAULT_OUTBOUND_MAX_RETRIES)
        .clamp(0, MAX_OUTBOUND_RETRIES)
}

/// Returns `true` when `ip` is in a range that outbound workflow webhooks must never target:
/// link-local (including cloud metadata endpoints), multicast, reserved, unspecified, the
/// IPv4-mapped/compatible forms of those, and AWS IPv6 metadata (`fd00:ec2::/32`).
///
/// Loopback (`127.0.0.0/8`, `::1`), RFC1918 private networks, and IPv6 ULA (`fc00::/7`) are
/// intentionally allowed so local QA and local workflow receivers keep working.
pub fn is_denied_outbound_webhook_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_denied_outbound_webhook_ipv4(v4),
        IpAddr::V6(v6) => is_denied_outbound_webhook_ipv6(v6),
    }
}

fn is_denied_outbound_webhook_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    // 0.0.0.0/8 unspecified ("this network")
    a == 0
        // 169.254.0.0/16 link-local, including cloud metadata 169.254.169.254
        || (a == 169 && b == 254)
        // 224.0.0.0/4 multicast
        || (a & 0xf0) == 0xe0
        // 240.0.0.0/4 reserved (includes 255.255.255.255 limited broadcast)
        || (a & 0xf0) == 0xf0
}

fn is_denied_outbound_webhook_ipv6(ip: Ipv6Addr) -> bool {
    let segments = ip.segments();
    // `::` unspecified
    if segments == [0; 8] {
        return true;
    }
    // IPv4-mapped (`::ffff:a.b.c.d`) and IPv4-compatible (`::a.b.c.d`) forms inherit the
    // embedded IPv4 restrictions; `::1` loopback is allowed.
    let embedded = if segments[..5].iter().all(|s| *s == 0) && segments[5] == 0xffff {
        Some(Ipv4Addr::from(
            ((segments[6] as u32) << 16) | segments[7] as u32,
        ))
    } else if segments[..6].iter().all(|s| *s == 0) && !(segments[6] == 0 && segments[7] <= 1) {
        Some(Ipv4Addr::from(
            ((segments[6] as u32) << 16) | segments[7] as u32,
        ))
    } else {
        None
    };
    if let Some(v4) = embedded {
        return is_denied_outbound_webhook_ipv4(v4);
    }
    let first = segments[0];
    // fe80::/10 link-local
    (first & 0xffc0) == 0xfe80
        // ff00::/8 multicast
        || (first & 0xff00) == 0xff00
        // AWS IPv6 metadata endpoint prefix fd00:ec2::/32
        || (segments[0] == 0xfd00 && segments[1] == 0x0ec2)
}

fn denied_outbound_webhook_ip_message(host: &str, ip: &str) -> String {
    format!(
        "Outbound webhook host '{}' targets denied IP address {} (link-local, metadata, multicast, reserved, or unspecified range)",
        host, ip
    )
}

fn denied_outbound_webhook_literal_message(host: &str) -> String {
    format!(
        "Outbound webhook URL host '{}' is in a denied link-local, metadata, multicast, reserved, or unspecified IP range",
        host
    )
}

/// Validates a list of resolved addresses for an outbound webhook host, rejecting any address
/// in a denied link-local/metadata/multicast/reserved/unspecified range.
pub fn validate_outbound_webhook_resolved_ips(
    host: &str,
    resolved_ips: &[IpAddr],
) -> Result<(), String> {
    for ip in resolved_ips {
        if is_denied_outbound_webhook_ip(*ip) {
            return Err(denied_outbound_webhook_ip_message(host, &ip.to_string()));
        }
    }
    Ok(())
}

pub fn validate_outbound_webhook_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Outbound webhook URL cannot be empty".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid outbound webhook URL: {}", e))?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.has_host() {
        return Err(
            "Outbound webhook URL must use http:// or https:// with a valid host".to_string(),
        );
    }
    match parsed.host() {
        Some(Host::Ipv4(ip)) => {
            if is_denied_outbound_webhook_ip(IpAddr::V4(ip)) {
                return Err(denied_outbound_webhook_literal_message(&ip.to_string()));
            }
        }
        Some(Host::Ipv6(ip)) => {
            if is_denied_outbound_webhook_ip(IpAddr::V6(ip)) {
                return Err(denied_outbound_webhook_literal_message(&ip.to_string()));
            }
        }
        Some(Host::Domain(domain)) => {
            // Defensive: catch IP literals that `Url` kept as a domain (e.g. trailing dot).
            if let Ok(ip) = domain.trim_end_matches('.').parse::<IpAddr>() {
                if is_denied_outbound_webhook_ip(ip) {
                    return Err(denied_outbound_webhook_literal_message(domain));
                }
            }
        }
        None => {}
    }
    Ok(trimmed.to_string())
}

/// Delivery-time SSRF guard: re-validates literal hosts and, for hostnames, resolves the host
/// (best effort) and rejects targets resolving into denied link-local/metadata/reserved ranges.
/// Resolution failures are ignored so the HTTP client can surface ordinary network errors.
async fn validate_outbound_webhook_delivery_target(raw: &str) -> Result<(), String> {
    let normalized = validate_outbound_webhook_url(raw)?;
    let parsed =
        Url::parse(&normalized).map_err(|e| format!("Invalid outbound webhook URL: {}", e))?;
    let Some(Host::Domain(host)) = parsed.host() else {
        // Literal IP hosts were already classified by `validate_outbound_webhook_url`.
        return Ok(());
    };
    let port = parsed.port_or_known_default().unwrap_or(443);
    match tokio::net::lookup_host((host, port)).await {
        Ok(addrs) => {
            let ips: Vec<IpAddr> = addrs.map(|addr| addr.ip()).collect();
            validate_outbound_webhook_resolved_ips(host, &ips)
        }
        Err(_) => Ok(()),
    }
}

pub fn normalize_outbound_events(events: &[String]) -> Result<Vec<String>, String> {
    if events.is_empty() {
        return Ok(ALL_WORKFLOW_OUTBOUND_EVENTS
            .iter()
            .map(|s| (*s).to_string())
            .collect());
    }
    let mut normalized = Vec::new();
    for ev in events {
        let trimmed = ev.trim().to_ascii_lowercase();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "*" {
            if !normalized.iter().any(|e| e == "*") {
                normalized.push("*".to_string());
            }
            continue;
        }
        if !ALL_WORKFLOW_OUTBOUND_EVENTS.contains(&trimmed.as_str()) {
            return Err(format!(
                "Invalid workflow outbound webhook event '{}'. Expected one of [{}] or '*'.",
                ev.trim(),
                ALL_WORKFLOW_OUTBOUND_EVENTS.join(", ")
            ));
        }
        if !normalized.contains(&trimmed) {
            normalized.push(trimmed);
        }
    }
    if normalized.is_empty() {
        return Ok(ALL_WORKFLOW_OUTBOUND_EVENTS
            .iter()
            .map(|s| (*s).to_string())
            .collect());
    }
    Ok(normalized)
}

pub fn validate_input_mapping(mapping: &BTreeMap<String, String>) -> Result<(), String> {
    for (target, expr) in mapping {
        if target.trim().is_empty() {
            return Err("Input mapping target key cannot be empty".to_string());
        }
        validate_json_path(expr).map_err(|e| {
            format!(
                "Invalid JSONPath '{}' for input mapping '{}': {}",
                expr, target, e
            )
        })?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// JSONPath-style Extractor (`$.a.b`, `$.arr[0].id`, `$['k']`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsonPathSegment {
    Key(String),
    Index(usize),
}

/// Parses a JSONPath-style expression (e.g. `$.issue.number`, `$.commits[0].id`,
/// `$['special.key'].value`, or bare `issue.number`) into traversal segments.
pub fn parse_json_path(expr: &str) -> Result<Vec<JsonPathSegment>, String> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Err("JSONPath expression cannot be empty".to_string());
    }
    if trimmed == "$" {
        return Ok(Vec::new());
    }
    if trimmed.contains("..") {
        return Err("Recursive descent ('..') is not supported in JSONPath expressions".to_string());
    }

    let mut rest = trimmed;
    if let Some(after_root) = rest.strip_prefix('$') {
        if after_root.is_empty() {
            return Ok(Vec::new());
        }
        if let Some(after_dot) = after_root.strip_prefix('.') {
            if after_dot.is_empty() {
                return Err("JSONPath cannot end with '.'".to_string());
            }
            rest = after_dot;
        } else if after_root.starts_with('[') {
            rest = after_root;
        } else {
            return Err(format!(
                "Expected '.' or '[' after '$' in JSONPath '{}'",
                trimmed
            ));
        }
    }

    let bytes = rest.as_bytes();
    let mut i = 0;
    let mut segments = Vec::new();

    while i < bytes.len() {
        match bytes[i] {
            b'.' => {
                if i == 0 || i + 1 >= bytes.len() {
                    return Err(format!("Unexpected '.' in JSONPath '{}'", trimmed));
                }
                i += 1;
                if bytes[i] == b'.' || bytes[i] == b'[' {
                    return Err(format!("Unexpected token after '.' in JSONPath '{}'", trimmed));
                }
            }
            b'[' => {
                i += 1;
                if i >= bytes.len() {
                    return Err(format!("Unclosed '[' in JSONPath '{}'", trimmed));
                }
                if bytes[i] == b'\'' || bytes[i] == b'"' {
                    let quote = bytes[i];
                    i += 1;
                    let mut key = String::new();
                    let mut closed = false;
                    while i < bytes.len() {
                        if bytes[i] == b'\\' && i + 1 < bytes.len() {
                            key.push(bytes[i + 1] as char);
                            i += 2;
                            continue;
                        }
                        if bytes[i] == quote {
                            i += 1;
                            closed = true;
                            break;
                        }
                        let ch = rest[i..].chars().next().unwrap();
                        key.push(ch);
                        i += ch.len_utf8();
                    }
                    if !closed || i >= bytes.len() || bytes[i] != b']' {
                        return Err(format!(
                            "Unclosed quoted bracket key in JSONPath '{}'",
                            trimmed
                        ));
                    }
                    i += 1; // consume ']'
                    if key.is_empty() {
                        return Err(format!("Empty bracket key in JSONPath '{}'", trimmed));
                    }
                    segments.push(JsonPathSegment::Key(key));
                } else {
                    let start = i;
                    while i < bytes.len() && bytes[i] != b']' {
                        i += 1;
                    }
                    if i >= bytes.len() || bytes[i] != b']' {
                        return Err(format!("Unclosed '[' in JSONPath '{}'", trimmed));
                    }
                    let idx_str = rest[start..i].trim();
                    if idx_str.is_empty() {
                        return Err(format!("Empty array index '[]' in JSONPath '{}'", trimmed));
                    }
                    let idx = idx_str.parse::<usize>().map_err(|_| {
                        format!(
                            "Invalid array index '{}' in JSONPath '{}'",
                            idx_str, trimmed
                        )
                    })?;
                    i += 1; // consume ']'
                    segments.push(JsonPathSegment::Index(idx));
                }
                if i < bytes.len() && bytes[i] != b'.' && bytes[i] != b'[' {
                    return Err(format!(
                        "Expected '.' or '[' after ']' in JSONPath '{}'",
                        trimmed
                    ));
                }
            }
            _ => {
                let start = i;
                while i < bytes.len() && bytes[i] != b'.' && bytes[i] != b'[' {
                    if bytes[i] == b']' {
                        return Err(format!("Unexpected ']' in JSONPath '{}'", trimmed));
                    }
                    i += 1;
                }
                let key = rest[start..i].trim();
                if key.is_empty() {
                    return Err(format!("Empty path segment in JSONPath '{}'", trimmed));
                }
                segments.push(JsonPathSegment::Key(key.to_string()));
            }
        }
    }

    Ok(segments)
}

pub fn validate_json_path(expr: &str) -> Result<(), String> {
    let trimmed = expr.trim();
    if let Some(header_name) = trimmed
        .strip_prefix("$headers.")
        .or_else(|| trimmed.strip_prefix("$header."))
    {
        if header_name.trim().is_empty() {
            return Err("Header name after '$headers.' cannot be empty".to_string());
        }
        return Ok(());
    }
    parse_json_path(trimmed).map(|_| ())
}

pub fn extract_json_path<'a>(root: &'a Value, expr: &str) -> Result<Option<&'a Value>, String> {
    let segments = parse_json_path(expr)?;
    let mut current = root;
    for seg in segments {
        match (current, seg) {
            (Value::Object(map), JsonPathSegment::Key(k)) => match map.get(&k) {
                Some(v) => current = v,
                None => return Ok(None),
            },
            (Value::Array(arr), JsonPathSegment::Index(idx)) => match arr.get(idx) {
                Some(v) => current = v,
                None => return Ok(None),
            },
            // Allow numeric segment via dot notation on arrays (e.g. `commits.0.id`)
            (Value::Array(arr), JsonPathSegment::Key(k)) => {
                let Ok(idx) = k.parse::<usize>() else {
                    return Ok(None);
                };
                match arr.get(idx) {
                    Some(v) => current = v,
                    None => return Ok(None),
                }
            }
            _ => return Ok(None),
        }
    }
    Ok(Some(current))
}

fn json_value_to_filter_string(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(json_value_to_filter_string)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        Value::Object(_) => serde_json::to_string(val).unwrap_or_default(),
    }
}

// ---------------------------------------------------------------------------
// Header Helpers, Redaction, Auth & Replay-Window Checks
// ---------------------------------------------------------------------------

fn header_ci<'a>(headers: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.trim())
        .filter(|v| !v.is_empty())
}

/// Redacts sensitive credential headers before persisting `request_headers_json`.
/// Never persists raw secrets, bearer tokens, API keys, or cookies.
pub fn redact_request_headers_for_log(headers: &HashMap<String, String>) -> String {
    let mut safe = Map::new();
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        let is_sensitive = lower.contains("authorization")
            || lower.contains("secret")
            || lower.contains("token")
            || lower.contains("api-key")
            || lower.contains("apikey")
            || lower.contains("cookie")
            || lower.contains("password")
            || lower.contains("credential");
        let sanitized = if is_sensitive {
            "[REDACTED]".to_string()
        } else {
            v.clone()
        };
        safe.insert(lower, Value::String(sanitized));
    }
    serde_json::to_string(&Value::Object(safe)).unwrap_or_else(|_| "{}".to_string())
}

fn verify_sha256_header_value(secret: &str, raw_body: &[u8], header_val: &str) -> bool {
    let trimmed = header_val.trim();
    let hex_part = trimmed
        .strip_prefix("sha256=")
        .or_else(|| trimmed.strip_prefix("SHA256="))
        .unwrap_or(trimmed);
    let Ok(provided_bytes) = hex::decode(hex_part) else {
        return false;
    };
    let expected = compute_hmac_sha256(secret.as_bytes(), raw_body);
    constant_time_eq(&expected, &provided_bytes)
}

fn verify_hmac_headers(
    secret: &str,
    headers: &HashMap<String, String>,
    raw_body: &[u8],
) -> Result<&'static str, (&'static str, String)> {
    if let Some(sig) = header_ci(headers, "x-hub-signature-256") {
        return if verify_sha256_header_value(secret, raw_body, sig) {
            Ok(SIGNATURE_STATUS_VALID_HMAC)
        } else {
            Err((
                SIGNATURE_STATUS_INVALID,
                "Invalid X-Hub-Signature-256 HMAC signature".to_string(),
            ))
        };
    }

    if let Some(sig) = header_ci(headers, "x-helix-signature-256") {
        return if verify_sha256_header_value(secret, raw_body, sig) {
            Ok(SIGNATURE_STATUS_VALID_HMAC)
        } else {
            Err((
                SIGNATURE_STATUS_INVALID,
                "Invalid X-Helix-Signature-256 HMAC signature".to_string(),
            ))
        };
    }

    Err((
        SIGNATURE_STATUS_MISSING,
        "Missing HMAC signature header (expected X-Hub-Signature-256 or X-Helix-Signature-256)"
            .to_string(),
    ))
}

fn extract_bearer_token(auth_header: &str) -> Option<&str> {
    let trimmed = auth_header.trim();
    if trimmed.len() > 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
        let token = trimmed[7..].trim();
        if !token.is_empty() {
            return Some(token);
        }
    }
    None
}

fn verify_bearer_headers(
    secret: &str,
    headers: &HashMap<String, String>,
) -> Result<&'static str, (&'static str, String)> {
    if let Some(auth) = header_ci(headers, "authorization") {
        if let Some(token) = extract_bearer_token(auth) {
            return if constant_time_eq(secret.as_bytes(), token.as_bytes()) {
                Ok(SIGNATURE_STATUS_VALID_BEARER)
            } else {
                Err((
                    SIGNATURE_STATUS_INVALID,
                    "Invalid Authorization Bearer credential".to_string(),
                ))
            };
        }
        return Err((
            SIGNATURE_STATUS_INVALID,
            "Invalid Authorization header format (expected 'Bearer <secret>')".to_string(),
        ));
    }

    if let Some(provided) = header_ci(headers, "x-helix-secret") {
        return if constant_time_eq(secret.as_bytes(), provided.as_bytes()) {
            Ok(SIGNATURE_STATUS_VALID_BEARER)
        } else {
            Err((
                SIGNATURE_STATUS_INVALID,
                "Invalid X-Helix-Secret credential".to_string(),
            ))
        };
    }

    Err((
        SIGNATURE_STATUS_MISSING,
        "Missing authentication header (expected Authorization: Bearer or X-Helix-Secret)"
            .to_string(),
    ))
}

/// Verifies inbound webhook authentication according to `auth_mode` (`hmac_sha256`, `bearer`,
/// or `either`) using constant-time comparisons. Never includes secret material in errors.
pub fn verify_inbound_workflow_auth(
    auth_mode: &str,
    secret: &str,
    headers: &HashMap<String, String>,
    raw_body: &[u8],
) -> Result<&'static str, (&'static str, String)> {
    if secret.is_empty() {
        return Err((
            SIGNATURE_STATUS_MISSING,
            "Webhook signing secret is not configured".to_string(),
        ));
    }

    match auth_mode {
        WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256 => verify_hmac_headers(secret, headers, raw_body),
        WORKFLOW_WEBHOOK_AUTH_BEARER => verify_bearer_headers(secret, headers),
        WORKFLOW_WEBHOOK_AUTH_EITHER => {
            let has_hmac = header_ci(headers, "x-hub-signature-256").is_some()
                || header_ci(headers, "x-helix-signature-256").is_some();
            if has_hmac {
                return verify_hmac_headers(secret, headers, raw_body);
            }
            let has_bearer = header_ci(headers, "authorization").is_some()
                || header_ci(headers, "x-helix-secret").is_some();
            if has_bearer {
                return verify_bearer_headers(secret, headers);
            }
            Err((
                SIGNATURE_STATUS_MISSING,
                "Missing authentication header (expected X-Hub-Signature-256, X-Helix-Signature-256, Authorization: Bearer, or X-Helix-Secret)"
                    .to_string(),
            ))
        }
        _ => Err((
            SIGNATURE_STATUS_INVALID,
            format!("Unsupported webhook authMode '{}'", auth_mode),
        )),
    }
}

fn parse_webhook_timestamp(raw: &str) -> Result<DateTime<Utc>, String> {
    let trimmed = raw.trim();
    if let Ok(secs) = trimmed.parse::<i64>() {
        return Utc
            .timestamp_opt(secs, 0)
            .single()
            .ok_or_else(|| "X-Helix-Timestamp epoch seconds out of range".to_string());
    }
    DateTime::parse_from_rfc3339(trimmed)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|_| {
            "Invalid X-Helix-Timestamp format (expected Unix epoch seconds or RFC 3339 timestamp)"
                .to_string()
        })
}

/// Validates `X-Helix-Timestamp` against `replay_window_seconds`.
/// Returns `Ok(())` when valid or when omitted and not required; returns `Err((http_status, reason))`
/// when expired, too far in the future, malformed, or missing while required.
pub fn verify_replay_window(
    headers: &HashMap<String, String>,
    replay_window_seconds: i64,
    require_timestamp: bool,
    now: DateTime<Utc>,
) -> Result<(), (u16, String)> {
    let Some(raw_ts) = header_ci(headers, "x-helix-timestamp") else {
        if require_timestamp {
            return Err((
                401,
                "Missing required X-Helix-Timestamp header for replay protection".to_string(),
            ));
        }
        return Ok(());
    };

    let parsed = parse_webhook_timestamp(raw_ts).map_err(|e| (400u16, e))?;
    let window = replay_window_seconds.max(1);
    let skew_secs = (now - parsed).num_seconds().abs();
    if skew_secs > window {
        return Err((
            401,
            format!(
                "Webhook timestamp outside allowed replay window ({}s; skew={}s)",
                window, skew_secs
            ),
        ));
    }
    Ok(())
}

pub fn extract_workflow_delivery_id(
    headers: &HashMap<String, String>,
    payload: &Value,
) -> Option<String> {
    if let Some(v) = header_ci(headers, "x-delivery-id")
        .or_else(|| header_ci(headers, "x-github-delivery"))
        .or_else(|| header_ci(headers, "idempotency-key"))
        .or_else(|| header_ci(headers, "x-helix-delivery"))
    {
        return Some(v.to_string());
    }
    extract_delivery_id(WEBHOOK_PROVIDER_GENERIC, headers, payload)
}

// ---------------------------------------------------------------------------
// SecretStore Resolution Helpers
// ---------------------------------------------------------------------------

fn strip_secret_template_wrapper(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(inner) = trimmed
        .strip_prefix("{{secret:")
        .and_then(|s| s.strip_suffix("}}"))
    {
        inner.trim()
    } else {
        trimmed
    }
}

pub async fn resolve_secret_ref_value(
    db: &Db,
    secret_store: &SecretStore,
    secret_ref: &str,
) -> Result<Option<Zeroizing<String>>, String> {
    let needle = strip_secret_template_wrapper(secret_ref);
    if needle.is_empty() {
        return Ok(None);
    }
    if let Some(val) = secret_store.get_secret_value_by_name(db, needle).await? {
        return Ok(Some(val));
    }
    secret_store.get_secret_value_by_id(db, needle).await
}

async fn store_managed_secret(
    db: &Db,
    secret_store: &SecretStore,
    secret_name: &str,
    plaintext: &str,
    description: &str,
) -> Result<String, String> {
    let meta = secret_store
        .upsert_secret(db, secret_name, plaintext, Some(description))
        .await?;
    Ok(meta.name)
}

async fn cleanup_managed_secret_if_owned(
    db: &Db,
    secret_store: &SecretStore,
    secret_ref: Option<&str>,
    prefix: &str,
) {
    let Some(name) = secret_ref.map(strip_secret_template_wrapper) else {
        return;
    };
    if !name.starts_with(prefix) {
        return;
    }
    if let Ok(Some(meta)) = secret_store.get_secret_metadata_by_name(db, name).await {
        let _ = secret_store.delete_secret(db, &meta.id).await;
    }
}

// ---------------------------------------------------------------------------
// CRUD: Inbound Workflow Webhook Endpoints
// ---------------------------------------------------------------------------

pub async fn create_workflow_webhook_endpoint(
    db: &Db,
    secret_store: &SecretStore,
    input: CreateWorkflowWebhookEndpointInput,
) -> Result<CreateWorkflowWebhookEndpointResult, String> {
    let project_id = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let wf_ref = input.workflow_id.trim();
    if wf_ref.is_empty() {
        return Err("workflowId cannot be empty".to_string());
    }

    let wf_record = get_workflow(db, wf_ref, project_id.as_deref()).await?;
    let def_webhook_cfg = wf_record
        .definition
        .as_ref()
        .and_then(|d| d.triggers.webhook_config());

    let workflow_id = wf_record.summary.workflow_id.clone();
    let workflow_slug = input
        .workflow_slug
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&wf_record.summary.slug)
        .to_string();

    let enabled = input
        .enabled
        .or_else(|| def_webhook_cfg.as_ref().map(|c| c.enabled))
        .unwrap_or(true);

    let auth_mode_raw = input
        .auth_mode
        .as_deref()
        .or_else(|| {
            def_webhook_cfg
                .as_ref()
                .and_then(|c| c.auth_mode.as_deref())
        })
        .unwrap_or(WORKFLOW_WEBHOOK_AUTH_HMAC_SHA256);
    let auth_mode = normalize_workflow_webhook_auth_mode(auth_mode_raw)?;

    let replay_window_seconds = normalize_replay_window_seconds(
        input
            .replay_window_seconds
            .or_else(|| def_webhook_cfg.as_ref().and_then(|c| c.replay_window_seconds)),
    )?;

    // Resolve & validate input mapping
    let input_mapping: BTreeMap<String, String> = if let Some(ref map) = input.input_mapping {
        map.clone()
    } else if let Some(ref raw_json) = input.input_mapping_json {
        let trimmed = raw_json.trim();
        if trimmed.is_empty() {
            BTreeMap::new()
        } else {
            serde_json::from_str::<BTreeMap<String, String>>(trimmed)
                .map_err(|e| format!("Invalid inputMappingJson: {}", e))?
        }
    } else if let Some(ref cfg) = def_webhook_cfg {
        cfg.input_mapping.clone()
    } else {
        BTreeMap::new()
    };
    validate_input_mapping(&input_mapping)?;
    let input_mapping_json =
        serde_json::to_string(&input_mapping).map_err(|e| e.to_string())?;

    // Resolve & validate filter rules
    let filter_rules_json = if let Some(ref filter) = input.filter_rules {
        let raw = serde_json::to_string(filter).map_err(|e| e.to_string())?;
        validate_event_filter_json(&raw)?
    } else if let Some(ref raw_json) = input.filter_rules_json {
        validate_event_filter_json(raw_json)?
    } else if let Some(ref filter) = def_webhook_cfg.as_ref().and_then(|c| c.filter_rules.as_ref())
    {
        let raw = serde_json::to_string(filter).map_err(|e| e.to_string())?;
        validate_event_filter_json(&raw)?
    } else {
        "{}".to_string()
    };

    let id = Uuid::new_v4().to_string();
    let short_id: String = id.chars().filter(|c| *c != '-').take(12).collect();

    // Secret storage: never persist raw secrets in the endpoints table.
    let (secret_ref, signing_secret) = if let Some(custom) = input
        .custom_secret
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let name = input
            .secret_ref
            .as_deref()
            .map(strip_secret_template_wrapper)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{}{}", AUTO_INBOUND_SECRET_PREFIX, short_id));
        let stored_name = store_managed_secret(
            db,
            secret_store,
            &name,
            custom,
            &format!("Signing secret for workflow webhook '{}'", workflow_slug),
        )
        .await?;
        (Some(stored_name), Some(custom.to_string()))
    } else if let Some(existing_ref) = input
        .secret_ref
        .as_deref()
        .map(strip_secret_template_wrapper)
        .filter(|s| !s.is_empty())
    {
        if resolve_secret_ref_value(db, secret_store, existing_ref)
            .await?
            .is_none()
        {
            return Err(format!(
                "Referenced webhook secret '{}' was not found in SecretStore",
                existing_ref
            ));
        }
        (Some(existing_ref.to_string()), None)
    } else {
        let generated = generate_webhook_secret();
        let name = format!("{}{}", AUTO_INBOUND_SECRET_PREFIX, short_id);
        let stored_name = store_managed_secret(
            db,
            secret_store,
            &name,
            &generated,
            &format!("Signing secret for workflow webhook '{}'", workflow_slug),
        )
        .await?;
        (Some(stored_name), Some(generated))
    };

    let now = Utc::now();
    query(
        "INSERT INTO workflow_webhook_endpoints (
            id, project_id, workflow_id, workflow_slug, enabled, auth_mode,
            secret_ref, replay_window_seconds, input_mapping_json, filter_rules_json,
            created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&project_id)
    .bind(&workflow_id)
    .bind(&workflow_slug)
    .bind(enabled)
    .bind(&auth_mode)
    .bind(&secret_ref)
    .bind(replay_window_seconds)
    .bind(&input_mapping_json)
    .bind(&filter_rules_json)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| format!("Failed to create workflow webhook endpoint: {}", e))?;

    let endpoint = get_workflow_webhook_endpoint(db, &id).await?;
    Ok(CreateWorkflowWebhookEndpointResult {
        endpoint,
        signing_secret,
    })
}

pub async fn get_workflow_webhook_endpoint(
    db: &Db,
    id: &str,
) -> Result<WorkflowWebhookEndpoint, String> {
    query_as::<_, WorkflowWebhookEndpoint>(
        "SELECT * FROM workflow_webhook_endpoints WHERE id = ?",
    )
    .bind(id.trim())
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("Workflow webhook endpoint '{}' not found", id))
}

pub async fn list_workflow_webhook_endpoints(
    db: &Db,
    project_id: Option<&str>,
    workflow_slug: Option<&str>,
) -> Result<Vec<WorkflowWebhookEndpoint>, String> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    let slug = workflow_slug.map(str::trim).filter(|s| !s.is_empty());

    match (pid, slug) {
        (Some(p), Some(s)) => query_as::<_, WorkflowWebhookEndpoint>(
            "SELECT * FROM workflow_webhook_endpoints WHERE project_id = ? AND workflow_slug = ? ORDER BY created_at DESC",
        )
        .bind(p)
        .bind(s)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (Some(p), None) => query_as::<_, WorkflowWebhookEndpoint>(
            "SELECT * FROM workflow_webhook_endpoints WHERE project_id = ? ORDER BY created_at DESC",
        )
        .bind(p)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, Some(s)) => query_as::<_, WorkflowWebhookEndpoint>(
            "SELECT * FROM workflow_webhook_endpoints WHERE workflow_slug = ? ORDER BY created_at DESC",
        )
        .bind(s)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, None) => query_as::<_, WorkflowWebhookEndpoint>(
            "SELECT * FROM workflow_webhook_endpoints ORDER BY created_at DESC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
    }
}

pub async fn update_workflow_webhook_endpoint(
    db: &Db,
    secret_store: &SecretStore,
    id: &str,
    input: UpdateWorkflowWebhookEndpointInput,
) -> Result<WorkflowWebhookEndpoint, String> {
    let existing = get_workflow_webhook_endpoint(db, id).await?;

    let enabled = input.enabled.unwrap_or(existing.enabled);
    let auth_mode = match input.auth_mode.as_deref() {
        Some(raw) => normalize_workflow_webhook_auth_mode(raw)?,
        None => existing.auth_mode,
    };
    let replay_window_seconds = match input.replay_window_seconds {
        Some(val) => normalize_replay_window_seconds(Some(val))?,
        None => existing.replay_window_seconds,
    };
    let secret_ref = match input.secret_ref.as_deref() {
        Some(raw) => {
            let clean = strip_secret_template_wrapper(raw);
            if clean.is_empty() {
                None
            } else {
                if resolve_secret_ref_value(db, secret_store, clean)
                    .await?
                    .is_none()
                {
                    return Err(format!(
                        "Referenced webhook secret '{}' was not found in SecretStore",
                        clean
                    ));
                }
                Some(clean.to_string())
            }
        }
        None => existing.secret_ref,
    };
    let input_mapping_json = if let Some(ref map) = input.input_mapping {
        validate_input_mapping(map)?;
        serde_json::to_string(map).map_err(|e| e.to_string())?
    } else if let Some(ref raw_json) = input.input_mapping_json {
        let parsed: BTreeMap<String, String> = if raw_json.trim().is_empty() {
            BTreeMap::new()
        } else {
            serde_json::from_str(raw_json)
                .map_err(|e| format!("Invalid inputMappingJson: {}", e))?
        };
        validate_input_mapping(&parsed)?;
        serde_json::to_string(&parsed).map_err(|e| e.to_string())?
    } else {
        existing.input_mapping_json
    };

    let filter_rules_json = if let Some(ref filter) = input.filter_rules {
        let raw = serde_json::to_string(filter).map_err(|e| e.to_string())?;
        validate_event_filter_json(&raw)?
    } else if let Some(ref raw_json) = input.filter_rules_json {
        validate_event_filter_json(raw_json)?
    } else {
        existing.filter_rules_json
    };

    let now = Utc::now();
    query(
        "UPDATE workflow_webhook_endpoints
         SET enabled = ?, auth_mode = ?, secret_ref = ?, replay_window_seconds = ?,
             input_mapping_json = ?, filter_rules_json = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(enabled)
    .bind(&auth_mode)
    .bind(&secret_ref)
    .bind(replay_window_seconds)
    .bind(&input_mapping_json)
    .bind(&filter_rules_json)
    .bind(&now)
    .bind(&existing.id)
    .execute(db)
    .await
    .map_err(|e| format!("Failed to update workflow webhook endpoint: {}", e))?;

    get_workflow_webhook_endpoint(db, &existing.id).await
}

pub async fn delete_workflow_webhook_endpoint(
    db: &Db,
    secret_store: &SecretStore,
    id: &str,
) -> Result<(), String> {
    let existing = get_workflow_webhook_endpoint(db, id).await?;
    query("DELETE FROM workflow_webhook_endpoints WHERE id = ?")
        .bind(&existing.id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    cleanup_managed_secret_if_owned(
        db,
        secret_store,
        existing.secret_ref.as_deref(),
        AUTO_INBOUND_SECRET_PREFIX,
    )
    .await;
    Ok(())
}

pub async fn rotate_workflow_webhook_secret(
    db: &Db,
    secret_store: &SecretStore,
    endpoint_id: &str,
    custom_secret: Option<String>,
) -> Result<RotateWorkflowWebhookSecretResult, String> {
    let existing = get_workflow_webhook_endpoint(db, endpoint_id).await?;
    let next_secret = custom_secret
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(generate_webhook_secret);

    let short_id: String = existing.id.chars().filter(|c| *c != '-').take(12).collect();
    let secret_name = existing
        .secret_ref
        .as_deref()
        .map(strip_secret_template_wrapper)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{}{}", AUTO_INBOUND_SECRET_PREFIX, short_id));

    let stored_name = store_managed_secret(
        db,
        secret_store,
        &secret_name,
        &next_secret,
        &format!(
            "Signing secret for workflow webhook '{}'",
            existing.workflow_slug
        ),
    )
    .await?;

    let now = Utc::now();
    query("UPDATE workflow_webhook_endpoints SET secret_ref = ?, updated_at = ? WHERE id = ?")
        .bind(&stored_name)
        .bind(&now)
        .bind(&existing.id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    let endpoint = get_workflow_webhook_endpoint(db, &existing.id).await?;
    Ok(RotateWorkflowWebhookSecretResult {
        endpoint,
        signing_secret: next_secret,
    })
}

pub async fn list_workflow_webhook_deliveries(
    db: &Db,
    endpoint_id: Option<&str>,
    workflow_slug: Option<&str>,
    limit: Option<i64>,
) -> Result<Vec<WorkflowWebhookDelivery>, String> {
    let clamped = limit.unwrap_or(50).clamp(1, 200);
    let ep = endpoint_id.map(str::trim).filter(|s| !s.is_empty());
    let slug = workflow_slug.map(str::trim).filter(|s| !s.is_empty());

    match (ep, slug) {
        (Some(eid), _) => query_as::<_, WorkflowWebhookDelivery>(
            "SELECT * FROM workflow_webhook_deliveries WHERE endpoint_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .bind(eid)
        .bind(clamped)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, Some(s)) => query_as::<_, WorkflowWebhookDelivery>(
            "SELECT * FROM workflow_webhook_deliveries WHERE workflow_slug = ? ORDER BY created_at DESC LIMIT ?",
        )
        .bind(s)
        .bind(clamped)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, None) => query_as::<_, WorkflowWebhookDelivery>(
            "SELECT * FROM workflow_webhook_deliveries ORDER BY created_at DESC LIMIT ?",
        )
        .bind(clamped)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
    }
}

pub async fn get_workflow_webhook_delivery(
    db: &Db,
    id: &str,
) -> Result<WorkflowWebhookDelivery, String> {
    query_as::<_, WorkflowWebhookDelivery>(
        "SELECT * FROM workflow_webhook_deliveries WHERE id = ?",
    )
    .bind(id.trim())
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("Workflow webhook delivery '{}' not found", id))
}

// ---------------------------------------------------------------------------
// CRUD: Outbound Workflow Webhooks
// ---------------------------------------------------------------------------

pub async fn create_workflow_outbound_webhook(
    db: &Db,
    secret_store: &SecretStore,
    input: CreateWorkflowOutboundWebhookInput,
) -> Result<CreateWorkflowOutboundWebhookResult, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Outbound webhook name cannot be empty".to_string());
    }
    let url = validate_outbound_webhook_url(&input.url)?;
    let events = normalize_outbound_events(&input.events)?;
    let events_json = serde_json::to_string(&events).map_err(|e| e.to_string())?;
    let enabled = input.enabled.unwrap_or(true);
    let max_retries = normalize_outbound_max_retries(input.max_retries);
    let project_id = input
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let id = Uuid::new_v4().to_string();
    let short_id: String = id.chars().filter(|c| *c != '-').take(12).collect();

    let (secret_ref, signing_secret) = if let Some(custom) = input
        .custom_secret
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let secret_name = input
            .secret_ref
            .as_deref()
            .map(strip_secret_template_wrapper)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{}{}", AUTO_OUTBOUND_SECRET_PREFIX, short_id));
        let stored_name = store_managed_secret(
            db,
            secret_store,
            &secret_name,
            custom,
            &format!("Signing secret for outbound workflow webhook '{}'", name),
        )
        .await?;
        (Some(stored_name), Some(custom.to_string()))
    } else if let Some(existing_ref) = input
        .secret_ref
        .as_deref()
        .map(strip_secret_template_wrapper)
        .filter(|s| !s.is_empty())
    {
        if resolve_secret_ref_value(db, secret_store, existing_ref)
            .await?
            .is_none()
        {
            return Err(format!(
                "Referenced outbound webhook secret '{}' was not found in SecretStore",
                existing_ref
            ));
        }
        (Some(existing_ref.to_string()), None)
    } else {
        let generated = generate_webhook_secret();
        let secret_name = format!("{}{}", AUTO_OUTBOUND_SECRET_PREFIX, short_id);
        let stored_name = store_managed_secret(
            db,
            secret_store,
            &secret_name,
            &generated,
            &format!("Signing secret for outbound workflow webhook '{}'", name),
        )
        .await?;
        (Some(stored_name), Some(generated))
    };

    let now = Utc::now();
    query(
        "INSERT INTO workflow_outbound_webhooks (
            id, project_id, name, url, secret_ref, events_json, enabled, max_retries, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&project_id)
    .bind(&name)
    .bind(&url)
    .bind(&secret_ref)
    .bind(&events_json)
    .bind(enabled)
    .bind(max_retries)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| format!("Failed to create outbound workflow webhook: {}", e))?;

    let webhook = get_workflow_outbound_webhook(db, &id).await?;
    Ok(CreateWorkflowOutboundWebhookResult {
        webhook,
        signing_secret,
    })
}

pub async fn get_workflow_outbound_webhook(
    db: &Db,
    id: &str,
) -> Result<WorkflowOutboundWebhook, String> {
    query_as::<_, WorkflowOutboundWebhook>(
        "SELECT * FROM workflow_outbound_webhooks WHERE id = ?",
    )
    .bind(id.trim())
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("Outbound workflow webhook '{}' not found", id))
}

pub async fn list_workflow_outbound_webhooks(
    db: &Db,
    project_id: Option<&str>,
) -> Result<Vec<WorkflowOutboundWebhook>, String> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    match pid {
        Some(p) => query_as::<_, WorkflowOutboundWebhook>(
            "SELECT * FROM workflow_outbound_webhooks WHERE project_id = ? OR project_id IS NULL ORDER BY created_at DESC",
        )
        .bind(p)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        None => query_as::<_, WorkflowOutboundWebhook>(
            "SELECT * FROM workflow_outbound_webhooks ORDER BY created_at DESC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
    }
}

pub async fn update_workflow_outbound_webhook(
    db: &Db,
    secret_store: &SecretStore,
    id: &str,
    input: UpdateWorkflowOutboundWebhookInput,
) -> Result<WorkflowOutboundWebhook, String> {
    let existing = get_workflow_outbound_webhook(db, id).await?;

    let name = match input.name {
        Some(n) => {
            let trimmed = n.trim().to_string();
            if trimmed.is_empty() {
                return Err("Outbound webhook name cannot be empty".to_string());
            }
            trimmed
        }
        None => existing.name,
    };
    let url = match input.url {
        Some(u) => validate_outbound_webhook_url(&u)?,
        None => existing.url,
    };
    let secret_ref = match input.secret_ref.as_deref() {
        Some(raw) => {
            let clean = strip_secret_template_wrapper(raw);
            if clean.is_empty() {
                None
            } else {
                if resolve_secret_ref_value(db, secret_store, clean)
                    .await?
                    .is_none()
                {
                    return Err(format!(
                        "Referenced outbound webhook secret '{}' was not found in SecretStore",
                        clean
                    ));
                }
                Some(clean.to_string())
            }
        }
        None => existing.secret_ref,
    };
    let events_json = match input.events {
        Some(evs) => {
            let normalized = normalize_outbound_events(&evs)?;
            serde_json::to_string(&normalized).map_err(|e| e.to_string())?
        }
        None => existing.events_json,
    };
    let enabled = input.enabled.unwrap_or(existing.enabled);
    let max_retries = match input.max_retries {
        Some(r) => normalize_outbound_max_retries(Some(r)),
        None => existing.max_retries,
    };

    let now = Utc::now();
    query(
        "UPDATE workflow_outbound_webhooks
         SET name = ?, url = ?, secret_ref = ?, events_json = ?, enabled = ?, max_retries = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&name)
    .bind(&url)
    .bind(&secret_ref)
    .bind(&events_json)
    .bind(enabled)
    .bind(max_retries)
    .bind(&now)
    .bind(&existing.id)
    .execute(db)
    .await
    .map_err(|e| format!("Failed to update outbound workflow webhook: {}", e))?;

    get_workflow_outbound_webhook(db, &existing.id).await
}

pub async fn delete_workflow_outbound_webhook(
    db: &Db,
    secret_store: &SecretStore,
    id: &str,
) -> Result<(), String> {
    let existing = get_workflow_outbound_webhook(db, id).await?;
    query("DELETE FROM workflow_outbound_webhooks WHERE id = ?")
        .bind(&existing.id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    cleanup_managed_secret_if_owned(
        db,
        secret_store,
        existing.secret_ref.as_deref(),
        AUTO_OUTBOUND_SECRET_PREFIX,
    )
    .await;
    Ok(())
}

pub async fn rotate_workflow_outbound_secret(
    db: &Db,
    secret_store: &SecretStore,
    webhook_id: &str,
    custom_secret: Option<String>,
) -> Result<RotateWorkflowOutboundSecretResult, String> {
    let existing = get_workflow_outbound_webhook(db, webhook_id).await?;
    let next_secret = custom_secret
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(generate_webhook_secret);

    let short_id: String = existing.id.chars().filter(|c| *c != '-').take(12).collect();
    let secret_name = existing
        .secret_ref
        .as_deref()
        .map(strip_secret_template_wrapper)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("{}{}", AUTO_OUTBOUND_SECRET_PREFIX, short_id));

    let stored_name = store_managed_secret(
        db,
        secret_store,
        &secret_name,
        &next_secret,
        &format!(
            "Signing secret for outbound workflow webhook '{}'",
            existing.name
        ),
    )
    .await?;

    let now = Utc::now();
    query("UPDATE workflow_outbound_webhooks SET secret_ref = ?, updated_at = ? WHERE id = ?")
        .bind(&stored_name)
        .bind(&now)
        .bind(&existing.id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    let webhook = get_workflow_outbound_webhook(db, &existing.id).await?;
    Ok(RotateWorkflowOutboundSecretResult {
        webhook,
        signing_secret: next_secret,
    })
}

pub async fn list_workflow_outbound_deliveries(
    db: &Db,
    webhook_id: Option<&str>,
    run_id: Option<&str>,
    limit: Option<i64>,
) -> Result<Vec<WorkflowOutboundDelivery>, String> {
    let clamped = limit.unwrap_or(50).clamp(1, 200);
    let wid = webhook_id.map(str::trim).filter(|s| !s.is_empty());
    let rid = run_id.map(str::trim).filter(|s| !s.is_empty());

    match (wid, rid) {
        (Some(w), Some(r)) => query_as::<_, WorkflowOutboundDelivery>(
            "SELECT * FROM workflow_outbound_deliveries WHERE webhook_id = ? AND run_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .bind(w)
        .bind(r)
        .bind(clamped)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (Some(w), None) => query_as::<_, WorkflowOutboundDelivery>(
            "SELECT * FROM workflow_outbound_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .bind(w)
        .bind(clamped)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, Some(r)) => query_as::<_, WorkflowOutboundDelivery>(
            "SELECT * FROM workflow_outbound_deliveries WHERE run_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .bind(r)
        .bind(clamped)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, None) => query_as::<_, WorkflowOutboundDelivery>(
            "SELECT * FROM workflow_outbound_deliveries ORDER BY created_at DESC LIMIT ?",
        )
        .bind(clamped)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Input Mapping, Coercion & Filter Evaluation
// ---------------------------------------------------------------------------

fn coerce_value_for_input_type(raw: &Value, expected: WorkflowInputType) -> Value {
    match expected {
        WorkflowInputType::String | WorkflowInputType::Text => match raw {
            Value::String(s) => Value::String(s.clone()),
            Value::Number(n) => Value::String(n.to_string()),
            Value::Bool(b) => Value::String(b.to_string()),
            Value::Null => Value::Null,
            other => Value::String(serde_json::to_string(other).unwrap_or_default()),
        },
        WorkflowInputType::Number => match raw {
            Value::Number(_) => raw.clone(),
            Value::String(s) => {
                let trimmed = s.trim();
                if let Ok(i) = trimmed.parse::<i64>() {
                    Value::Number(i.into())
                } else if let Ok(f) = trimmed.parse::<f64>() {
                    serde_json::Number::from_f64(f)
                        .map(Value::Number)
                        .unwrap_or_else(|| raw.clone())
                } else {
                    raw.clone()
                }
            }
            _ => raw.clone(),
        },
        WorkflowInputType::Boolean => match raw {
            Value::Bool(_) => raw.clone(),
            Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
                "true" => Value::Bool(true),
                "false" => Value::Bool(false),
                _ => raw.clone(),
            },
            _ => raw.clone(),
        },
        WorkflowInputType::Enum => match raw {
            Value::String(s) => Value::String(s.clone()),
            Value::Number(n) => Value::String(n.to_string()),
            Value::Bool(b) => Value::String(b.to_string()),
            _ => raw.clone(),
        },
    }
}

/// Extracts and coerces workflow inputs from a JSON webhook payload using `input_mapping`
/// (or falling back to `payload.inputs` / matching top-level payload keys when no mapping is set).
pub fn extract_and_coerce_workflow_inputs(
    def: &WorkflowDefinition,
    input_mapping: &BTreeMap<String, String>,
    payload: &Value,
    headers: &HashMap<String, String>,
) -> Result<BTreeMap<String, Value>, String> {
    let mut mapped = BTreeMap::new();

    if !input_mapping.is_empty() {
        for (target_key, expr) in input_mapping {
            let trimmed_expr = expr.trim();
            let extracted_owned: Option<Value> = if let Some(header_name) = trimmed_expr
                .strip_prefix("$headers.")
                .or_else(|| trimmed_expr.strip_prefix("$header."))
            {
                header_ci(headers, header_name).map(|v| Value::String(v.to_string()))
            } else {
                extract_json_path(payload, trimmed_expr)?.cloned()
            };

            let Some(val) = extracted_owned else {
                continue;
            };
            if val.is_null() {
                continue;
            }
            let coerced = match def.inputs.get(target_key) {
                Some(spec) => coerce_value_for_input_type(&val, spec.input_type),
                None => val,
            };
            mapped.insert(target_key.clone(), coerced);
        }
    } else if let Some(obj) = payload.as_object() {
        let source_obj = obj
            .get("inputs")
            .and_then(Value::as_object)
            .unwrap_or(obj);
        for (input_name, spec) in &def.inputs {
            if let Some(val) = source_obj.get(input_name) {
                if !val.is_null() {
                    mapped.insert(
                        input_name.clone(),
                        coerce_value_for_input_type(val, spec.input_type),
                    );
                }
            }
        }
    }

    Ok(mapped)
}

/// Evaluates `WebhookEventFilter` predicates against a workflow webhook payload & headers.
/// Supports both top-level `eventTypes` / `actions` / `branches` / `labels` and JSONPath-aware
/// `rules` (`$.issue.state`, `$.commits[0].id`, or normalized keys).
pub fn evaluate_workflow_webhook_filter(
    filter: &WebhookEventFilter,
    headers: &HashMap<String, String>,
    payload: &Value,
) -> Result<(), String> {
    let ctx = build_webhook_event_context(WEBHOOK_PROVIDER_GENERIC, headers, payload.clone(), None);

    // Evaluate event_types, actions, branches, labels via shared filter engine
    let base_filter = WebhookEventFilter {
        event_types: filter.event_types.clone(),
        actions: filter.actions.clone(),
        branches: filter.branches.clone(),
        labels: filter.labels.clone(),
        rules: Vec::new(),
    };
    evaluate_event_filter(&base_filter, &ctx)?;

    // Evaluate rules with JSONPath support + normalized fallback
    for rule in &filter.rules {
        let path = rule.path.trim();
        let op = rule.operator.trim().to_ascii_lowercase();
        let expected = rule.value.as_deref().unwrap_or("");

        let actual: Option<String> = match extract_json_path(payload, path) {
            Ok(Some(v)) if !v.is_null() => Some(json_value_to_filter_string(v)),
            _ => {
                let fallback_path = path.strip_prefix("$.").unwrap_or(path);
                ctx.resolve_path(fallback_path)
            }
        };

        let passed = match op.as_str() {
            "exists" => actual.as_deref().is_some_and(|s| !s.is_empty()),
            "equals" => actual.as_deref().is_some_and(|s| s == expected),
            "not_equals" => actual.as_deref().unwrap_or("") != expected,
            "contains" => actual.as_deref().is_some_and(|s| s.contains(expected)),
            "starts_with" => actual.as_deref().is_some_and(|s| s.starts_with(expected)),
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
                "Webhook filter rule '{} {} {}' did not match (actual: '{}')",
                path,
                op,
                expected,
                actual.unwrap_or_default()
            ));
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// Inbound Processor & Replay
// ---------------------------------------------------------------------------

async fn find_enabled_endpoint_by_slug(
    db: &Db,
    workflow_slug: &str,
    project_id: Option<&str>,
) -> Result<Option<WorkflowWebhookEndpoint>, String> {
    let slug = workflow_slug.trim();
    if slug.is_empty() {
        return Ok(None);
    }
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty());
    if let Some(p) = pid {
        // Strictly isolate multi-project routing: when a caller specifies a projectId,
        // only match that project's endpoint or a global (project_id IS NULL) endpoint.
        // Never fall through to another project's enabled endpoint.
        return query_as::<_, WorkflowWebhookEndpoint>(
            "SELECT * FROM workflow_webhook_endpoints
             WHERE workflow_slug = ? AND enabled = 1 AND (project_id = ? OR project_id IS NULL)
             ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END ASC, updated_at DESC
             LIMIT 1",
        )
        .bind(slug)
        .bind(p)
        .bind(p)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string());
    }
    query_as::<_, WorkflowWebhookEndpoint>(
        "SELECT * FROM workflow_webhook_endpoints
         WHERE workflow_slug = ? AND enabled = 1
         ORDER BY CASE WHEN project_id IS NULL THEN 0 ELSE 1 END ASC, updated_at DESC
         LIMIT 1",
    )
    .bind(slug)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())
}

fn bounded_payload_text_with_limit(raw_body: &[u8], max_bytes: usize) -> String {
    let text = String::from_utf8_lossy(raw_body);
    if text.len() <= max_bytes {
        text.into_owned()
    } else {
        let mut end = max_bytes;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        text[..end].to_string()
    }
}

fn bounded_payload_text(raw_body: &[u8]) -> String {
    bounded_payload_text_with_limit(raw_body, MAX_STORED_PAYLOAD_BYTES)
}

fn bounded_unauthenticated_payload_text(raw_body: &[u8]) -> String {
    bounded_payload_text_with_limit(raw_body, MAX_UNAUTHENTICATED_PAYLOAD_BYTES)
}

fn is_unique_constraint_err(err: &sqlx::Error) -> bool {
    let msg = err.to_string();
    msg.contains("UNIQUE constraint failed") || msg.contains("2067")
}

#[allow(clippy::too_many_arguments)]
async fn insert_inbound_delivery_row(
    db: &Db,
    endpoint_id: &str,
    workflow_slug: &str,
    delivery_id: Option<&str>,
    status: &str,
    signature_status: &str,
    request_headers_json: &str,
    payload_json: &str,
    mapped_inputs_json: Option<&str>,
    run_id: Option<&str>,
    session_id: Option<&str>,
    error_message: Option<&str>,
    replayed_from_id: Option<&str>,
) -> Result<String, sqlx::Error> {
    let id = Uuid::new_v4().to_string();
    let now = Utc::now();
    query(
        "INSERT INTO workflow_webhook_deliveries (
            id, endpoint_id, workflow_slug, delivery_id, status, signature_status,
            request_headers_json, payload_json, mapped_inputs_json,
            run_id, session_id, error_message, replayed_from_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(endpoint_id)
    .bind(workflow_slug)
    .bind(delivery_id)
    .bind(status)
    .bind(signature_status)
    .bind(request_headers_json)
    .bind(payload_json)
    .bind(mapped_inputs_json)
    .bind(run_id)
    .bind(session_id)
    .bind(error_message)
    .bind(replayed_from_id)
    .bind(&now)
    .execute(db)
    .await?;
    Ok(id)
}

async fn update_inbound_delivery_row(
    db: &Db,
    id: &str,
    status: &str,
    mapped_inputs_json: Option<&str>,
    run_id: Option<&str>,
    session_id: Option<&str>,
    error_message: Option<&str>,
) -> Result<(), String> {
    query(
        "UPDATE workflow_webhook_deliveries
         SET status = ?, mapped_inputs_json = COALESCE(?, mapped_inputs_json),
             run_id = COALESCE(?, run_id), session_id = COALESCE(?, session_id),
             error_message = ?
         WHERE id = ?",
    )
    .bind(status)
    .bind(mapped_inputs_json)
    .bind(run_id)
    .bind(session_id)
    .bind(error_message)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

async fn resolve_workflow_for_endpoint(
    db: &Db,
    endpoint: &WorkflowWebhookEndpoint,
) -> Result<super::schema::WorkflowRecord, String> {
    match get_workflow(db, &endpoint.workflow_id, endpoint.project_id.as_deref()).await {
        Ok(rec) => Ok(rec),
        Err(_) => get_workflow(db, &endpoint.workflow_slug, endpoint.project_id.as_deref()).await,
    }
}

async fn resolve_project_default_agent(db: &Db, project_id: Option<&str>) -> Option<String> {
    let pid = project_id.map(str::trim).filter(|s| !s.is_empty())?;
    service::get_project(db, pid.to_string())
        .await
        .ok()
        .and_then(|p| p.default_agent_connection_id)
}

/// Processes an inbound HTTP webhook targeting `POST /api/webhooks/workflows/{slug}`:
/// 1. Resolves enabled endpoint by `workflow_slug` (with optional `project_id` disambiguation).
/// 2. Verifies HMAC-SHA256 or Bearer/secret auth using constant-time comparison.
/// 3. Enforces `X-Helix-Timestamp` replay window.
/// 4. Parses JSON payload and atomically deduplicates `X-Delivery-Id` / `X-GitHub-Delivery` / `Idempotency-Key`
///    via SQLite unique index on `(endpoint_id, delivery_id)`.
/// 5. Evaluates filter predicates (`filtered`, 0 runs).
/// 6. Extracts & coerces JSONPath inputs and validates required workflow inputs (`422`).
/// 7. Creates a session, launches the workflow via `start_workflow_run`, and persists delivery diagnostics.
pub async fn process_inbound_workflow_webhook(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    workflow_slug: &str,
    project_id: Option<&str>,
    headers: HashMap<String, String>,
    raw_body: &[u8],
) -> InboundWorkflowWebhookOutcome {
    let endpoint = match find_enabled_endpoint_by_slug(&db, workflow_slug, project_id).await {
        Ok(Some(ep)) => ep,
        Ok(None) => {
            return InboundWorkflowWebhookOutcome {
                http_status: 404,
                status: "not_found".to_string(),
                signature_status: SIGNATURE_STATUS_MISSING.to_string(),
                delivery_record_id: None,
                endpoint_id: None,
                workflow_id: None,
                workflow_slug: workflow_slug.trim().to_string(),
                delivery_id: None,
                run_id: None,
                session_id: None,
                mapped_inputs: None,
                replayed_from_id: None,
                error: Some(format!(
                    "No enabled webhook endpoint found for workflow '{}'",
                    workflow_slug.trim()
                )),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
        Err(err) => {
            return InboundWorkflowWebhookOutcome {
                http_status: 500,
                status: WORKFLOW_DELIVERY_STATUS_FAILED.to_string(),
                signature_status: SIGNATURE_STATUS_MISSING.to_string(),
                delivery_record_id: None,
                endpoint_id: None,
                workflow_id: None,
                workflow_slug: workflow_slug.trim().to_string(),
                delivery_id: None,
                run_id: None,
                session_id: None,
                mapped_inputs: None,
                replayed_from_id: None,
                error: Some(err),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
    };

    let redacted_headers_json = redact_request_headers_for_log(&headers);
    // Cap persisted payload previews on unauthenticated/pre-auth rejections so 401 floods cannot bloat SQLite.
    let unauthenticated_payload = bounded_unauthenticated_payload_text(raw_body);

    // 1. Resolve signing secret from SecretStore (never logged or persisted)
    let secret = match endpoint.secret_ref.as_deref() {
        Some(secret_ref) => match resolve_secret_ref_value(&db, &acp_manager.secret_store, secret_ref)
            .await
        {
            Ok(Some(val)) => val,
            Ok(None) => {
                let reason = "Configured webhook secret reference was not found".to_string();
                let rec_id = insert_inbound_delivery_row(
                    &db,
                    &endpoint.id,
                    &endpoint.workflow_slug,
                    None,
                    WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH,
                    SIGNATURE_STATUS_MISSING,
                    &redacted_headers_json,
                    &unauthenticated_payload,
                    None,
                    None,
                    None,
                    Some(&reason),
                    None,
                )
                .await
                .ok();
                return InboundWorkflowWebhookOutcome {
                    http_status: 401,
                    status: WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH.to_string(),
                    signature_status: SIGNATURE_STATUS_MISSING.to_string(),
                    delivery_record_id: rec_id,
                    endpoint_id: Some(endpoint.id),
                    workflow_id: Some(endpoint.workflow_id),
                    workflow_slug: endpoint.workflow_slug,
                    delivery_id: None,
                    run_id: None,
                    session_id: None,
                    mapped_inputs: None,
                    replayed_from_id: None,
                    error: Some(reason),
                    code: None,
                    details: None,
                    duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
                };
            }
            Err(err) => {
                let reason = format!("Failed to resolve webhook signing secret: {}", err);
                let rec_id = insert_inbound_delivery_row(
                    &db,
                    &endpoint.id,
                    &endpoint.workflow_slug,
                    None,
                    WORKFLOW_DELIVERY_STATUS_FAILED,
                    SIGNATURE_STATUS_MISSING,
                    &redacted_headers_json,
                    &unauthenticated_payload,
                    None,
                    None,
                    None,
                    Some(&reason),
                    None,
                )
                .await
                .ok();
                return InboundWorkflowWebhookOutcome {
                    http_status: 500,
                    status: WORKFLOW_DELIVERY_STATUS_FAILED.to_string(),
                    signature_status: SIGNATURE_STATUS_MISSING.to_string(),
                    delivery_record_id: rec_id,
                    endpoint_id: Some(endpoint.id),
                    workflow_id: Some(endpoint.workflow_id),
                    workflow_slug: endpoint.workflow_slug,
                    delivery_id: None,
                    run_id: None,
                    session_id: None,
                    mapped_inputs: None,
                    replayed_from_id: None,
                    error: Some(reason),
                    code: None,
                    details: None,
                    duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
                };
            }
        },
        None => {
            let reason = "Webhook endpoint has no signing secret configured".to_string();
            let rec_id = insert_inbound_delivery_row(
                &db,
                &endpoint.id,
                &endpoint.workflow_slug,
                None,
                WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH,
                SIGNATURE_STATUS_MISSING,
                &redacted_headers_json,
                &unauthenticated_payload,
                None,
                None,
                None,
                Some(&reason),
                None,
            )
            .await
            .ok();
            return InboundWorkflowWebhookOutcome {
                http_status: 401,
                status: WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH.to_string(),
                signature_status: SIGNATURE_STATUS_MISSING.to_string(),
                delivery_record_id: rec_id,
                endpoint_id: Some(endpoint.id),
                workflow_id: Some(endpoint.workflow_id),
                workflow_slug: endpoint.workflow_slug,
                delivery_id: None,
                run_id: None,
                session_id: None,
                mapped_inputs: None,
                replayed_from_id: None,
                error: Some(reason),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
    };

    // 2. Constant-time auth verification (HMAC-SHA256 / Bearer / either)
    let signature_status =
        match verify_inbound_workflow_auth(&endpoint.auth_mode, &secret, &headers, raw_body) {
            Ok(sig_status) => sig_status,
            Err((sig_status, reason)) => {
                // Store delivery_id=None and a capped 4 KB payload preview for unauthenticated
                // probes so attackers cannot poison the idempotency unique index or bloat SQLite.
                let rec_id = insert_inbound_delivery_row(
                    &db,
                    &endpoint.id,
                    &endpoint.workflow_slug,
                    None,
                    WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH,
                    sig_status,
                    &redacted_headers_json,
                    &unauthenticated_payload,
                    None,
                    None,
                    None,
                    Some(&reason),
                    None,
                )
                .await
                .ok();
                return InboundWorkflowWebhookOutcome {
                    http_status: 401,
                    status: WORKFLOW_DELIVERY_STATUS_REJECTED_AUTH.to_string(),
                    signature_status: sig_status.to_string(),
                    delivery_record_id: rec_id,
                    endpoint_id: Some(endpoint.id),
                    workflow_id: Some(endpoint.workflow_id),
                    workflow_slug: endpoint.workflow_slug,
                    delivery_id: None,
                    run_id: None,
                    session_id: None,
                    mapped_inputs: None,
                    replayed_from_id: None,
                    error: Some(reason),
                    code: None,
                    details: None,
                    duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
                };
            }
        };

    let stored_payload = bounded_payload_text(raw_body);

    // Resolve workflow definition early so we know if `requireTimestamp` is declared
    let wf_record = match resolve_workflow_for_endpoint(&db, &endpoint).await {
        Ok(rec) => rec,
        Err(err) => {
            let rec_id = insert_inbound_delivery_row(
                &db,
                &endpoint.id,
                &endpoint.workflow_slug,
                None,
                WORKFLOW_DELIVERY_STATUS_FAILED,
                signature_status,
                &redacted_headers_json,
                &stored_payload,
                None,
                None,
                None,
                Some(&err),
                None,
            )
            .await
            .ok();
            return InboundWorkflowWebhookOutcome {
                http_status: 404,
                status: WORKFLOW_DELIVERY_STATUS_FAILED.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: rec_id,
                endpoint_id: Some(endpoint.id),
                workflow_id: Some(endpoint.workflow_id),
                workflow_slug: endpoint.workflow_slug,
                delivery_id: None,
                run_id: None,
                session_id: None,
                mapped_inputs: None,
                replayed_from_id: None,
                error: Some(err),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
    };

    let def = match wf_record.definition.clone() {
        Some(d) => d,
        None => {
            let err = format!(
                "Workflow '{}' does not have a valid parsed definition",
                endpoint.workflow_slug
            );
            let rec_id = insert_inbound_delivery_row(
                &db,
                &endpoint.id,
                &endpoint.workflow_slug,
                None,
                WORKFLOW_DELIVERY_STATUS_FAILED,
                signature_status,
                &redacted_headers_json,
                &stored_payload,
                None,
                None,
                None,
                Some(&err),
                None,
            )
            .await
            .ok();
            return InboundWorkflowWebhookOutcome {
                http_status: 500,
                status: WORKFLOW_DELIVERY_STATUS_FAILED.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: rec_id,
                endpoint_id: Some(endpoint.id),
                workflow_id: Some(endpoint.workflow_id),
                workflow_slug: endpoint.workflow_slug,
                delivery_id: None,
                run_id: None,
                session_id: None,
                mapped_inputs: None,
                replayed_from_id: None,
                error: Some(err),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
    };

    let def_webhook_cfg = def.triggers.webhook_config();
    let require_timestamp = def_webhook_cfg
        .as_ref()
        .and_then(|c| c.require_timestamp)
        .unwrap_or(false);

    // 3. Replay-window timestamp validation
    if let Err((status_code, reason)) = verify_replay_window(
        &headers,
        endpoint.replay_window_seconds,
        require_timestamp,
        Utc::now(),
    ) {
        let rec_id = insert_inbound_delivery_row(
            &db,
            &endpoint.id,
            &endpoint.workflow_slug,
            None,
            WORKFLOW_DELIVERY_STATUS_REJECTED_REPLAY,
            SIGNATURE_STATUS_EXPIRED_TIMESTAMP,
            &redacted_headers_json,
            &stored_payload,
            None,
            None,
            None,
            Some(&reason),
            None,
        )
        .await
        .ok();
        return InboundWorkflowWebhookOutcome {
            http_status: status_code,
            status: WORKFLOW_DELIVERY_STATUS_REJECTED_REPLAY.to_string(),
            signature_status: SIGNATURE_STATUS_EXPIRED_TIMESTAMP.to_string(),
            delivery_record_id: rec_id,
            endpoint_id: Some(endpoint.id),
            workflow_id: Some(endpoint.workflow_id),
            workflow_slug: endpoint.workflow_slug,
            delivery_id: None,
            run_id: None,
            session_id: None,
            mapped_inputs: None,
            replayed_from_id: None,
            error: Some(reason),
            code: None,
            details: None,
            duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
        };
    }

    // 4. Parse JSON payload
    let payload: Value = match serde_json::from_slice(raw_body) {
        Ok(v) => v,
        Err(err) => {
            let reason = format!("Invalid JSON webhook payload: {}", err);
            let rec_id = insert_inbound_delivery_row(
                &db,
                &endpoint.id,
                &endpoint.workflow_slug,
                None,
                WORKFLOW_DELIVERY_STATUS_REJECTED_PAYLOAD,
                signature_status,
                &redacted_headers_json,
                &stored_payload,
                None,
                None,
                None,
                Some(&reason),
                None,
            )
            .await
            .ok();
            return InboundWorkflowWebhookOutcome {
                http_status: 400,
                status: WORKFLOW_DELIVERY_STATUS_REJECTED_PAYLOAD.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: rec_id,
                endpoint_id: Some(endpoint.id),
                workflow_id: Some(endpoint.workflow_id),
                workflow_slug: endpoint.workflow_slug,
                delivery_id: None,
                run_id: None,
                session_id: None,
                mapped_inputs: None,
                replayed_from_id: None,
                error: Some(reason),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
    };

    // 5. Atomic SQLite idempotency claim via UNIQUE(endpoint_id, delivery_id)
    let delivery_id = extract_workflow_delivery_id(&headers, &payload);
    let delivery_record_id = match insert_inbound_delivery_row(
        &db,
        &endpoint.id,
        &endpoint.workflow_slug,
        delivery_id.as_deref(),
        WORKFLOW_DELIVERY_STATUS_PROCESSING,
        signature_status,
        &redacted_headers_json,
        &stored_payload,
        None,
        None,
        None,
        None,
        None,
    )
    .await
    {
        Ok(id) => id,
        Err(err) if is_unique_constraint_err(&err) => {
            if let Some(ref did) = delivery_id {
                let existing = query_as::<_, WorkflowWebhookDelivery>(
                    "SELECT * FROM workflow_webhook_deliveries
                     WHERE endpoint_id = ? AND delivery_id = ?
                     LIMIT 1",
                )
                .bind(&endpoint.id)
                .bind(did)
                .fetch_optional(&db)
                .await
                .ok()
                .flatten();

                let (orig_rec_id, orig_run_id, orig_session_id, orig_mapped) = match existing {
                    Some(row) => (
                        Some(row.id),
                        row.run_id,
                        row.session_id,
                        row.mapped_inputs_json
                            .as_deref()
                            .and_then(|s| serde_json::from_str::<BTreeMap<String, Value>>(s).ok()),
                    ),
                    None => (None, None, None, None),
                };

                return InboundWorkflowWebhookOutcome {
                    http_status: 200,
                    status: WORKFLOW_DELIVERY_STATUS_DUPLICATE.to_string(),
                    signature_status: signature_status.to_string(),
                    delivery_record_id: orig_rec_id,
                    endpoint_id: Some(endpoint.id),
                    workflow_id: Some(endpoint.workflow_id),
                    workflow_slug: endpoint.workflow_slug,
                    delivery_id: Some(did.clone()),
                    run_id: orig_run_id,
                    session_id: orig_session_id,
                    mapped_inputs: orig_mapped,
                    replayed_from_id: None,
                    error: None,
                    code: None,
                    details: None,
                    duplicate: true,
                    binding_report: Vec::new(),
                    binding_warnings: Vec::new(),
                };
            }
            return InboundWorkflowWebhookOutcome {
                http_status: 500,
                status: WORKFLOW_DELIVERY_STATUS_FAILED.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: None,
                endpoint_id: Some(endpoint.id),
                workflow_id: Some(endpoint.workflow_id),
                workflow_slug: endpoint.workflow_slug,
                delivery_id,
                run_id: None,
                session_id: None,
                mapped_inputs: None,
                replayed_from_id: None,
                error: Some(format!("Failed to record webhook delivery: {}", err)),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
        Err(err) => {
            return InboundWorkflowWebhookOutcome {
                http_status: 500,
                status: WORKFLOW_DELIVERY_STATUS_FAILED.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: None,
                endpoint_id: Some(endpoint.id),
                workflow_id: Some(endpoint.workflow_id),
                workflow_slug: endpoint.workflow_slug,
                delivery_id,
                run_id: None,
                session_id: None,
                mapped_inputs: None,
                replayed_from_id: None,
                error: Some(format!("Failed to record webhook delivery: {}", err)),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
    };

    // 6. Filter evaluation (endpoint filter_rules_json overrides workflow triggers.webhook.filterRules when non-empty)
    let endpoint_filter: WebhookEventFilter =
        serde_json::from_str(&endpoint.filter_rules_json).unwrap_or_default();
    let effective_filter = if is_filter_empty(&endpoint_filter) {
        def_webhook_cfg
            .as_ref()
            .and_then(|c| c.filter_rules.clone())
            .unwrap_or_default()
    } else {
        endpoint_filter
    };

    if let Err(filter_reason) =
        evaluate_workflow_webhook_filter(&effective_filter, &headers, &payload)
    {
        let _ = update_inbound_delivery_row(
            &db,
            &delivery_record_id,
            WORKFLOW_DELIVERY_STATUS_FILTERED,
            None,
            None,
            None,
            Some(&filter_reason),
        )
        .await;
        return InboundWorkflowWebhookOutcome {
            http_status: 200,
            status: WORKFLOW_DELIVERY_STATUS_FILTERED.to_string(),
            signature_status: signature_status.to_string(),
            delivery_record_id: Some(delivery_record_id),
            endpoint_id: Some(endpoint.id),
            workflow_id: Some(endpoint.workflow_id),
            workflow_slug: endpoint.workflow_slug,
            delivery_id,
            run_id: None,
            session_id: None,
            mapped_inputs: None,
            replayed_from_id: None,
            error: Some(filter_reason),
            code: None,
            details: None,
            duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
        };
    }

    // 7. Extract, coerce & validate mapped workflow inputs, then launch run
    launch_workflow_for_delivery(
        db,
        acp_manager,
        sink,
        &endpoint,
        &wf_record.summary.name,
        &def,
        &delivery_record_id,
        signature_status,
        delivery_id,
        None,
        &headers,
        &payload,
    )
    .await
}

fn is_filter_empty(filter: &WebhookEventFilter) -> bool {
    filter.event_types.is_empty()
        && filter.actions.is_empty()
        && filter.branches.is_empty()
        && filter.labels.is_empty()
        && filter.rules.is_empty()
}

#[allow(clippy::too_many_arguments)]
async fn launch_workflow_for_delivery(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    endpoint: &WorkflowWebhookEndpoint,
    workflow_name: &str,
    def: &WorkflowDefinition,
    delivery_record_id: &str,
    signature_status: &str,
    delivery_id: Option<String>,
    replayed_from_id: Option<String>,
    headers: &HashMap<String, String>,
    payload: &Value,
) -> InboundWorkflowWebhookOutcome {
    let endpoint_mapping: BTreeMap<String, String> =
        serde_json::from_str(&endpoint.input_mapping_json).unwrap_or_default();
    let effective_mapping = if endpoint_mapping.is_empty() {
        def.triggers
            .webhook_config()
            .map(|c| c.input_mapping)
            .unwrap_or_default()
    } else {
        endpoint_mapping
    };

    let raw_mapped =
        match extract_and_coerce_workflow_inputs(def, &effective_mapping, payload, headers) {
            Ok(m) => m,
            Err(err) => {
                let _ = update_inbound_delivery_row(
                    &db,
                    delivery_record_id,
                    WORKFLOW_DELIVERY_STATUS_REJECTED_INPUTS,
                    None,
                    None,
                    None,
                    Some(&err),
                )
                .await;
                return InboundWorkflowWebhookOutcome {
                    http_status: 422,
                    status: WORKFLOW_DELIVERY_STATUS_REJECTED_INPUTS.to_string(),
                    signature_status: signature_status.to_string(),
                    delivery_record_id: Some(delivery_record_id.to_string()),
                    endpoint_id: Some(endpoint.id.clone()),
                    workflow_id: Some(endpoint.workflow_id.clone()),
                    workflow_slug: endpoint.workflow_slug.clone(),
                    delivery_id,
                    run_id: None,
                    session_id: None,
                    mapped_inputs: None,
                    replayed_from_id,
                    error: Some(err),
                    code: None,
                    details: None,
                    duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
                };
            }
        };

    let raw_mapped_json = serde_json::to_string(&raw_mapped).ok();
    let resolved_inputs = match validate_and_resolve_inputs(def, &raw_mapped, None) {
        Ok(r) => r,
        Err(err) => {
            let _ = update_inbound_delivery_row(
                &db,
                delivery_record_id,
                WORKFLOW_DELIVERY_STATUS_REJECTED_INPUTS,
                raw_mapped_json.as_deref(),
                None,
                None,
                Some(&err),
            )
            .await;
            return InboundWorkflowWebhookOutcome {
                http_status: 422,
                status: WORKFLOW_DELIVERY_STATUS_REJECTED_INPUTS.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: Some(delivery_record_id.to_string()),
                endpoint_id: Some(endpoint.id.clone()),
                workflow_id: Some(endpoint.workflow_id.clone()),
                workflow_slug: endpoint.workflow_slug.clone(),
                delivery_id,
                run_id: None,
                session_id: None,
                mapped_inputs: Some(raw_mapped),
                replayed_from_id,
                error: Some(err),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
    };

    let resolved_inputs_json = serde_json::to_string(&resolved_inputs).ok();
    let default_agent = resolve_project_default_agent(&db, endpoint.project_id.as_deref()).await;
    let session_title = format!(
        "[Webhook] {} ({})",
        workflow_name,
        Utc::now().format("%Y-%m-%d %H:%M")
    );
    let session = match service::create_session(
        &db,
        endpoint.project_id.clone(),
        session_title,
        default_agent,
    )
    .await
    {
        Ok(s) => s,
        Err(err) => {
            let reason = format!("Failed to create workflow webhook session: {}", err);
            let _ = update_inbound_delivery_row(
                &db,
                delivery_record_id,
                WORKFLOW_DELIVERY_STATUS_FAILED,
                resolved_inputs_json.as_deref(),
                None,
                None,
                Some(&reason),
            )
            .await;
            return InboundWorkflowWebhookOutcome {
                http_status: 500,
                status: WORKFLOW_DELIVERY_STATUS_FAILED.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: Some(delivery_record_id.to_string()),
                endpoint_id: Some(endpoint.id.clone()),
                workflow_id: Some(endpoint.workflow_id.clone()),
                workflow_slug: endpoint.workflow_slug.clone(),
                delivery_id,
                run_id: None,
                session_id: None,
                mapped_inputs: Some(resolved_inputs),
                replayed_from_id,
                error: Some(reason),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            };
        }
    };

    let launch_input = StartWorkflowRunInput {
        session_id: session.id.clone(),
        workflow_id: endpoint.workflow_id.clone(),
        inputs: resolved_inputs.clone(),
        project_id: endpoint.project_id.clone(),
        preset_id: None,
        worker_node_id: None,
        goal_override: None,
        agent_connection_id: None,
        config_options: None,
        binding_policy_override: None,
        working_dir: None,
    };

    match start_workflow_run_detailed(sink, db.clone(), Arc::clone(&acp_manager), launch_input).await {
        Ok(started) => {
            let super::compiler::StartedWorkflowRun {
                run,
                binding_report,
                binding_warnings,
                ..
            } = started;
            let _ = update_inbound_delivery_row(
                &db,
                delivery_record_id,
                WORKFLOW_DELIVERY_STATUS_ACCEPTED,
                resolved_inputs_json.as_deref(),
                Some(&run.id),
                Some(&session.id),
                None,
            )
            .await;
            InboundWorkflowWebhookOutcome {
                http_status: 202,
                status: WORKFLOW_DELIVERY_STATUS_ACCEPTED.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: Some(delivery_record_id.to_string()),
                endpoint_id: Some(endpoint.id.clone()),
                workflow_id: Some(endpoint.workflow_id.clone()),
                workflow_slug: endpoint.workflow_slug.clone(),
                delivery_id,
                run_id: Some(run.id),
                session_id: Some(session.id),
                mapped_inputs: Some(resolved_inputs),
                replayed_from_id,
                error: None,
                code: None,
                details: None,
                duplicate: false,
                binding_report,
                binding_warnings,
            }
        }
        Err(err)
            if err.is_binding_unresolved()
                || err.code == super::binding_policy::CODE_TARGET_NODE_NOT_FOUND =>
        {
            // Headless triggers are strict by default: unresolved bindings/targets are
            // a non-retryable 422 (`rejected_bindings`) with structured per-actor details,
            // and no workflow run row is persisted.
            // The synthetic `[Webhook] …` session above was created before launch
            // validation; roll it back so rejected deliveries never leave empty
            // orphan sessions behind (mirrors `app_start_workflow` #438).
            rollback_created_webhook_session(&db, &acp_manager, &session.id).await;
            let delivery_error = format!("{}: {}", err.code, err.message);
            let _ = update_inbound_delivery_row(
                &db,
                delivery_record_id,
                WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS,
                resolved_inputs_json.as_deref(),
                None,
                None,
                Some(&delivery_error),
            )
            .await;
            InboundWorkflowWebhookOutcome {
                http_status: 422,
                status: WORKFLOW_DELIVERY_STATUS_REJECTED_BINDINGS.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: Some(delivery_record_id.to_string()),
                endpoint_id: Some(endpoint.id.clone()),
                workflow_id: Some(endpoint.workflow_id.clone()),
                workflow_slug: endpoint.workflow_slug.clone(),
                delivery_id,
                run_id: None,
                session_id: None,
                mapped_inputs: Some(resolved_inputs),
                replayed_from_id,
                error: Some(err.message),
                code: Some(err.code),
                details: Some(err.details),
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            }
        }
        Err(err) => {
            rollback_created_webhook_session(&db, &acp_manager, &session.id).await;
            let reason = format!("Failed to start workflow run: {}", err);
            let _ = update_inbound_delivery_row(
                &db,
                delivery_record_id,
                WORKFLOW_DELIVERY_STATUS_FAILED,
                resolved_inputs_json.as_deref(),
                None,
                None,
                Some(&reason),
            )
            .await;
            InboundWorkflowWebhookOutcome {
                http_status: 500,
                status: WORKFLOW_DELIVERY_STATUS_FAILED.to_string(),
                signature_status: signature_status.to_string(),
                delivery_record_id: Some(delivery_record_id.to_string()),
                endpoint_id: Some(endpoint.id.clone()),
                workflow_id: Some(endpoint.workflow_id.clone()),
                workflow_slug: endpoint.workflow_slug.clone(),
                delivery_id,
                run_id: None,
                session_id: None,
                mapped_inputs: Some(resolved_inputs),
                replayed_from_id,
                error: Some(reason),
                code: None,
                details: None,
                duplicate: false,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            }
        }
    }
}

/// Best-effort rollback for the synthetic `[Webhook] …` session created by
/// [`launch_workflow_for_delivery`] when the workflow launch is rejected or fails
/// before returning. Only called with the fresh session id created for this
/// delivery, so accepted/replayed deliveries keep their session.
async fn rollback_created_webhook_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_id: &str,
) {
    if let Err(err) = service::delete_session(db, acp_manager, session_id.to_string()).await {
        eprintln!(
            "[helix] Warning: failed to roll back workflow webhook session '{}' after rejected launch: {}",
            session_id, err
        );
    }
}

/// Replays a previously persisted inbound workflow webhook delivery by creating a new linked
/// delivery record (`replayed_from_id = Some(original.id)`, `delivery_id = None`) and launching
/// a new workflow run.
pub async fn replay_workflow_webhook_delivery(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    sink: Option<Arc<dyn EventSink>>,
    delivery_record_id: &str,
) -> Result<InboundWorkflowWebhookOutcome, String> {
    let original = get_workflow_webhook_delivery(&db, delivery_record_id).await?;
    let endpoint = get_workflow_webhook_endpoint(&db, &original.endpoint_id).await?;
    let wf_record = resolve_workflow_for_endpoint(&db, &endpoint).await?;
    let def = wf_record.definition.clone().ok_or_else(|| {
        format!(
            "Workflow '{}' does not have a valid parsed definition",
            endpoint.workflow_slug
        )
    })?;

    let payload: Value = serde_json::from_str(&original.payload_json)
        .map_err(|e| format!("Original delivery payload is not valid JSON: {}", e))?;
    let stored_headers: HashMap<String, String> =
        serde_json::from_str(&original.request_headers_json).unwrap_or_default();

    let new_delivery_id = insert_inbound_delivery_row(
        &db,
        &endpoint.id,
        &endpoint.workflow_slug,
        None,
        WORKFLOW_DELIVERY_STATUS_PROCESSING,
        SIGNATURE_STATUS_REPLAYED,
        &original.request_headers_json,
        &original.payload_json,
        None,
        None,
        None,
        None,
        Some(&original.id),
    )
    .await
    .map_err(|e| format!("Failed to create replayed delivery row: {}", e))?;

    let outcome = launch_workflow_for_delivery(
        db,
        acp_manager,
        sink,
        &endpoint,
        &wf_record.summary.name,
        &def,
        &new_delivery_id,
        SIGNATURE_STATUS_REPLAYED,
        None,
        Some(original.id),
        &stored_headers,
        &payload,
    )
    .await;

    Ok(outcome)
}

// ---------------------------------------------------------------------------
// Outbound Delivery Engine (HMAC-SHA256 Signed + Bounded Exponential Backoff)
// ---------------------------------------------------------------------------

fn webhook_subscribes_to_event(webhook: &WorkflowOutboundWebhook, event_type: &str) -> bool {
    let events: Vec<String> = serde_json::from_str(&webhook.events_json).unwrap_or_default();
    if events.is_empty() {
        return true;
    }
    events
        .iter()
        .any(|e| e == "*" || e.eq_ignore_ascii_case(event_type))
}

fn is_retryable_http_status(status: u16) -> bool {
    status == 408 || status == 429 || (500..=599).contains(&status)
}

async fn resolve_run_project_id(db: &Db, session_id: &str) -> Option<String> {
    query_scalar::<_, Option<String>>("SELECT project_id FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .flatten()
}

fn build_outbound_event_payload(
    event_type: &str,
    delivery_id: &str,
    timestamp: DateTime<Utc>,
    project_id: Option<&str>,
    run: &TeamworkRun,
    task_id: Option<&str>,
    data: &Value,
) -> Value {
    json!({
        "event": event_type,
        "deliveryId": delivery_id,
        "timestamp": timestamp.to_rfc3339(),
        "projectId": project_id,
        "run": {
            "id": run.id,
            "sessionId": run.session_id,
            "status": run.status,
            "executionMode": run.execution_mode,
            "workflowId": run.workflow_id,
            "workflowSlug": run.workflow_slug,
            "workflowVersion": run.workflow_version,
            "goalPrompt": run.goal_prompt,
            "error": run.error,
        },
        "taskId": task_id,
        "data": data,
    })
}

async fn deliver_single_outbound_webhook(
    db: &Db,
    secret_store: &SecretStore,
    client: &reqwest::Client,
    webhook: &WorkflowOutboundWebhook,
    event_type: &str,
    project_id: Option<&str>,
    run: &TeamworkRun,
    task_id: Option<&str>,
    data: &Value,
    base_retry_delay: Duration,
) -> Result<WorkflowOutboundDelivery, String> {
    let delivery_id = Uuid::new_v4().to_string();
    let created_at = Utc::now();
    let payload_val = build_outbound_event_payload(
        event_type,
        &delivery_id,
        created_at,
        project_id,
        run,
        task_id,
        data,
    );
    let payload_json = serde_json::to_string(&payload_val).map_err(|e| e.to_string())?;

    query(
        "INSERT INTO workflow_outbound_deliveries (
            id, webhook_id, event_type, run_id, task_id, payload_json,
            status, attempt_count, last_http_status, last_error, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, NULL)",
    )
    .bind(&delivery_id)
    .bind(&webhook.id)
    .bind(event_type)
    .bind(&run.id)
    .bind(task_id)
    .bind(&payload_json)
    .bind(OUTBOUND_DELIVERY_STATUS_PENDING)
    .bind(&created_at)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let signing_secret: Option<Zeroizing<String>> = match webhook.secret_ref.as_deref() {
        Some(secret_ref) => resolve_secret_ref_value(db, secret_store, secret_ref)
            .await
            .unwrap_or(None),
        None => None,
    };

    let max_retries = webhook.max_retries.clamp(0, MAX_OUTBOUND_RETRIES) as u32;
    let max_attempts = 1 + max_retries;
    let payload_bytes = payload_json.as_bytes();
    let signature_header = signing_secret
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|sec| format!("sha256={}", compute_hmac_sha256_hex(sec, payload_bytes)));

    let mut attempt_count: i64 = 0;
    let mut last_http_status: Option<i64> = None;
    let mut last_error: Option<String> = None;
    let mut final_status = OUTBOUND_DELIVERY_STATUS_FAILED;

    for attempt in 0..max_attempts {
        if attempt > 0 {
            let factor = 1u64.checked_shl(attempt - 1).unwrap_or(u64::MAX);
            let backoff = base_retry_delay
                .saturating_mul(factor.min(64) as u32)
                .min(Duration::from_secs(30));
            if !backoff.is_zero() {
                tokio::time::sleep(backoff).await;
            }
        }

        attempt_count = (attempt + 1) as i64;
        // Delivery-time SSRF guard: reject literal hosts in denied ranges and hostnames that
        // resolve into those ranges before issuing any HTTP request.
        if let Err(reason) = validate_outbound_webhook_delivery_target(&webhook.url).await {
            last_http_status = None;
            last_error = Some(reason);
            break;
        }
        let ts_header = Utc::now().timestamp().to_string();

        let mut req = client
            .post(&webhook.url)
            .header("Content-Type", "application/json")
            .header("X-Helix-Event", event_type)
            .header("X-Helix-Delivery", &delivery_id)
            .header("X-Helix-Timestamp", &ts_header)
            .body(payload_json.clone());

        if let Some(ref sig) = signature_header {
            req = req.header("X-Helix-Signature-256", sig);
        }

        match req.send().await {
            Ok(resp) => {
                let code = resp.status().as_u16();
                last_http_status = Some(code as i64);
                if (200..300).contains(&code) {
                    final_status = OUTBOUND_DELIVERY_STATUS_DELIVERED;
                    last_error = None;
                    break;
                }
                let body_snippet = resp
                    .text()
                    .await
                    .ok()
                    .map(|t| t.trim().chars().take(240).collect::<String>())
                    .filter(|s| !s.is_empty());
                last_error = Some(match body_snippet {
                    Some(snippet) => format!("HTTP {}: {}", code, snippet),
                    None => format!("HTTP {}", code),
                });
                if !is_retryable_http_status(code) {
                    break;
                }
            }
            Err(err) => {
                last_http_status = None;
                last_error = Some(format!("HTTP transport error: {}", err));
            }
        }
    }

    let completed_at = Utc::now();
    query(
        "UPDATE workflow_outbound_deliveries
         SET status = ?, attempt_count = ?, last_http_status = ?, last_error = ?, completed_at = ?
         WHERE id = ?",
    )
    .bind(final_status)
    .bind(attempt_count)
    .bind(last_http_status)
    .bind(&last_error)
    .bind(&completed_at)
    .bind(&delivery_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    query_as::<_, WorkflowOutboundDelivery>(
        "SELECT * FROM workflow_outbound_deliveries WHERE id = ?",
    )
    .bind(&delivery_id)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())
}

/// Delivers a workflow lifecycle event to all matching enabled outbound webhook subscriptions
/// using a caller-specified exponential-backoff base retry delay.
pub async fn emit_workflow_outbound_event_with_retry_delay(
    db: &Db,
    secret_store: &SecretStore,
    event_type: &str,
    run: &TeamworkRun,
    task_id: Option<&str>,
    data: Value,
    base_retry_delay: Duration,
) -> Result<Vec<WorkflowOutboundDelivery>, String> {
    // Only emit workflow.* webhooks for actual workflow runs.
    if run.workflow_id.is_none() && run.workflow_slug.is_none() {
        return Ok(Vec::new());
    }

    let project_id = resolve_run_project_id(db, &run.session_id).await;
    let candidates: Vec<WorkflowOutboundWebhook> = match project_id.as_deref() {
        Some(pid) => query_as::<_, WorkflowOutboundWebhook>(
            "SELECT * FROM workflow_outbound_webhooks
             WHERE enabled = 1 AND (project_id IS NULL OR project_id = ?)
             ORDER BY created_at ASC",
        )
        .bind(pid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
        None => query_as::<_, WorkflowOutboundWebhook>(
            "SELECT * FROM workflow_outbound_webhooks
             WHERE enabled = 1 AND project_id IS NULL
             ORDER BY created_at ASC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
    };

    let matched: Vec<WorkflowOutboundWebhook> = candidates
        .into_iter()
        .filter(|wh| webhook_subscribes_to_event(wh, event_type))
        .collect();

    if matched.is_empty() {
        return Ok(Vec::new());
    }

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(OUTBOUND_CONNECT_TIMEOUT_SECS))
        .timeout(Duration::from_secs(OUTBOUND_REQUEST_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("Failed to construct outbound webhook HTTP client: {}", e))?;

    let mut results = Vec::with_capacity(matched.len());
    for webhook in &matched {
        if let Ok(delivery) = deliver_single_outbound_webhook(
            db,
            secret_store,
            &client,
            webhook,
            event_type,
            project_id.as_deref(),
            run,
            task_id,
            &data,
            base_retry_delay,
        )
        .await
        {
            results.push(delivery);
        }
    }

    Ok(results)
}

/// Delivers a workflow lifecycle event using the configured default exponential-backoff base delay.
pub async fn emit_workflow_outbound_event(
    db: &Db,
    secret_store: &SecretStore,
    event_type: &str,
    run: &TeamworkRun,
    task_id: Option<&str>,
    data: Value,
) -> Result<Vec<WorkflowOutboundDelivery>, String> {
    emit_workflow_outbound_event_with_retry_delay(
        db,
        secret_store,
        event_type,
        run,
        task_id,
        data,
        outbound_retry_base_delay(),
    )
    .await
}

/// Asynchronously spawns outbound workflow webhook delivery without blocking DAG execution.
pub fn spawn_workflow_outbound_event(
    db: Db,
    secret_store: Arc<SecretStore>,
    event_type: &'static str,
    run: TeamworkRun,
    task_id: Option<String>,
    data: Value,
) {
    if run.workflow_id.is_none() && run.workflow_slug.is_none() {
        return;
    }
    tokio::spawn(async move {
        let _ = emit_workflow_outbound_event(
            &db,
            &secret_store,
            event_type,
            &run,
            task_id.as_deref(),
            data,
        )
        .await;
    });
}
