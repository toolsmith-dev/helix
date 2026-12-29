use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::Instant;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sysinfo::{
    CpuRefreshKind, Disks, MemoryRefreshKind, RefreshKind, System, MINIMUM_CPU_UPDATE_INTERVAL,
};

use crate::db::Db;
use crate::models::{SESSION_KIND_CAPTAIN, SESSION_KIND_HELPER, SESSION_KIND_PLANNING};
use crate::service::AcpSessionManager;
use crate::ui_preferences::UiSettings;

const BYTES_PER_GIB: f64 = 1024.0 * 1024.0 * 1024.0;
const BYTES_PER_GIB_U64: u64 = 1024 * 1024 * 1024;

/// A single mounted volume sample used for longest-prefix disk matching.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiskMountSample {
    pub mount_point: String,
    pub available_bytes: u64,
    pub total_bytes: u64,
}

/// Free/total disk space telemetry for the volume containing a workspace or project path.
#[derive(Debug, Clone, PartialEq)]
pub struct DiskSpaceInfo {
    pub mount_label: String,
    pub available_bytes: u64,
    pub total_bytes: u64,
    pub available_gb: f64,
    pub total_gb: f64,
}

impl DiskSpaceInfo {
    pub fn from_raw(mount_label: impl Into<String>, available_bytes: u64, total_bytes: u64) -> Self {
        let avail_clamped = if total_bytes > 0 {
            available_bytes.min(total_bytes)
        } else {
            available_bytes
        };
        Self {
            mount_label: mount_label.into(),
            available_bytes: avail_clamped,
            total_bytes,
            available_gb: round1_f64(avail_clamped as f64 / BYTES_PER_GIB),
            total_gb: round1_f64(total_bytes as f64 / BYTES_PER_GIB),
        }
    }
}

fn is_windows_drive_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/')
}

fn normalize_path_for_mount_match(raw: &str) -> (String, String) {
    let unified = raw.trim().replace('\\', "/");
    let stripped_unc = unified.strip_prefix("//?/").unwrap_or(&unified);
    let cleaned = if stripped_unc.len() > 1 {
        stripped_unc.trim_end_matches('/').to_string()
    } else {
        stripped_unc.to_string()
    };
    let cmp_key = if is_windows_drive_path(&cleaned) || cfg!(windows) {
        cleaned.to_ascii_lowercase()
    } else {
        cleaned.clone()
    };
    (cleaned, cmp_key)
}

fn format_mount_label(cleaned_mount: &str) -> String {
    if is_windows_drive_path(cleaned_mount) {
        let mut chars = cleaned_mount.chars();
        if let Some(first) = chars.next() {
            return format!("{}{}", first.to_ascii_uppercase(), chars.as_str());
        }
    }
    if cleaned_mount.is_empty() {
        "/".to_string()
    } else {
        cleaned_mount.to_string()
    }
}

/// Match `target_path` to the mounted volume with the longest matching mount-point prefix.
/// Handles both Windows drive letters (`C:\dev\repo`, `\\?\C:\dev\repo`) and POSIX mounts
/// (`/`, `/mnt/data`).
pub fn match_disk_for_path(target_path: &str, mounts: &[DiskMountSample]) -> Option<DiskSpaceInfo> {
    if mounts.is_empty() {
        return None;
    }
    let (_, target_cmp) = normalize_path_for_mount_match(target_path);
    if target_cmp.is_empty() {
        return None;
    }

    let mut best: Option<(usize, String, u64, u64)> = None;
    for m in mounts {
        let (mount_clean, mount_cmp) = normalize_path_for_mount_match(&m.mount_point);
        if mount_cmp.is_empty() {
            continue;
        }
        let matches = if mount_cmp == "/" {
            target_cmp.starts_with('/')
        } else {
            target_cmp == mount_cmp || target_cmp.starts_with(&format!("{}/", mount_cmp))
        };
        if matches {
            let score = mount_cmp.len();
            if best
                .as_ref()
                .is_none_or(|(best_score, _, _, _)| score > *best_score)
            {
                best = Some((
                    score,
                    format_mount_label(&mount_clean),
                    m.available_bytes,
                    m.total_bytes,
                ));
            }
        }
    }

    best.map(|(_, label, avail, total)| DiskSpaceInfo::from_raw(label, avail, total))
}

