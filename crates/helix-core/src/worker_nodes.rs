use std::collections::HashMap;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{query, query_as};
use uuid::Uuid;

use crate::acp::protocol::SessionConfigOption;
use crate::db::Db;
use crate::host_resources::{self, DiskSpaceInfo, HostResourceMetrics};
use crate::models::AgentConnection;
use crate::secrets::SecretStore;
use crate::service::AcpSessionManager;

pub const WORKER_KIND_REMOTE_HELIX: &str = "remote_helix";
pub const WORKER_KIND_CONTAINER_PROFILE: &str = "container_profile";
pub const WORKER_KIND_SSH_REMOTE: &str = "ssh_remote";

pub const SYNC_STRATEGY_GIT_REMOTE: &str = "git_remote";
pub const SYNC_STRATEGY_GIT_BUNDLE: &str = "git_bundle";
pub const SYNC_STRATEGY_NONE: &str = "none";

pub const COORDINATOR_ADVERTISE_URL_KEY: &str = "coordinator_advertise_url";
pub const SERVER_ENVIRONMENT_ID_KEY: &str = "server_environment_id";
pub const WORKER_MAX_PERMISSION_MODE_KEY: &str = "worker_max_permission_mode";

pub const PERMISSION_MODE_DENY_ALL: &str = "deny_all";
pub const PERMISSION_MODE_READ_ONLY: &str = "read_only";
pub const PERMISSION_MODE_ASK: &str = "ask";
pub const PERMISSION_MODE_ALLOW_ALL: &str = "allow_all";

