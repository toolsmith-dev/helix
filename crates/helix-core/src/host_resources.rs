use std::collections::HashSet;
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::Instant;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System, MINIMUM_CPU_UPDATE_INTERVAL};

use crate::db::Db;
use crate::models::{SESSION_KIND_CAPTAIN, SESSION_KIND_PLANNING};
use crate::service::AcpSessionManager;
use crate::ui_preferences::UiSettings;

const BYTES_PER_GIB: f64 = 1024.0 * 1024.0 * 1024.0;

/// Raw local host CPU and RAM telemetry sample.
#[derive(Debug, Clone, Copy, PartialEq)]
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
        }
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
        HostResourceMetrics::from_raw(cpu, cores, total, used, available)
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
    pub ram_pressure: bool,
    pub cpu_pressure: bool,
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
        let ram_pressure = ram_guard > 0 && metrics.ram_used_percent >= ram_guard as f32;
        let cpu_pressure = cpu_guard > 0 && metrics.cpu_usage_percent >= cpu_guard as f32;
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
            ram_pressure,
            cpu_pressure,
            sampled_at: Utc::now().to_rfc3339(),
        }
    }

    /// Format a concise single-line `Host resources:` summary for Captain's `<workspace_state>`.
    pub fn format_workspace_state_line(&self) -> String {
        let cpu_flag = if self.cpu_pressure { " [HIGH]" } else { "" };
        let ram_flag = if self.ram_pressure { " [HIGH]" } else { "" };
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
        format!(
            "Host resources: CPU {:.0}%{} | RAM {:.1}/{:.1} GB ({:.1} GB avail, {:.0}%){} | Local workstreams: {}/{} active, {} queued (guards: {}, {})",
            self.cpu_usage_percent,
            cpu_flag,
            self.ram_used_gb,
            self.ram_total_gb,
            self.ram_available_gb,
            self.ram_used_percent,
            ram_flag,
            self.active_local_workstreams,
            self.max_concurrent_local_workstreams,
            self.queued_local_workstreams,
            ram_guard_str,
            cpu_guard_str,
        )
    }
}

/// Count currently active top-level local workstreams (non-Captain, non-remote sessions
/// plus active local Teamwork runs without double-counting internal Teamwork workers).
pub async fn count_active_local_workstreams(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
) -> usize {
    // 1. Active local top-level Teamwork runs (planning or running on local host).
    let active_local_teamwork_session_ids: HashSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT r.session_id \
         FROM teamwork_runs r \
         JOIN sessions s ON r.session_id = s.id \
         WHERE r.status IN ('planning', 'running') \
           AND (s.worker_node_id IS NULL OR TRIM(s.worker_node_id) = '')",
    )
    .fetch_all(db)
    .await
    .unwrap_or_default()
    .into_iter()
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
    let teamwork_bound_ids: HashSet<String> = {
        let bindings = mgr.teamwork_session_bindings.lock().await;
        bindings.keys().cloned().collect()
    };

    for sid in candidate_session_ids {
        if active_local_teamwork_session_ids.contains(&sid) || teamwork_bound_ids.contains(&sid) {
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

        let Some((session_kind, worker_node_id)) = row else {
            // An in-flight session id not yet/no longer in DB shouldn't inflate counts.
            continue;
        };
        if session_kind.eq_ignore_ascii_case(SESSION_KIND_CAPTAIN)
            || session_kind.eq_ignore_ascii_case(SESSION_KIND_PLANNING)
        {
            continue;
        }
        let is_remote = worker_node_id
            .as_deref()
            .map(str::trim)
            .is_some_and(|w| !w.is_empty());
        if is_remote {
            continue;
        }
        count += 1;
    }

    count
}

/// Collect a live [`HostResourceSnapshot`] with an explicit queued workstream count.
pub async fn get_host_resource_snapshot_with_queue(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    queued_local_workstreams: usize,
) -> HostResourceSnapshot {
    let settings = crate::ui_preferences::get_ui_settings(db).await;
    let active_local_workstreams = count_active_local_workstreams(db, acp_manager).await;
    let metrics = acp_manager
        .map(|m| m.workstream_governor.sample_metrics())
        .unwrap_or_else(|| shared_sampler().sample());
    HostResourceSnapshot::from_metrics(
        metrics,
        active_local_workstreams,
        queued_local_workstreams,
        &settings,
    )
}

/// Collect a live [`HostResourceSnapshot`] for the local host.
pub async fn get_host_resource_snapshot(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
) -> HostResourceSnapshot {
    let queued = acp_manager
        .map(|m| m.workstream_governor.queued_count())
        .unwrap_or(0);
    get_host_resource_snapshot_with_queue(db, acp_manager, queued).await
}