/// Sample available and total disk space for the volume containing `target_path`
/// (falling back to the current working directory and then the largest mounted volume).
pub fn sample_disk_space_for_path(target_path: Option<&Path>) -> Option<DiskSpaceInfo> {
    let disks = Disks::new_with_refreshed_list();
    let mounts: Vec<DiskMountSample> = disks
        .list()
        .iter()
        .map(|d| DiskMountSample {
            mount_point: d.mount_point().to_string_lossy().to_string(),
            available_bytes: d.available_space(),
            total_bytes: d.total_space(),
        })
        .collect();
    if mounts.is_empty() {
        return None;
    }

    let resolved_target = target_path
        .map(|p| {
            if p.exists() {
                std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
            } else {
                p.to_path_buf()
            }
        })
        .or_else(|| {
            std::env::current_dir()
                .ok()
                .map(|cwd| std::fs::canonicalize(&cwd).unwrap_or(cwd))
        });

    if let Some(ref target) = resolved_target {
        if let Some(info) = match_disk_for_path(&target.to_string_lossy(), &mounts) {
            return Some(info);
        }
    }

    mounts
        .iter()
        .max_by_key(|m| m.total_bytes)
        .map(|m| {
            let (clean, _) = normalize_path_for_mount_match(&m.mount_point);
            DiskSpaceInfo::from_raw(format_mount_label(&clean), m.available_bytes, m.total_bytes)
        })
}

/// Evaluates the minimum free disk space guard.
/// Returns `Some(actionable_message)` when `min_free_disk_gb > 0` and available space is below
/// the configured floor; returns `None` when disabled, healthy, or disk info is unavailable.
pub fn check_min_free_disk_guard(
    disk: Option<&DiskSpaceInfo>,
    min_free_disk_gb: u32,
) -> Option<String> {
    if min_free_disk_gb == 0 {
        return None;
    }
    let info = disk?;
    let floor_bytes = (min_free_disk_gb as u64).saturating_mul(BYTES_PER_GIB_U64);
    if info.available_bytes < floor_bytes {
        Some(format!(
            "Low disk space on {} ({:.1} GB free < {:.1} GB guard) — free space or offload to a remote worker",
            info.mount_label, info.available_gb, min_free_disk_gb as f64
        ))
    } else {
        None
    }
}

/// Raw local host CPU, RAM, and optional disk telemetry sample.
#[derive(Debug, Clone, PartialEq)]
pub struct HostResourceMetrics {
    pub cpu_usage_percent: f32,
    pub cpu_cores: usize,
    pub ram_used_bytes: u64,
    pub ram_available_bytes: u64,
    pub ram_total_bytes: u64,
    pub ram_used_gb: f64,
    pub ram_available_gb: f64,
    pub ram_total_gb: f64,
    pub ram_used_percent: f32,
    pub disk: Option<DiskSpaceInfo>,
}

impl HostResourceMetrics {
    /// Construct metrics from raw CPU percentage, core count, and memory byte counts.
    pub fn from_raw(
        cpu_usage_percent: f32,
        cpu_cores: usize,
        ram_total_bytes: u64,
        ram_used_bytes: u64,
        ram_available_bytes: u64,
    ) -> Self {
        let cpu = if cpu_usage_percent.is_finite() {
            cpu_usage_percent.clamp(0.0, 100.0)
        } else {
            0.0
        };
        let used_clamped = ram_used_bytes.min(ram_total_bytes);
        let avail_clamped = ram_available_bytes.min(ram_total_bytes);
        let ram_used_percent = if ram_total_bytes > 0 {
            ((used_clamped as f64 / ram_total_bytes as f64) * 100.0).clamp(0.0, 100.0) as f32
        } else {
            0.0
        };
        Self {
            cpu_usage_percent: round1_f32(cpu),
            cpu_cores,
            ram_used_bytes: used_clamped,
            ram_available_bytes: avail_clamped,
            ram_total_bytes,
            ram_used_gb: round1_f64(used_clamped as f64 / BYTES_PER_GIB),
            ram_available_gb: round1_f64(avail_clamped as f64 / BYTES_PER_GIB),
            ram_total_gb: round1_f64(ram_total_bytes as f64 / BYTES_PER_GIB),
            ram_used_percent: round1_f32(ram_used_percent),
            disk: None,
        }
    }