#[derive(Debug, Clone, sqlx::FromRow)]
struct WorkerNodeRow {
    id: String,
    name: String,
    kind: String,
    url: String,
    auth_token_ciphertext: Option<Vec<u8>>,
    auth_token_nonce: Option<Vec<u8>>,
    device_id: Option<String>,
    environment_id: Option<String>,
    max_permission_mode: String,
    os: Option<String>,
    arch: Option<String>,
    version: Option<String>,
    labels_json: String,
    default_agent_connection_id: Option<String>,
    config_json: String,
    propagate_skills: bool,
    enabled: bool,
    last_seen_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerNode {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub url: String,
    pub has_token: bool,
    pub device_id: Option<String>,
    pub environment_id: Option<String>,
    pub max_permission_mode: String,
    pub os: Option<String>,
    pub arch: Option<String>,
    pub version: Option<String>,
    pub labels: Vec<String>,
    pub default_agent_connection_id: Option<String>,
    pub config_json: String,
    #[serde(default)]
    pub propagate_skills: bool,
    pub enabled: bool,
    pub last_seen_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

impl From<WorkerNodeRow> for WorkerNode {
    fn from(row: WorkerNodeRow) -> Self {
        let has_token = row
            .auth_token_ciphertext
            .as_ref()
            .map(|c| !c.is_empty())
            .unwrap_or(false)
            && row
                .auth_token_nonce
                .as_ref()
                .map(|n| !n.is_empty())
                .unwrap_or(false);
        let labels: Vec<String> = serde_json::from_str(&row.labels_json).unwrap_or_default();
        Self {
            id: row.id,
            name: row.name,
            kind: row.kind,
            url: row.url,
            has_token,
            device_id: row.device_id,
            environment_id: row.environment_id,
            max_permission_mode: row.max_permission_mode,
            os: row.os,
            arch: row.arch,
            version: row.version,
            labels,
            default_agent_connection_id: row.default_agent_connection_id,
            config_json: row.config_json,
            propagate_skills: row.propagate_skills,
            enabled: row.enabled,
            last_seen_at: row.last_seen_at,
            created_at: row.created_at,
            updated_at: row.updated_at,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertWorkerNodeInput {
    pub name: String,
    #[serde(default = "default_worker_kind")]
    pub kind: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub auth_token: Option<String>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub pairing_code: Option<String>,
    #[serde(default)]
    pub environment_id: Option<String>,
    #[serde(default)]
    pub max_permission_mode: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub default_agent_connection_id: Option<String>,
    #[serde(default = "default_empty_json_object")]
    pub config_json: String,
    #[serde(default)]
    pub propagate_skills: bool,
    #[serde(default = "default_enabled")]
    pub enabled: bool,
}

fn default_worker_kind() -> String {
    WORKER_KIND_REMOTE_HELIX.to_string()
}

fn default_empty_json_object() -> String {
    "{}".to_string()
}

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ProjectNodeMapping {
    pub id: String,
    pub project_id: String,
    pub node_id: String,
    pub remote_working_dir: String,
    pub sync_strategy: String,
    pub remote_agent_connection_id: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertProjectNodeMappingInput {
    pub project_id: String,
    pub node_id: String,
    pub remote_working_dir: String,
    #[serde(default = "default_sync_strategy")]
    pub sync_strategy: String,
    #[serde(default)]
    pub remote_agent_connection_id: Option<String>,
}

fn default_sync_strategy() -> String {
    SYNC_STRATEGY_GIT_REMOTE.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAgentSummary {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub is_default: bool,
}

/// Worker-local agent connection summary returned by `list_worker_agent_connections`
/// (and the peer `list_agent_connections` RPC) for remote-target pickers.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerAgentConnectionSummary {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub kind: Option<String>,
    pub is_default: bool,
}

/// Live host + workstream telemetry reported by a `helix-server` worker node.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkerTelemetry {
    pub cpu_usage_percent: f32,
    #[serde(default)]
    pub cpu_cores: usize,
    pub ram_used_bytes: u64,
    #[serde(default)]
    pub ram_available_bytes: u64,
    pub ram_total_bytes: u64,
    #[serde(default)]
    pub ram_used_gb: f64,
    #[serde(default)]
    pub ram_total_gb: f64,
    pub ram_used_percent: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_free_gb: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_total_gb: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_mount: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_available_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_total_bytes: Option<u64>,
    #[serde(default)]
    pub active_sessions: usize,
    #[serde(default)]
    pub active_workstreams: usize,
    #[serde(default)]
    pub queued_workstreams: usize,
    pub collected_at: String,
}

impl RemoteWorkerTelemetry {
    pub fn from_host_metrics(
        metrics: HostResourceMetrics,
        active_sessions: usize,
        active_workstreams: usize,
        queued_workstreams: usize,
    ) -> Self {
        let (disk_free_gb, disk_total_gb, disk_mount, disk_available_bytes, disk_total_bytes) =
            match metrics.disk {
                Some(d) => (
                    Some(d.available_gb),
                    Some(d.total_gb),
                    Some(d.mount_label),
                    Some(d.available_bytes),
                    Some(d.total_bytes),
                ),
                None => (None, None, None, None, None),
            };
        Self {
            cpu_usage_percent: metrics.cpu_usage_percent,
            cpu_cores: metrics.cpu_cores,
            ram_used_bytes: metrics.ram_used_bytes,
            ram_available_bytes: metrics.ram_available_bytes,
            ram_total_bytes: metrics.ram_total_bytes,
            ram_used_gb: metrics.ram_used_gb,
            ram_total_gb: metrics.ram_total_gb,
            ram_used_percent: metrics.ram_used_percent,
            disk_free_gb,
            disk_total_gb,
            disk_mount,
            disk_available_bytes,
            disk_total_bytes,
            active_sessions,
            active_workstreams,
            queued_workstreams,
            collected_at: Utc::now().to_rfc3339(),
        }
    }

    pub fn disk_info(&self) -> Option<DiskSpaceInfo> {
        let mount = self
            .disk_mount
            .clone()
            .unwrap_or_else(|| "/".to_string());
        if let (Some(avail_bytes), Some(total_bytes)) =
            (self.disk_available_bytes, self.disk_total_bytes)
        {
            return Some(DiskSpaceInfo::from_raw(mount, avail_bytes, total_bytes));
        }
        let free_gb = self.disk_free_gb?;
        let total_gb = self.disk_total_gb.unwrap_or(free_gb);
        const BYTES_PER_GIB_F64: f64 = 1024.0 * 1024.0 * 1024.0;
        let avail_bytes = (free_gb.max(0.0) * BYTES_PER_GIB_F64).round() as u64;
        let total_bytes = (total_gb.max(0.0) * BYTES_PER_GIB_F64).round() as u64;
        Some(DiskSpaceInfo {
            mount_label: mount,
            available_bytes: avail_bytes,
            total_bytes: total_bytes.max(avail_bytes),
            available_gb: free_gb,
            total_gb: total_gb.max(free_gb),
        })
    }

    pub fn to_host_resource_metrics(&self) -> HostResourceMetrics {
        let mut metrics = HostResourceMetrics::from_raw(
            self.cpu_usage_percent,
            self.cpu_cores,
            self.ram_total_bytes,
            self.ram_used_bytes,
            self.ram_available_bytes,
        );
        if self.ram_used_gb > 0.0 {
            metrics.ram_used_gb = self.ram_used_gb;
        }
        if self.ram_total_gb > 0.0 {
            metrics.ram_total_gb = self.ram_total_gb;
        }
        metrics.with_disk(self.disk_info())
    }
}

/// Combined live telemetry + remote-worker queue/concurrency status for a single worker node.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerNodeTelemetryStatus {
    pub node_id: String,
    pub online: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<RemoteWorkerTelemetry>,
    pub active_workstreams: usize,
    /// Worker-reported queued local workstreams (the coordinator never queues remote work).
    pub queued_workstreams: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
struct CachedWorkerTelemetryEntry {
    telemetry: RemoteWorkerTelemetry,
    fetched_at: Instant,
}

/// In-memory coordinator cache for remote worker live telemetry.
#[derive(Debug, Default)]
pub struct WorkerTelemetryCache {
    entries: StdMutex<HashMap<String, CachedWorkerTelemetryEntry>>,
}

impl WorkerTelemetryCache {
    pub fn new() -> Self {
        Self {
            entries: StdMutex::new(HashMap::new()),
        }
    }

    pub fn set(&self, node_id: &str, telemetry: RemoteWorkerTelemetry) {
        if let Ok(mut map) = self.entries.lock() {
            map.insert(
                node_id.to_string(),
                CachedWorkerTelemetryEntry {
                    telemetry,
                    fetched_at: Instant::now(),
                },
            );
        }
    }

    pub fn get(&self, node_id: &str) -> Option<RemoteWorkerTelemetry> {
        self.entries
            .lock()
            .ok()
            .and_then(|map| map.get(node_id).map(|e| e.telemetry.clone()))
    }

    pub fn get_fresh(&self, node_id: &str, max_age: Duration) -> Option<RemoteWorkerTelemetry> {
        self.entries.lock().ok().and_then(|map| {
            map.get(node_id).and_then(|e| {
                if e.fetched_at.elapsed() <= max_age {
                    Some(e.telemetry.clone())
                } else {
                    None
                }
            })
        })
    }

    pub fn remove(&self, node_id: &str) {
        if let Ok(mut map) = self.entries.lock() {
            map.remove(node_id);
        }
    }

    pub fn snapshot_all(&self) -> HashMap<String, RemoteWorkerTelemetry> {
        self.entries
            .lock()
            .ok()
            .map(|map| {
                map.iter()
                    .map(|(k, v)| (k.clone(), v.telemetry.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// Collect live telemetry for this host (`helix-server` acting as a remote worker).
pub async fn collect_local_worker_telemetry(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
) -> RemoteWorkerTelemetry {
    let metrics = acp_manager
        .map(|m| m.workstream_governor.sample_metrics())
        .unwrap_or_else(|| host_resources::shared_sampler().sample());
    let active_workstreams = host_resources::count_active_local_workstreams(db, acp_manager).await;
    let active_sessions = acp_manager
        .and_then(|m| m.active_turns.lock().ok().map(|g| g.len()))
        .unwrap_or(0)
        .max(active_workstreams);
    let queued_workstreams = acp_manager
        .map(|m| m.workstream_governor.queued_count())
        .unwrap_or(0);
    RemoteWorkerTelemetry::from_host_metrics(
        metrics,
        active_sessions,
        active_workstreams,
        queued_workstreams,
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkerCapabilities {
    #[serde(default)]
    pub environment_id: Option<String>,
    pub os: String,
    pub arch: String,
    pub version: String,
    pub git_available: bool,
    pub agents: Vec<RemoteAgentSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<RemoteWorkerTelemetry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerNodeProbeResult {
    pub node: WorkerNode,
    pub online: bool,
    pub capabilities: Option<WorkerCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<RemoteWorkerTelemetry>,
    pub error: Option<String>,
}

pub fn normalize_node_url(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

fn validate_kind(kind: &str) -> Result<String, String> {
    let clean = kind.trim();
    match clean {
        WORKER_KIND_REMOTE_HELIX | WORKER_KIND_CONTAINER_PROFILE | WORKER_KIND_SSH_REMOTE => {
            Ok(clean.to_string())
        }
        "" => Ok(WORKER_KIND_REMOTE_HELIX.to_string()),
        other => Err(format!(
            "Unsupported worker node kind '{}'. Expected '{}', '{}', or '{}'.",
            other, WORKER_KIND_REMOTE_HELIX, WORKER_KIND_CONTAINER_PROFILE, WORKER_KIND_SSH_REMOTE
        )),
    }
}

fn validate_sync_strategy(strategy: &str) -> Result<String, String> {
    let clean = strategy.trim();
    match clean {
        SYNC_STRATEGY_GIT_REMOTE | SYNC_STRATEGY_GIT_BUNDLE | SYNC_STRATEGY_NONE => {
            Ok(clean.to_string())
        }
        "" => Ok(SYNC_STRATEGY_GIT_REMOTE.to_string()),
        other => Err(format!(
            "Unsupported sync strategy '{}'. Expected '{}', '{}', or '{}'.",
            other, SYNC_STRATEGY_GIT_REMOTE, SYNC_STRATEGY_GIT_BUNDLE, SYNC_STRATEGY_NONE
        )),
    }
}

pub fn validate_permission_mode(mode: &str) -> Result<String, String> {
    let clean = mode.trim().to_ascii_lowercase();
    match clean.as_str() {
        "" | PERMISSION_MODE_ALLOW_ALL => Ok(PERMISSION_MODE_ALLOW_ALL.to_string()),
        PERMISSION_MODE_ASK => Ok(PERMISSION_MODE_ASK.to_string()),
        PERMISSION_MODE_READ_ONLY => Ok(PERMISSION_MODE_READ_ONLY.to_string()),
        PERMISSION_MODE_DENY_ALL => Ok(PERMISSION_MODE_DENY_ALL.to_string()),
        other => Err(format!(
            "Unsupported permission mode '{}'. Expected '{}', '{}', '{}', or '{}'.",
            other,
            PERMISSION_MODE_ALLOW_ALL,
            PERMISSION_MODE_ASK,
            PERMISSION_MODE_READ_ONLY,
            PERMISSION_MODE_DENY_ALL
        )),
    }
}

fn permission_mode_rank(mode: &str) -> u8 {
    match mode.trim().to_ascii_lowercase().as_str() {
        PERMISSION_MODE_DENY_ALL => 0,
        PERMISSION_MODE_READ_ONLY => 1,
        PERMISSION_MODE_ASK => 2,
        PERMISSION_MODE_ALLOW_ALL => 3,
        // Never fail open on unknown modes.
        _ => 2,
    }
}

fn permission_mode_from_rank(rank: u8) -> &'static str {
    match rank {
        0 => PERMISSION_MODE_DENY_ALL,
        1 => PERMISSION_MODE_READ_ONLY,
        2 => PERMISSION_MODE_ASK,
        _ => PERMISSION_MODE_ALLOW_ALL,
    }
}

/// Clamp `requested` permission mode so it never exceeds `ceiling`.
/// Ordering (most restrictive to least restrictive): `deny_all < read_only < ask < allow_all`.
pub fn clamp_permission_mode(requested: &str, ceiling: &str) -> String {
    let r = permission_mode_rank(requested);
    let c = permission_mode_rank(ceiling);
    permission_mode_from_rank(r.min(c)).to_string()
}

/// Verify a peer's reported `environment_id` against the pinned `environment_id` on a `WorkerNode`.
///
/// - If `pinned` is `Some`: fails fast when `reported` is missing or differs.
/// - If `pinned` is `None` and `reported` is `Some(id)`: returns `Ok(Some(id))` so the caller can pin it (TOFU).
/// - If both are `None`: returns `Ok(None)` for backwards compatibility with legacy peers.
pub fn verify_environment_id(
    node_name: &str,
    pinned: Option<&str>,
    reported: Option<&str>,
) -> Result<Option<String>, String> {
    let clean_pinned = pinned.map(str::trim).filter(|s| !s.is_empty());
    let clean_reported = reported.map(str::trim).filter(|s| !s.is_empty());

    match (clean_pinned, clean_reported) {
        (Some(expected), Some(actual)) => {
            if actual == expected {
                Ok(None)
            } else {
                Err(format!(
                    "Worker node '{}' environment_id mismatch: expected '{}', got '{}'. Refusing to connect (host identity changed).",
                    node_name, expected, actual
                ))
            }
        }
        (Some(expected), None) => Err(format!(
            "Worker node '{}' is pinned to environment_id '{}' but peer did not report an environment_id.",
            node_name, expected
        )),
        (None, Some(actual)) => Ok(Some(actual.to_string())),
        (None, None) => Ok(None),
    }
}

/// Return the stable, persistent `environment_id` UUID for this `helix-server` instance,
/// generating and persisting it in `app_settings` on first call.
pub async fn get_or_create_environment_id(db: &Db) -> Result<String, String> {
    if let Some(existing) = crate::service::get_app_setting(db, SERVER_ENVIRONMENT_ID_KEY)
        .await
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Ok(existing);
    }
    let new_id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    query("INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)")
        .bind(SERVER_ENVIRONMENT_ID_KEY)
        .bind(&new_id)
        .bind(&now)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    crate::service::get_app_setting(db, SERVER_ENVIRONMENT_ID_KEY)
        .await
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Failed to persist server_environment_id".to_string())
}

/// Persist a newly pinned `environment_id` on a `worker_nodes` row (only if not already set).
pub async fn pin_worker_node_environment_id(
    db: &Db,
    node_id: &str,
    environment_id: &str,
) -> Result<(), String> {
    let clean = environment_id.trim();
    if clean.is_empty() {
        return Ok(());
    }
    let now = Utc::now();
    query(
        "UPDATE worker_nodes SET environment_id = COALESCE(environment_id, ?), updated_at = ? WHERE id = ?",
    )
    .bind(clean)
    .bind(&now)
    .bind(node_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Resolve an optional peer-local `max_permission_mode` ceiling from `HELIX_WORKER_MAX_PERMISSION_MODE`
/// or `app_settings` (`worker_max_permission_mode`).
pub async fn resolve_local_worker_max_permission_mode(db: &Db) -> Option<String> {
    if let Ok(env_val) = std::env::var("HELIX_WORKER_MAX_PERMISSION_MODE") {
        let trimmed = env_val.trim();
        if !trimmed.is_empty() {
            if let Ok(valid) = validate_permission_mode(trimmed) {
                return Some(valid);
            }
        }
    }
    if let Some(val) = crate::service::get_app_setting(db, WORKER_MAX_PERMISSION_MODE_KEY).await {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            if let Ok(valid) = validate_permission_mode(trimmed) {
                return Some(valid);
            }
        }
    }
    None
}

fn normalize_labels(labels: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in labels {
        let clean = raw.trim().to_lowercase();
        if !clean.is_empty() && !out.contains(&clean) {
            out.push(clean);
        }
    }
    out
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairApiResponse {
    token: String,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    environment_id: Option<String>,
    #[serde(default)]
    os: Option<String>,
    #[serde(default)]
    arch: Option<String>,
    #[serde(default)]
    version: Option<String>,
}

async fn exchange_pairing_code(
    base_url: &str,
    code: &str,
    node_name: &str,
) -> Result<PairApiResponse, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    let device_id = format!("helix-coord-{}", Uuid::new_v4());
    let device_name = format!("Helix Coordinator ({})", node_name);
    let endpoint = format!("{}/api/auth/pair", base_url);

    let resp = client
        .post(&endpoint)
        .json(&json!({
            "code": code.trim(),
            "deviceId": device_id,
            "deviceName": device_name,
        }))
        .send()
        .await
        .map_err(|e| format!("Failed to reach peer at {}: {}", endpoint, e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("Peer pairing failed ({}): {}", status, body));
    }

    resp.json::<PairApiResponse>()
        .await
        .map_err(|e| format!("Invalid pairing response from peer: {}", e))
}

pub async fn list_worker_nodes(db: &Db) -> Result<Vec<WorkerNode>, String> {
    let rows = query_as::<_, WorkerNodeRow>(
        "SELECT * FROM worker_nodes ORDER BY name COLLATE NOCASE ASC, created_at ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(rows.into_iter().map(WorkerNode::from).collect())
}

pub async fn get_worker_node(db: &Db, id: &str) -> Result<WorkerNode, String> {
    let row = query_as::<_, WorkerNodeRow>("SELECT * FROM worker_nodes WHERE id = ?")
        .bind(id)
        .fetch_one(db)
        .await
        .map_err(|e| format!("Worker node not found: {}", e))?;
    Ok(WorkerNode::from(row))
}

pub async fn get_worker_node_token(
    db: &Db,
    secret_store: &SecretStore,
    id: &str,
) -> Result<Option<String>, String> {
    let row = query_as::<_, WorkerNodeRow>("SELECT * FROM worker_nodes WHERE id = ?")
        .bind(id)
        .fetch_one(db)
        .await
        .map_err(|e| format!("Worker node not found: {}", e))?;

    match (row.auth_token_ciphertext, row.auth_token_nonce) {
        (Some(ct), Some(nonce)) if !ct.is_empty() && !nonce.is_empty() => {
            let plain = secret_store.decrypt(&ct, &nonce)?;
            Ok(Some((*plain).clone()))
        }
        _ => Ok(None),
    }
}

pub async fn create_worker_node(
    db: &Db,
    secret_store: &SecretStore,
    input: UpsertWorkerNodeInput,
) -> Result<WorkerNode, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Worker node name cannot be empty".to_string());
    }
    let kind = validate_kind(&input.kind)?;
    let url = normalize_node_url(&input.url);
    if kind == WORKER_KIND_REMOTE_HELIX && url.is_empty() {
        return Err("Worker node URL is required for remote_helix nodes".to_string());
    }

    let mut resolved_token = input
        .auth_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let mut device_id = input
        .device_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let mut environment_id = input
        .environment_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let max_permission_mode = match input.max_permission_mode.as_deref() {
        Some(m) => validate_permission_mode(m)?,
        None => PERMISSION_MODE_ALLOW_ALL.to_string(),
    };
    let mut os: Option<String> = None;
    let mut arch: Option<String> = None;
    let mut version: Option<String> = None;
    let mut last_seen_at: Option<DateTime<Utc>> = None;

    if resolved_token.is_none() {
        if let Some(code) = input
            .pairing_code
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let paired = exchange_pairing_code(&url, code, &name).await?;
            if let Some(new_env) = verify_environment_id(
                &name,
                environment_id.as_deref(),
                paired.environment_id.as_deref(),
            )? {
                environment_id = Some(new_env);
            }
            resolved_token = Some(paired.token);
            if paired.device_id.is_some() {
                device_id = paired.device_id;
            }
            os = paired.os;
            arch = paired.arch;
            version = paired.version;
            last_seen_at = Some(Utc::now());
        }
    }

    let (ciphertext, nonce) = match resolved_token {
        Some(tok) => {
            let (ct, n) = secret_store.encrypt(&tok)?;
            (Some(ct), Some(n))
        }
        None => (None, None),
    };

    let labels = normalize_labels(&input.labels);
    let labels_json = serde_json::to_string(&labels).map_err(|e| e.to_string())?;
    let config_json = if input.config_json.trim().is_empty() {
        "{}".to_string()
    } else {
        serde_json::from_str::<serde_json::Value>(&input.config_json)
            .map_err(|e| format!("Invalid config JSON: {}", e))?;
        input.config_json.trim().to_string()
    };
    if kind == WORKER_KIND_SSH_REMOTE {
        crate::worker::SshWorkerConfig::from_json(&config_json)?;
    }

    let id = Uuid::new_v4().to_string();
    let now = Utc::now();

    query(
        r#"INSERT INTO worker_nodes (
            id, name, kind, url, auth_token_ciphertext, auth_token_nonce, device_id,
            environment_id, max_permission_mode,
            os, arch, version, labels_json, default_agent_connection_id,
            config_json, propagate_skills, enabled,
            last_seen_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"#,
    )
    .bind(&id)
    .bind(&name)
    .bind(&kind)
    .bind(&url)
    .bind(&ciphertext)
    .bind(&nonce)
    .bind(&device_id)
    .bind(&environment_id)
    .bind(&max_permission_mode)
    .bind(&os)
    .bind(&arch)
    .bind(&version)
    .bind(&labels_json)
    .bind(&input.default_agent_connection_id)
    .bind(&config_json)
    .bind(input.propagate_skills)
    .bind(input.enabled)
    .bind(&last_seen_at)
    .bind(&now)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    get_worker_node(db, &id).await
}

pub async fn update_worker_node(
    db: &Db,
    secret_store: &SecretStore,
    id: &str,
    input: UpsertWorkerNodeInput,
) -> Result<WorkerNode, String> {
    let existing = query_as::<_, WorkerNodeRow>("SELECT * FROM worker_nodes WHERE id = ?")
        .bind(id)
        .fetch_one(db)
        .await
        .map_err(|e| format!("Worker node not found: {}", e))?;

    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("Worker node name cannot be empty".to_string());
    }
    let kind = validate_kind(&input.kind)?;
    let url = normalize_node_url(&input.url);
    if kind == WORKER_KIND_REMOTE_HELIX && url.is_empty() {
        return Err("Worker node URL is required for remote_helix nodes".to_string());
    }

    let mut ciphertext = existing.auth_token_ciphertext;
    let mut nonce = existing.auth_token_nonce;
    let mut device_id = input
        .device_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or(existing.device_id);
    let mut environment_id = input
        .environment_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or(existing.environment_id);
    let max_permission_mode = match input.max_permission_mode.as_deref() {
        Some(m) => validate_permission_mode(m)?,
        None => existing.max_permission_mode,
    };
    let mut os = existing.os;
    let mut arch = existing.arch;
    let mut version = existing.version;
    let mut last_seen_at = existing.last_seen_at;

    if let Some(tok) = input
        .auth_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let (ct, n) = secret_store.encrypt(tok)?;
        ciphertext = Some(ct);
        nonce = Some(n);
    } else if let Some(code) = input
        .pairing_code
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let paired = exchange_pairing_code(&url, code, &name).await?;
        let (ct, n) = secret_store.encrypt(&paired.token)?;
        ciphertext = Some(ct);
        nonce = Some(n);
        if paired.device_id.is_some() {
            device_id = paired.device_id;
        }
        if paired.environment_id.is_some() {
            environment_id = paired.environment_id;
        }
        if paired.os.is_some() {
            os = paired.os;
        }
        if paired.arch.is_some() {
            arch = paired.arch;
        }
        if paired.version.is_some() {
            version = paired.version;
        }
        last_seen_at = Some(Utc::now());
    }

    let labels = normalize_labels(&input.labels);
    let labels_json = serde_json::to_string(&labels).map_err(|e| e.to_string())?;
    let config_json = if input.config_json.trim().is_empty() {
        "{}".to_string()
    } else {
        serde_json::from_str::<serde_json::Value>(&input.config_json)
            .map_err(|e| format!("Invalid config JSON: {}", e))?;
        input.config_json.trim().to_string()
    };
    if kind == WORKER_KIND_SSH_REMOTE {
        crate::worker::SshWorkerConfig::from_json(&config_json)?;
    }

    let now = Utc::now();
    query(
        r#"UPDATE worker_nodes SET
            name = ?, kind = ?, url = ?, auth_token_ciphertext = ?, auth_token_nonce = ?, device_id = ?,
            environment_id = ?, max_permission_mode = ?,
            os = ?, arch = ?, version = ?, labels_json = ?, default_agent_connection_id = ?,
            config_json = ?, propagate_skills = ?, enabled = ?,
            last_seen_at = ?, updated_at = ?
        WHERE id = ?"#,
    )
    .bind(&name)
    .bind(&kind)
    .bind(&url)
    .bind(&ciphertext)
    .bind(&nonce)
    .bind(&device_id)
    .bind(&environment_id)
    .bind(&max_permission_mode)
    .bind(&os)
    .bind(&arch)
    .bind(&version)
    .bind(&labels_json)
    .bind(&input.default_agent_connection_id)
    .bind(&config_json)
    .bind(input.propagate_skills)
    .bind(input.enabled)
    .bind(&last_seen_at)
    .bind(&now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    get_worker_node(db, id).await
}

pub async fn delete_worker_node(db: &Db, id: &str) -> Result<(), String> {
    query("DELETE FROM worker_nodes WHERE id = ?")
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn set_worker_node_propagate_skills(
    db: &Db,
    id: &str,
    propagate_skills: bool,
) -> Result<WorkerNode, String> {
    let now = Utc::now();
    let res = query("UPDATE worker_nodes SET propagate_skills = ?, updated_at = ? WHERE id = ?")
        .bind(propagate_skills)
        .bind(&now)
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    if res.rows_affected() == 0 {
        return Err(format!("Worker node '{}' not found", id));
    }
    get_worker_node(db, id).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HealthFallbackResponse {
    #[serde(default)]
    environment_id: Option<String>,
    #[serde(default)]
    os: Option<String>,
    #[serde(default)]
    arch: Option<String>,
    #[serde(default)]
    version: Option<String>,
}

pub async fn probe_worker_node(
    db: &Db,
    secret_store: &SecretStore,
    id: &str,
) -> Result<WorkerNodeProbeResult, String> {
    let ssh_manager = crate::worker::SshTunnelManager::default();
    probe_worker_node_with_ssh_and_cache(db, secret_store, id, &ssh_manager, None).await
}

pub async fn probe_worker_node_with_ssh_manager(
    db: &Db,
    secret_store: &SecretStore,
    id: &str,
    ssh_manager: &crate::worker::SshTunnelManager,
) -> Result<WorkerNodeProbeResult, String> {
    probe_worker_node_with_ssh_and_cache(db, secret_store, id, ssh_manager, None).await
}

pub async fn probe_worker_node_with_ssh_and_cache(
    db: &Db,
    secret_store: &SecretStore,
    id: &str,
    ssh_manager: &crate::worker::SshTunnelManager,
    telemetry_cache: Option<&WorkerTelemetryCache>,
) -> Result<WorkerNodeProbeResult, String> {
    let node = get_worker_node(db, id).await?;
    if node.kind == WORKER_KIND_SSH_REMOTE {
        let cfg = match crate::worker::SshWorkerConfig::from_json(&node.config_json) {
            Ok(c) => c,
            Err(err) => {
                return Ok(WorkerNodeProbeResult {
                    node,
                    online: false,
                    capabilities: None,
                    telemetry: None,
                    error: Some(err),
                });
            }
        };
        let stored_token = get_worker_node_token(db, secret_store, id).await?;
        let tunnel_key = format!("probe-{}", node.id);
        let handle = match ssh_manager
            .ensure_tunnel(&tunnel_key, &cfg, stored_token, node.device_id.clone())
            .await
        {
            Ok(h) => h,
            Err(err) => {
                return Ok(WorkerNodeProbeResult {
                    node,
                    online: false,
                    capabilities: None,
                    telemetry: None,
                    error: Some(err),
                });
            }
        };

        let result = probe_http_worker_endpoint(
            db,
            &node,
            &handle.base_url,
            Some(handle.token.as_str()),
            Some(handle.device_id.as_str()),
            telemetry_cache,
        )
        .await;
        let _ = ssh_manager.close_tunnel(&tunnel_key).await;
        return result;
    }

    if node.kind != WORKER_KIND_REMOTE_HELIX {
        return Ok(WorkerNodeProbeResult {
            node,
            online: false,
            capabilities: None,
            telemetry: None,
            error: Some(
                "Health probing is only supported for remote_helix and ssh_remote nodes"
                    .to_string(),
            ),
        });
    }

    let token = get_worker_node_token(db, secret_store, id).await?;
    probe_http_worker_endpoint(
        db,
        &node,
        &node.url,
        token.as_deref(),
        node.device_id.as_deref(),
        telemetry_cache,
    )
    .await
}

async fn probe_http_worker_endpoint(
    db: &Db,
    node: &WorkerNode,
    base_url: &str,
    token: Option<&str>,
    device_id: Option<&str>,
    telemetry_cache: Option<&WorkerTelemetryCache>,
) -> Result<WorkerNodeProbeResult, String> {
    let id = node.id.as_str();
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    let clean_base = base_url.trim().trim_end_matches('/');
    let caps_url = format!("{}/api/worker/capabilities", clean_base);
    let mut req = client.get(&caps_url);
    if let Some(tok) = token {
        req = req.header("Authorization", format!("Bearer {}", tok));
    }
    if let Some(dev_id) = device_id {
        req = req.header("X-Helix-Device-Id", dev_id);
    }

    match req.send().await {
        Ok(resp) if resp.status().is_success() => {
            let caps = resp
                .json::<WorkerCapabilities>()
                .await
                .map_err(|e| format!("Invalid capabilities payload: {}", e))?;
            let new_env_pin = match verify_environment_id(
                &node.name,
                node.environment_id.as_deref(),
                caps.environment_id.as_deref(),
            ) {
                Ok(pin) => pin,
                Err(mismatch_err) => {
                    return Ok(WorkerNodeProbeResult {
                        node: node.clone(),
                        online: false,
                        capabilities: Some(caps),
                        telemetry: None,
                        error: Some(mismatch_err),
                    });
                }
            };
            let telemetry = caps.telemetry.clone();
            if let (Some(cache), Some(tel)) = (telemetry_cache, &telemetry) {
                cache.set(id, tel.clone());
            }
            let now = Utc::now();
            let _ = query(
                "UPDATE worker_nodes SET environment_id = COALESCE(environment_id, ?), os = ?, arch = ?, version = ?, last_seen_at = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&new_env_pin)
            .bind(&caps.os)
            .bind(&caps.arch)
            .bind(&caps.version)
            .bind(&now)
            .bind(&now)
            .bind(id)
            .execute(db)
            .await;
            let updated = get_worker_node(db, id).await?;
            Ok(WorkerNodeProbeResult {
                node: updated,
                online: true,
                capabilities: Some(caps),
                telemetry,
                error: None,
            })
        }
        Ok(resp) if resp.status() == reqwest::StatusCode::NOT_FOUND => {
            // Peer may be an older helix-server without /api/worker/capabilities; fall back to /api/health.
            let health_url = format!("{}/api/health", clean_base);
            match client.get(&health_url).send().await {
                Ok(hresp) if hresp.status().is_success() => {
                    let h = hresp
                        .json::<HealthFallbackResponse>()
                        .await
                        .unwrap_or(HealthFallbackResponse {
                            environment_id: None,
                            os: None,
                            arch: None,
                            version: None,
                        });
                    let new_env_pin = match verify_environment_id(
                        &node.name,
                        node.environment_id.as_deref(),
                        h.environment_id.as_deref(),
                    ) {
                        Ok(pin) => pin,
                        Err(mismatch_err) => {
                            return Ok(WorkerNodeProbeResult {
                                node: node.clone(),
                                online: false,
                                capabilities: None,
                                telemetry: None,
                                error: Some(mismatch_err),
                            });
                        }
                    };
                    let now = Utc::now();
                    let _ = query(
                        "UPDATE worker_nodes SET environment_id = COALESCE(environment_id, ?), os = COALESCE(?, os), arch = COALESCE(?, arch), version = COALESCE(?, version), last_seen_at = ?, updated_at = ? WHERE id = ?",
                    )
                    .bind(&new_env_pin)
                    .bind(&h.os)
                    .bind(&h.arch)
                    .bind(&h.version)
                    .bind(&now)
                    .bind(&now)
                    .bind(id)
                    .execute(db)
                    .await;
                    let updated = get_worker_node(db, id).await?;
                    Ok(WorkerNodeProbeResult {
                        node: updated,
                        online: true,
                        capabilities: None,
                        telemetry: None,
                        error: Some(
                            "Peer is reachable but does not expose /api/worker/capabilities (update helix-server on peer).".to_string(),
                        ),
                    })
                }
                Ok(hresp) => Ok(WorkerNodeProbeResult {
                    node: node.clone(),
                    online: false,
                    capabilities: None,
                    telemetry: None,
                    error: Some(format!("Health check failed with HTTP {}", hresp.status())),
                }),
                Err(e) => Ok(WorkerNodeProbeResult {
                    node: node.clone(),
                    online: false,
                    capabilities: None,
                    telemetry: None,
                    error: Some(format!("Failed to reach peer: {}", e)),
                }),
            }
        }
        Ok(resp) => {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            Ok(WorkerNodeProbeResult {
                node: node.clone(),
                online: false,
                capabilities: None,
                telemetry: None,
                error: Some(format!("Peer returned HTTP {}: {}", status, body)),
            })
        }
        Err(e) => Ok(WorkerNodeProbeResult {
            node: node.clone(),
            online: false,
            capabilities: None,
            telemetry: None,
            error: Some(format!("Failed to connect to peer: {}", e)),
        }),
    }
}

/// Fetch live telemetry from a remote `helix-server` worker node via `GET /api/worker/telemetry`.
///
/// Gracefully returns `Ok(None)` when the remote worker is an older `helix-server` that does not
/// expose `/api/worker/telemetry` (HTTP 404/405/501) or for non-remote worker kinds.
pub async fn fetch_remote_worker_telemetry(
    db: &Db,
    secret_store: &SecretStore,
    node: &WorkerNode,
    telemetry_cache: Option<&WorkerTelemetryCache>,
    timeout: Duration,
) -> Result<Option<RemoteWorkerTelemetry>, String> {
    if node.kind != WORKER_KIND_REMOTE_HELIX {
        return Ok(None);
    }
    let clean_base = node.url.trim().trim_end_matches('/');
    if clean_base.is_empty() {
        return Ok(None);
    }

    let token = get_worker_node_token(db, secret_store, &node.id).await?;
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    let url = format!("{}/api/worker/telemetry", clean_base);
    let mut req = client.get(&url);
    if let Some(ref tok) = token {
        req = req.header("Authorization", format!("Bearer {}", tok));
    }
    if let Some(ref dev_id) = node.device_id {
        req = req.header("X-Helix-Device-Id", dev_id);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed to reach worker '{}' telemetry endpoint: {}", node.name, e))?;

    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND
        || status == reqwest::StatusCode::METHOD_NOT_ALLOWED
        || status == reqwest::StatusCode::NOT_IMPLEMENTED
    {
        // Older helix-server without /api/worker/telemetry: graceful fallback.
        return Ok(None);
    }
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Worker '{}' telemetry returned HTTP {}: {}",
            node.name, status, body
        ));
    }

    let telemetry = resp
        .json::<RemoteWorkerTelemetry>()
        .await
        .map_err(|e| format!("Invalid telemetry payload from worker '{}': {}", node.name, e))?;
    if let Some(cache) = telemetry_cache {
        cache.set(&node.id, telemetry.clone());
    }
    Ok(Some(telemetry))
}

/// Return cached fresh telemetry for `node` if within `max_age`, otherwise fetch from the peer
/// (falling back to any stale cached entry or `None` on older/unreachable peers).
pub async fn get_or_refresh_remote_worker_telemetry(
    db: &Db,
    secret_store: &SecretStore,
    node: &WorkerNode,
    telemetry_cache: &WorkerTelemetryCache,
    max_age: Duration,
    timeout: Duration,
) -> Option<RemoteWorkerTelemetry> {
    if let Some(fresh) = telemetry_cache.get_fresh(&node.id, max_age) {
        return Some(fresh);
    }
    match fetch_remote_worker_telemetry(db, secret_store, node, Some(telemetry_cache), timeout)
        .await
    {
        Ok(Some(tel)) => Some(tel),
        Ok(None) => None,
        Err(_) => telemetry_cache.get(&node.id),
    }
}

pub async fn probe_worker_agent_config_options(
    db: &Db,
    secret_store: &SecretStore,
    node_id: &str,
    agent_connection_id: &str,
    working_dir: Option<&str>,
) -> Result<Vec<SessionConfigOption>, String> {
    let ssh_manager = crate::worker::SshTunnelManager::default();
    probe_worker_agent_config_options_with_ssh_manager(
        db,
        secret_store,
        node_id,
        agent_connection_id,
        working_dir,
        &ssh_manager,
    )
    .await
}

pub async fn probe_worker_agent_config_options_with_ssh_manager(
    db: &Db,
    secret_store: &SecretStore,
    node_id: &str,
    agent_connection_id: &str,
    working_dir: Option<&str>,
    ssh_manager: &crate::worker::SshTunnelManager,
) -> Result<Vec<SessionConfigOption>, String> {
    let clean_agent_id = agent_connection_id.trim();
    if clean_agent_id.is_empty() {
        return Err("Agent connection ID cannot be empty".to_string());
    }

    let node = get_worker_node(db, node_id).await?;
    if node.kind == WORKER_KIND_SSH_REMOTE {
        let cfg = crate::worker::SshWorkerConfig::from_json(&node.config_json)?;
        let stored_token = get_worker_node_token(db, secret_store, node_id).await?;
        let tunnel_key = format!("probe-agent-{}-{}", node.id, Uuid::new_v4());
        let handle = ssh_manager
            .ensure_tunnel(&tunnel_key, &cfg, stored_token, node.device_id.clone())
            .await?;

        let result = probe_http_worker_agent_config_options(
            &node,
            &handle.base_url,
            Some(handle.token.as_str()),
            Some(handle.device_id.as_str()),
            clean_agent_id,
            working_dir,
        )
        .await;
        let _ = ssh_manager.close_tunnel(&tunnel_key).await;
        return result;
    }

    if node.kind != WORKER_KIND_REMOTE_HELIX {
        return Err(format!(
            "Probing remote agent config options is only supported for {} and {} nodes (node '{}' has kind '{}')",
            WORKER_KIND_REMOTE_HELIX, WORKER_KIND_SSH_REMOTE, node.name, node.kind
        ));
    }

    let token = get_worker_node_token(db, secret_store, node_id).await?;
    probe_http_worker_agent_config_options(
        &node,
        &node.url,
        token.as_deref(),
        node.device_id.as_deref(),
        clean_agent_id,
        working_dir,
    )
    .await
}

async fn probe_http_worker_agent_config_options(
    node: &WorkerNode,
    base_url: &str,
    token: Option<&str>,
    device_id: Option<&str>,
    agent_connection_id: &str,
    working_dir: Option<&str>,
) -> Result<Vec<SessionConfigOption>, String> {
    let clean_base = base_url.trim().trim_end_matches('/');
    if clean_base.is_empty() {
        return Err(format!("Worker node '{}' has an empty URL", node.name));
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(35))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    let endpoint = format!("{}/api/rpc/probe_agent_config_options", clean_base);
    let mut payload = serde_json::Map::new();
    payload.insert(
        "agentConnectionId".to_string(),
        serde_json::Value::String(agent_connection_id.to_string()),
    );
    if let Some(wd) = working_dir.map(str::trim).filter(|s| !s.is_empty()) {
        payload.insert(
            "workingDir".to_string(),
            serde_json::Value::String(wd.to_string()),
        );
    }

    let mut req = client
        .post(&endpoint)
        .json(&serde_json::Value::Object(payload));
    if let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("Authorization", format!("Bearer {}", tok));
    }
    if let Some(dev_id) = device_id.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("X-Helix-Device-Id", dev_id);
    }

    let resp = req.send().await.map_err(|e| {
        format!(
            "Failed to connect to worker node '{}' at {}: {}",
            node.name, endpoint, e
        )
    })?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.as_str())
                    .map(|s| s.to_string())
            })
            .filter(|s| !s.is_empty())
            .unwrap_or(body);
        return Err(format!(
            "Worker node '{}' failed to probe agent config options (HTTP {}): {}",
            node.name, status, detail
        ));
    }

    resp.json::<Vec<SessionConfigOption>>().await.map_err(|e| {
        format!(
            "Invalid agent config options payload from worker '{}': {}",
            node.name, e
        )
    })
}

/// Lists the agent connections configured on a worker node by calling the worker's
/// own `/api/rpc/list_agent_connections` endpoint. Supports `remote_helix` (direct
/// bearer auth) and `ssh_remote` (loopback tunnel + bearer auth) nodes.
pub async fn list_worker_agent_connections(
    db: &Db,
    secret_store: &SecretStore,
    node_id: &str,
) -> Result<Vec<WorkerAgentConnectionSummary>, String> {
    let ssh_manager = crate::worker::SshTunnelManager::default();
    list_worker_agent_connections_with_ssh_manager(db, secret_store, node_id, &ssh_manager).await
}

pub async fn list_worker_agent_connections_with_ssh_manager(
    db: &Db,
    secret_store: &SecretStore,
    node_id: &str,
    ssh_manager: &crate::worker::SshTunnelManager,
) -> Result<Vec<WorkerAgentConnectionSummary>, String> {
    let node = get_worker_node(db, node_id).await?;
    if node.kind == WORKER_KIND_SSH_REMOTE {
        let cfg = crate::worker::SshWorkerConfig::from_json(&node.config_json)?;
        let stored_token = get_worker_node_token(db, secret_store, node_id).await?;
        let tunnel_key = format!("list-agents-{}-{}", node.id, Uuid::new_v4());
        let handle = ssh_manager
            .ensure_tunnel(&tunnel_key, &cfg, stored_token, node.device_id.clone())
            .await?;
        let result = list_http_worker_agent_connections(
            &node,
            &handle.base_url,
            Some(handle.token.as_str()),
            Some(handle.device_id.as_str()),
        )
        .await;
        let _ = ssh_manager.close_tunnel(&tunnel_key).await;
        return result;
    }
    if node.kind != WORKER_KIND_REMOTE_HELIX {
        return Err(format!(
            "Listing remote agent connections is only supported for {} and {} nodes (node '{}' has kind '{}')",
            WORKER_KIND_REMOTE_HELIX, WORKER_KIND_SSH_REMOTE, node.name, node.kind
        ));
    }
    let token = get_worker_node_token(db, secret_store, node_id).await?;
    list_http_worker_agent_connections(
        &node,
        &node.url,
        token.as_deref(),
        node.device_id.as_deref(),
    )
    .await
}

async fn list_http_worker_agent_connections(
    node: &WorkerNode,
    base_url: &str,
    token: Option<&str>,
    device_id: Option<&str>,
) -> Result<Vec<WorkerAgentConnectionSummary>, String> {
    let clean_base = base_url.trim().trim_end_matches('/');
    if clean_base.is_empty() {
        return Err(format!("Worker node '{}' has an empty URL", node.name));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
    let endpoint = format!("{}/api/rpc/list_agent_connections", clean_base);
    let mut req = client.post(&endpoint).json(&json!({}));
    if let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("Authorization", format!("Bearer {}", tok));
    }
    if let Some(dev_id) = device_id.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("X-Helix-Device-Id", dev_id);
    }
    let resp = req.send().await.map_err(|e| {
        format!(
            "Failed to connect to worker node '{}' at {}: {}",
            node.name, endpoint, e
        )
    })?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.as_str())
                    .map(|s| s.to_string())
            })
            .filter(|s| !s.is_empty())
            .unwrap_or(body);
        return Err(format!(
            "Worker node '{}' failed to list agent connections (HTTP {}): {}",
            node.name, status, detail
        ));
    }
    let raw = resp
        .json::<Vec<serde_json::Value>>()
        .await
        .map_err(|e| {
            format!(
                "Invalid agent connections payload from worker '{}': {}",
                node.name, e
            )
        })?;
    let mut out = Vec::with_capacity(raw.len());
    for value in raw {
        let id = value
            .get("id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                format!(
                    "Worker '{}' returned an agent connection without an id",
                    node.name
                )
            })?
            .to_string();
        let name = value
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        let kind = value
            .get("agentKind")
            .or_else(|| value.get("agent_kind"))
            .or_else(|| value.get("kind"))
            .and_then(|v| v.as_str())
            .map(crate::workflows::normalize_agent_kind)
            .filter(|k| !k.is_empty());
        let is_default = value
            .get("isDefault")
            .or_else(|| value.get("is_default"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        out.push(WorkerAgentConnectionSummary {
            id,
            name,
            kind,
            is_default,
        });
    }
    Ok(out)
}