    /// Attach disk space telemetry for a specific workspace/project drive.
    pub fn with_disk(mut self, disk: Option<DiskSpaceInfo>) -> Self {
        self.disk = disk;
        self
    }

    pub fn disk_info(&self) -> Option<&DiskSpaceInfo> {
        self.disk.as_ref()
    }
}

fn round1_f32(v: f32) -> f32 {
    (v * 10.0).round() / 10.0
}

fn round1_f64(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

struct SamplerState {
    system: System,
    last_cpu_refresh: Instant,
}

/// Lightweight, non-blocking local host CPU/RAM sampler backed by `sysinfo`.
///
/// Reuses a single `sysinfo::System` instance so CPU usage deltas stay accurate
/// without sleeping in hot paths; refreshes CPU at most once per
/// `MINIMUM_CPU_UPDATE_INTERVAL` and refreshes memory on every sample.
pub struct HostResourceSampler {
    inner: StdMutex<SamplerState>,
}

impl Default for HostResourceSampler {
    fn default() -> Self {
        Self::new()
    }
}

impl HostResourceSampler {
    pub fn new() -> Self {
        let refresh = RefreshKind::nothing()
            .with_memory(MemoryRefreshKind::nothing().with_ram())
            .with_cpu(CpuRefreshKind::nothing().with_cpu_usage());
        let system = System::new_with_specifics(refresh);
        Self {
            inner: StdMutex::new(SamplerState {
                system,
                last_cpu_refresh: Instant::now(),
            }),
        }
    }

    pub fn sample(&self) -> HostResourceMetrics {
        self.sample_for_path(None)
    }

    pub fn sample_for_path(&self, target_path: Option<&Path>) -> HostResourceMetrics {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .system
            .refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
        if guard.last_cpu_refresh.elapsed() >= MINIMUM_CPU_UPDATE_INTERVAL {
            guard.system.refresh_cpu_usage();
            guard.last_cpu_refresh = Instant::now();
        }
        let cpu = guard.system.global_cpu_usage();
        let cores = guard.system.cpus().len();
        let total = guard.system.total_memory();
        let used = guard.system.used_memory();
        let available = guard.system.available_memory();
        drop(guard);
        let disk = sample_disk_space_for_path(target_path);
        HostResourceMetrics::from_raw(cpu, cores, total, used, available).with_disk(disk)
    }
}

static SHARED_SAMPLER: OnceLock<HostResourceSampler> = OnceLock::new();

pub fn shared_sampler() -> &'static HostResourceSampler {
    SHARED_SAMPLER.get_or_init(HostResourceSampler::new)
}

/// Live local host resource telemetry combined with workstream concurrency and guard settings.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostResourceSnapshot {
    pub cpu_usage_percent: f32,
    pub cpu_cores: usize,
    pub ram_used_bytes: u64,
    pub ram_available_bytes: u64,
    pub ram_total_bytes: u64,
    pub ram_used_gb: f64,
    pub ram_available_gb: f64,
    pub ram_total_gb: f64,
    pub ram_used_percent: f32,
    pub active_local_workstreams: usize,
    pub queued_local_workstreams: usize,
    pub max_concurrent_local_workstreams: u32,
    pub resource_guard_max_ram_percent: u32,
    pub resource_guard_max_cpu_percent: u32,
    pub resource_guard_min_free_disk_gb: u32,
    pub ram_pressure: bool,
    pub cpu_pressure: bool,
    pub disk_pressure: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_mount_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_available_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_available_gb: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_total_gb: Option<f64>,
    pub sampled_at: String,
}

impl HostResourceSnapshot {
    pub fn from_metrics(
        metrics: HostResourceMetrics,
        active_local_workstreams: usize,
        queued_local_workstreams: usize,
        settings: &UiSettings,
    ) -> Self {
        let ram_guard = settings.resource_guard_max_ram_percent;
        let cpu_guard = settings.resource_guard_max_cpu_percent;
        let disk_guard = settings.resource_guard_min_free_disk_gb;
        let ram_pressure = ram_guard > 0 && metrics.ram_used_percent >= ram_guard as f32;
        let cpu_pressure = cpu_guard > 0 && metrics.cpu_usage_percent >= cpu_guard as f32;
        let disk_pressure =
            check_min_free_disk_guard(metrics.disk.as_ref(), disk_guard).is_some();
        let (
            disk_mount_label,
            disk_available_bytes,
            disk_total_bytes,
            disk_available_gb,
            disk_total_gb,
        ) = match metrics.disk {
            Some(d) => (
                Some(d.mount_label),
                Some(d.available_bytes),
                Some(d.total_bytes),
                Some(d.available_gb),
                Some(d.total_gb),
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
            ram_available_gb: metrics.ram_available_gb,
            ram_total_gb: metrics.ram_total_gb,
            ram_used_percent: metrics.ram_used_percent,
            active_local_workstreams,
            queued_local_workstreams,
            max_concurrent_local_workstreams: settings.max_concurrent_local_workstreams,
            resource_guard_max_ram_percent: ram_guard,
            resource_guard_max_cpu_percent: cpu_guard,
            resource_guard_min_free_disk_gb: disk_guard,
            ram_pressure,
            cpu_pressure,
            disk_pressure,
            disk_mount_label,
            disk_available_bytes,
            disk_total_bytes,
            disk_available_gb,
            disk_total_gb,
            sampled_at: Utc::now().to_rfc3339(),
        }
    }

    /// Format a concise single-line `Host resources:` summary for Captain's `<workspace_state>`.
    pub fn format_workspace_state_line(&self) -> String {
        let cpu_flag = if self.cpu_pressure { " [HIGH]" } else { "" };
        let ram_flag = if self.ram_pressure { " [HIGH]" } else { "" };
        let disk_flag = if self.disk_pressure { " [LOW]" } else { "" };
        let ram_guard_str = if self.resource_guard_max_ram_percent == 0 {
            "RAM=off".to_string()
        } else {
            format!("RAM<={}%", self.resource_guard_max_ram_percent)
        };
        let cpu_guard_str = if self.resource_guard_max_cpu_percent == 0 {
            "CPU=off".to_string()
        } else {
            format!("CPU<={}%", self.resource_guard_max_cpu_percent)
        };
        let disk_segment = match self.disk_available_gb {
            Some(free_gb) => {
                let label = self.disk_mount_label.as_deref().unwrap_or("drive");
                format!(" | Disk {} {:.1} GB free{}", label, free_gb, disk_flag)
            }
            None => String::new(),
        };
        let guards_str = if self.disk_available_gb.is_some() {
            let disk_guard_str = if self.resource_guard_min_free_disk_gb == 0 {
                "Disk=off".to_string()
            } else {
                format!("Disk>={}GB", self.resource_guard_min_free_disk_gb)
            };
            format!("{}, {}, {}", ram_guard_str, cpu_guard_str, disk_guard_str)
        } else {
            format!("{}, {}", ram_guard_str, cpu_guard_str)
        };
        format!(
            "Host resources: CPU {:.0}%{} | RAM {:.1}/{:.1} GB ({:.1} GB avail, {:.0}%){}{} | Local workstreams: {}/{} active, {} queued (guards: {})",
            self.cpu_usage_percent,
            cpu_flag,
            self.ram_used_gb,
            self.ram_total_gb,
            self.ram_available_gb,
            self.ram_used_percent,
            ram_flag,
            disk_segment,
            self.active_local_workstreams,
            self.max_concurrent_local_workstreams,
            self.queued_local_workstreams,
            guards_str,
        )
    }
}

/// Count currently active top-level local workstreams: active sessions and Teamwork runs that
/// are not Captain/Planning, have no `worker_node_id`, and do not use a remote/cloud agent
/// connection (`agent_connection_id` or `remote_agent_connection_id`), without double-counting
/// internal Teamwork workers.
pub async fn count_active_local_workstreams(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
) -> usize {
    // 1. Active local top-level Teamwork runs (planning or running on local host).
    let teamwork_rows: Vec<(
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        "SELECT DISTINCT r.session_id, s.worker_node_id, r.worker_node_id, \
                a.transport, a.config, ra.transport, ra.config \
         FROM teamwork_runs r \
         JOIN sessions s ON r.session_id = s.id \
         LEFT JOIN agent_connections a ON a.id = s.agent_connection_id \
         LEFT JOIN agent_connections ra ON ra.id = s.remote_agent_connection_id \
         WHERE r.status IN ('planning', 'running')",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let active_local_teamwork_session_ids: HashSet<String> = teamwork_rows
        .into_iter()
        .filter_map(
            |(
                session_id,
                session_worker_node_id,
                run_worker_node_id,
                agent_transport,
                agent_config,
                remote_agent_transport,
                remote_agent_config,
            )| {
                let worker_node_id = session_worker_node_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        run_worker_node_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    });
                let is_remote = crate::service::is_remote_workstream_fields(
                    worker_node_id,
                    agent_transport.as_deref(),
                    agent_config.as_deref(),
                    remote_agent_transport.as_deref(),
                    remote_agent_config.as_deref(),
                );
                (!is_remote).then_some(session_id)
            },
        )
        .collect();