pub async fn list_project_node_mappings(
    db: &Db,
    project_id: Option<&str>,
    node_id: Option<&str>,
) -> Result<Vec<ProjectNodeMapping>, String> {
    match (project_id, node_id) {
        (Some(pid), Some(nid)) => query_as::<_, ProjectNodeMapping>(
            "SELECT * FROM project_node_mappings WHERE project_id = ? AND node_id = ? ORDER BY created_at ASC",
        )
        .bind(pid)
        .bind(nid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (Some(pid), None) => query_as::<_, ProjectNodeMapping>(
            "SELECT * FROM project_node_mappings WHERE project_id = ? ORDER BY created_at ASC",
        )
        .bind(pid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, Some(nid)) => query_as::<_, ProjectNodeMapping>(
            "SELECT * FROM project_node_mappings WHERE node_id = ? ORDER BY created_at ASC",
        )
        .bind(nid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
        (None, None) => query_as::<_, ProjectNodeMapping>(
            "SELECT * FROM project_node_mappings ORDER BY created_at ASC",
        )
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string()),
    }
}

pub async fn upsert_project_node_mapping(
    db: &Db,
    input: UpsertProjectNodeMappingInput,
) -> Result<ProjectNodeMapping, String> {
    let working_dir = input.remote_working_dir.trim().to_string();
    if working_dir.is_empty() {
        return Err("Remote working directory cannot be empty".to_string());
    }
    let sync_strategy = validate_sync_strategy(&input.sync_strategy)?;
    let now = Utc::now();

    let existing = query_as::<_, ProjectNodeMapping>(
        "SELECT * FROM project_node_mappings WHERE project_id = ? AND node_id = ?",
    )
    .bind(&input.project_id)
    .bind(&input.node_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?;

    let id = match existing {
        Some(m) => {
            query(
                r#"UPDATE project_node_mappings
                SET remote_working_dir = ?, sync_strategy = ?, remote_agent_connection_id = ?, updated_at = ?
                WHERE id = ?"#,
            )
            .bind(&working_dir)
            .bind(&sync_strategy)
            .bind(&input.remote_agent_connection_id)
            .bind(&now)
            .bind(&m.id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
            m.id
        }
        None => {
            let new_id = Uuid::new_v4().to_string();
            query(
                r#"INSERT INTO project_node_mappings (
                    id, project_id, node_id, remote_working_dir, sync_strategy,
                    remote_agent_connection_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"#,
            )
            .bind(&new_id)
            .bind(&input.project_id)
            .bind(&input.node_id)
            .bind(&working_dir)
            .bind(&sync_strategy)
            .bind(&input.remote_agent_connection_id)
            .bind(&now)
            .bind(&now)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
            new_id
        }
    };

    query_as::<_, ProjectNodeMapping>("SELECT * FROM project_node_mappings WHERE id = ?")
        .bind(&id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn delete_project_node_mapping(db: &Db, id: &str) -> Result<(), String> {
    query("DELETE FROM project_node_mappings WHERE id = ?")
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn get_local_worker_capabilities(db: &Db) -> Result<WorkerCapabilities, String> {
    get_local_worker_capabilities_with_telemetry(db, None).await
}

pub async fn get_local_worker_capabilities_with_telemetry(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
) -> Result<WorkerCapabilities, String> {
    let connections = query_as::<_, AgentConnection>(
        "SELECT * FROM agent_connections ORDER BY is_default DESC, name COLLATE NOCASE ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let agents = connections
        .into_iter()
        .map(|c| RemoteAgentSummary {
            id: c.id,
            name: c.name,
            transport: c.transport,
            is_default: c.is_default,
        })
        .collect();

    let git_available = std::process::Command::new("git")
        .arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);

    let environment_id = get_or_create_environment_id(db).await?;
    let telemetry = Some(collect_local_worker_telemetry(db, acp_manager).await);

    Ok(WorkerCapabilities {
        environment_id: Some(environment_id),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        git_available,
        agents,
        telemetry,
    })
}

pub async fn get_coordinator_advertise_url(db: &Db) -> Option<String> {
    let raw = crate::service::get_app_setting(db, COORDINATOR_ADVERTISE_URL_KEY).await?;
    let clean = normalize_node_url(&raw);
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

pub async fn set_coordinator_advertise_url(
    db: &Db,
    url: Option<String>,
) -> Result<Option<String>, String> {
    let trimmed = url.as_deref().map(normalize_node_url).unwrap_or_default();
    if trimmed.is_empty() {
        query("DELETE FROM app_settings WHERE key = ?")
            .bind(COORDINATOR_ADVERTISE_URL_KEY)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        return Ok(None);
    }
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err(
            "Coordinator Advertise URL must start with http:// or https://".to_string(),
        );
    }
    crate::service::set_app_setting(db, COORDINATOR_ADVERTISE_URL_KEY, &trimmed).await?;
    Ok(Some(trimmed))
}

pub async fn resolve_coordinator_advertise_url(db: &Db) -> Option<String> {
    if let Some(url) = get_coordinator_advertise_url(db).await {
        return Some(url);
    }
    std::env::var("HELIX_COORDINATOR_ADVERTISE_URL")
        .ok()
        .map(|s| normalize_node_url(&s))
        .filter(|s| !s.is_empty())
}