    let mut count = active_local_teamwork_session_ids.len();

    let Some(mgr) = acp_manager else {
        return count;
    };

    let mut candidate_session_ids: HashSet<String> = mgr
        .active_turns
        .lock()
        .ok()
        .map(|g| g.keys().cloned().collect())
        .unwrap_or_default();
    candidate_session_ids.extend(mgr.workstream_governor.in_flight_session_ids());

    if candidate_session_ids.is_empty() {
        return count;
    }

    // Internal Teamwork worker/planner sessions are governed by Teamwork's own
    // `max_parallel_workers`, not counted as separate top-level local workstreams.
    // `RemoteWorker` bindings belong to an off-host coordinator's Teamwork run (no local
    // `teamwork_runs` row exists on this host), so they ARE counted as active local workstreams.
    let teamwork_bound_ids: HashSet<String> = {
        let bindings = mgr.teamwork_session_bindings.lock().await;
        bindings
            .iter()
            .filter_map(|(sid, binding)| match binding {
                crate::teamwork::TeamworkSessionBinding::Planner { .. }
                | crate::teamwork::TeamworkSessionBinding::Worker { .. } => Some(sid.clone()),
                crate::teamwork::TeamworkSessionBinding::RemoteWorker { .. } => None,
            })
            .collect()
    };

    for sid in candidate_session_ids {
        if active_local_teamwork_session_ids.contains(&sid) || teamwork_bound_ids.contains(&sid) {
            continue;
        }
        let row: Option<(
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        )> = sqlx::query_as(
            "SELECT s.session_kind, s.worker_node_id, a.transport, a.config, ra.transport, ra.config \
             FROM sessions s \
             LEFT JOIN agent_connections a ON a.id = s.agent_connection_id \
             LEFT JOIN agent_connections ra ON ra.id = s.remote_agent_connection_id \
             WHERE s.id = ? LIMIT 1",
        )
        .bind(&sid)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();

        let Some((
            session_kind,
            worker_node_id,
            agent_transport,
            agent_config,
            remote_agent_transport,
            remote_agent_config,
        )) = row
        else {
            // An in-flight session id not yet/no longer in DB shouldn't inflate counts.
            continue;
        };
        if session_kind.eq_ignore_ascii_case(SESSION_KIND_CAPTAIN)
            || session_kind.eq_ignore_ascii_case(SESSION_KIND_PLANNING)
            || session_kind.eq_ignore_ascii_case(SESSION_KIND_HELPER)
        {
            continue;
        }
        let is_remote = crate::service::is_remote_workstream_fields(
            worker_node_id.as_deref(),
            agent_transport.as_deref(),
            agent_config.as_deref(),
            remote_agent_transport.as_deref(),
            remote_agent_config.as_deref(),
        );
        if is_remote {
            continue;
        }
        count += 1;
    }

    count
}

/// Count currently active top-level workstreams targeting a specific remote `worker_node_id`
/// on the coordinator (active Teamwork runs bound to that node + active/in-flight non-Captain,
/// non-Planning sessions bound to that node).
pub async fn count_active_workstreams_for_node(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    worker_node_id: &str,
) -> usize {
    let target = worker_node_id.trim();
    if target.is_empty() {
        return 0;
    }

    let active_teamwork_session_ids: HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT r.session_id \
         FROM teamwork_runs r \
         JOIN sessions s ON r.session_id = s.id \
         WHERE r.status IN ('planning', 'running') \
           AND TRIM(COALESCE(s.worker_node_id, '')) = ?",
    )
    .bind(target)
    .fetch_all(db)
    .await
    .unwrap_or_default()
    .into_iter()
    .collect();

    let mut count = active_teamwork_session_ids.len();

    let Some(mgr) = acp_manager else {
        return count;
    };

    let mut candidate_session_ids: HashSet<String> = mgr
        .active_turns
        .lock()
        .ok()
        .map(|g| g.keys().cloned().collect())
        .unwrap_or_default();
    candidate_session_ids.extend(mgr.workstream_governor.in_flight_session_ids());

    if candidate_session_ids.is_empty() {
        return count;
    }

    let teamwork_bound_ids: HashSet<String> = {
        let bindings = mgr.teamwork_session_bindings.lock().await;
        bindings.keys().cloned().collect()
    };

    for sid in candidate_session_ids {
        if active_teamwork_session_ids.contains(&sid) || teamwork_bound_ids.contains(&sid) {
            continue;
        }
        let row: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT session_kind, worker_node_id FROM sessions WHERE id = ? LIMIT 1",
        )
        .bind(&sid)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();

        let Some((session_kind, node_id)) = row else {
            continue;
        };
        if session_kind.eq_ignore_ascii_case(SESSION_KIND_CAPTAIN)
            || session_kind.eq_ignore_ascii_case(SESSION_KIND_PLANNING)
            || session_kind.eq_ignore_ascii_case(SESSION_KIND_HELPER)
        {
            continue;
        }
        if node_id.as_deref().map(str::trim) == Some(target) {
            count += 1;
        }
    }

    count
}

/// Count currently active top-level workstreams grouped by `worker_node_id`.
pub async fn count_active_workstreams_by_node(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
) -> std::collections::HashMap<String, usize> {
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();

    let teamwork_rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT DISTINCT r.session_id, TRIM(s.worker_node_id) \
         FROM teamwork_runs r \
         JOIN sessions s ON r.session_id = s.id \
         WHERE r.status IN ('planning', 'running') \
           AND TRIM(COALESCE(s.worker_node_id, '')) != ''",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let mut active_teamwork_session_ids: HashSet<String> = HashSet::new();
    for (sid, node_id) in teamwork_rows {
        active_teamwork_session_ids.insert(sid);
        *counts.entry(node_id).or_insert(0) += 1;
    }

    let Some(mgr) = acp_manager else {
        return counts;
    };

    let mut candidate_session_ids: HashSet<String> = mgr
        .active_turns
        .lock()
        .ok()
        .map(|g| g.keys().cloned().collect())
        .unwrap_or_default();
    candidate_session_ids.extend(mgr.workstream_governor.in_flight_session_ids());

    if candidate_session_ids.is_empty() {
        return counts;
    }

    let teamwork_bound_ids: HashSet<String> = {
        let bindings = mgr.teamwork_session_bindings.lock().await;
        bindings.keys().cloned().collect()
    };

    for sid in candidate_session_ids {
        if active_teamwork_session_ids.contains(&sid) || teamwork_bound_ids.contains(&sid) {
            continue;
        }
        let row: Option<(String, Option<String>)> = sqlx::query_as(
            "SELECT session_kind, worker_node_id FROM sessions WHERE id = ? LIMIT 1",
        )
        .bind(&sid)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();

        let Some((session_kind, node_id)) = row else {
            continue;
        };
        if session_kind.eq_ignore_ascii_case(SESSION_KIND_CAPTAIN)
            || session_kind.eq_ignore_ascii_case(SESSION_KIND_PLANNING)
            || session_kind.eq_ignore_ascii_case(SESSION_KIND_HELPER)
        {
            continue;
        }
        if let Some(nid) = node_id
            .as_deref()
            .map(str::trim)
            .filter(|w| !w.is_empty())
        {
            *counts.entry(nid.to_string()).or_insert(0) += 1;
        }
    }

    counts
}

/// Count currently active lightweight helper sessions (`session_kind = 'helper'`)
/// across live ACP turns and in-flight governor helper guards.
pub async fn count_active_local_helpers(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
) -> usize {
    let Some(mgr) = acp_manager else {
        return 0;
    };

    let mut candidate_session_ids: HashSet<String> = mgr
        .active_turns
        .lock()
        .ok()
        .map(|g| g.keys().cloned().collect())
        .unwrap_or_default();
    candidate_session_ids.extend(mgr.workstream_governor.in_flight_helper_session_ids());

    if candidate_session_ids.is_empty() {
        return 0;
    }

    let mut count = 0usize;
    for sid in candidate_session_ids {
        let row: Option<(
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
        )> = sqlx::query_as(
            "SELECT s.session_kind, s.worker_node_id, a.transport, a.config, ra.transport, ra.config \
             FROM sessions s \
             LEFT JOIN agent_connections a ON a.id = s.agent_connection_id \
             LEFT JOIN agent_connections ra ON ra.id = s.remote_agent_connection_id \
             WHERE s.id = ? LIMIT 1",
        )
        .bind(&sid)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();

        let Some((
            session_kind,
            worker_node_id,
            agent_transport,
            agent_config,
            remote_agent_transport,
            remote_agent_config,
        )) = row
        else {
            continue;
        };
        if !session_kind.eq_ignore_ascii_case(SESSION_KIND_HELPER) {
            continue;
        }
        let is_remote = crate::service::is_remote_workstream_fields(
            worker_node_id.as_deref(),
            agent_transport.as_deref(),
            agent_config.as_deref(),
            remote_agent_transport.as_deref(),
            remote_agent_config.as_deref(),
        );
        if is_remote {
            continue;
        }
        count += 1;
    }

    count
}

/// Collect a live [`HostResourceSnapshot`] with an explicit queued workstream count and
/// optional target workspace/project path for disk-space sampling.
pub async fn get_host_resource_snapshot_with_queue_for_path(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    queued_local_workstreams: usize,
    target_path: Option<&Path>,
) -> HostResourceSnapshot {
    let settings = crate::ui_preferences::get_ui_settings(db).await;
    let active_local_workstreams = count_active_local_workstreams(db, acp_manager).await;
    let metrics = acp_manager
        .map(|m| m.workstream_governor.sample_metrics_for_path(target_path))
        .unwrap_or_else(|| shared_sampler().sample_for_path(target_path));
    HostResourceSnapshot::from_metrics(
        metrics,
        active_local_workstreams,
        queued_local_workstreams,
        &settings,
    )
}

/// Collect a live [`HostResourceSnapshot`] with an explicit queued workstream count.
pub async fn get_host_resource_snapshot_with_queue(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    queued_local_workstreams: usize,
) -> HostResourceSnapshot {
    get_host_resource_snapshot_with_queue_for_path(db, acp_manager, queued_local_workstreams, None)
        .await
}

/// Collect a live [`HostResourceSnapshot`] for a specific workspace/project path.
pub async fn get_host_resource_snapshot_for_path(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    target_path: Option<&Path>,
) -> HostResourceSnapshot {
    let queued = acp_manager
        .map(|m| m.workstream_governor.queued_count())
        .unwrap_or(0);
    get_host_resource_snapshot_with_queue_for_path(db, acp_manager, queued, target_path).await
}

/// Collect a live [`HostResourceSnapshot`] for the local host.
pub async fn get_host_resource_snapshot(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
) -> HostResourceSnapshot {
    get_host_resource_snapshot_for_path(db, acp_manager, None).await
}
