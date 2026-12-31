use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use chrono::Utc;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::query;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::service::{self, AcpSessionManager, ActiveTurnEntry, ActiveTurnGuard, PersistedToolCall};
use crate::teamwork::executor::{build_peer_events_ws_url, build_peer_events_ws_url_with_ticket};
use crate::worker_nodes::{
    self, clamp_permission_mode, pin_worker_node_environment_id, verify_environment_id,
    PERMISSION_MODE_ALLOW_ALL, PERMISSION_MODE_ASK, SYNC_STRATEGY_GIT_BUNDLE, SYNC_STRATEGY_NONE,
    WORKER_KIND_CONTAINER_PROFILE, WORKER_KIND_REMOTE_HELIX, WORKER_KIND_SSH_REMOTE,
};

use super::container::{
    sanitize_container_name, ActiveWorkerContainer, CliContainerRuntime, ContainerLaunchRequest,
    ContainerProfileConfig, ContainerRuntime,
};
use super::git_sync::{
    create_git_bundle_bytes, delete_local_ref, delete_remote_branch, push_ephemeral_branch,
    resolve_repo_root, snapshot_working_tree,
};
use super::peer::{RemoteSyncSpec, RemoteTaskAccepted, RemoteTaskSpec};
use super::ssh::{SshTunnelManager, SshWorkerConfig};

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegateRemoteTaskInput {
    pub parent_session_id: String,
    pub target_node_id: String,
    pub prompt: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default = "default_true")]
    pub use_worktree: bool,
    #[serde(default)]
    pub keep_alive: bool,
    #[serde(default = "default_true")]
    pub auto_approve: bool,
    #[serde(default)]
    pub config_options: HashMap<String, String>,
    /// When true, return immediately with `status: "running"` once the remote
    /// task is dispatched and stream `prompt-update` events in a background task.
    #[serde(default)]
    pub detach: bool,
    /// Optional per-dispatch override for propagating enabled coordinator skills.
    /// When `None`, inherits `node.propagate_skills`.
    #[serde(default)]
    pub propagate_skills: Option<bool>,
    /// Agent/MCP-authored prompts opt into markdown rendering in the user bubble.
    /// Defaults to false so human UI/task/automation prompts stay plain text.
    #[serde(default)]
    pub render_markdown: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDelegationSnapshot {
    pub remote_task_id: String,
    pub parent_session_id: String,
    pub session_id: String,
    pub node_id: String,
    pub node_name: String,
    pub node_kind: String,
    pub title: String,
    pub status: String,
    pub error: Option<String>,
    pub keep_alive: bool,
    pub remote_session_id: Option<String>,
    pub remote_working_dir: Option<String>,
    pub output: String,
    pub started_at: String,
    pub updated_at: String,
}

pub const MAX_TERMINAL_DELEGATION_SNAPSHOTS: usize = 200;

fn is_terminal_delegation_status(status: &str) -> bool {
    matches!(
        status.trim().to_ascii_lowercase().as_str(),
        "completed" | "failed" | "cancelled" | "canceled" | "error"
    )
}

#[derive(Default)]
pub struct RemoteDelegationTracker {
    entries: tokio::sync::Mutex<HashMap<String, RemoteDelegationSnapshot>>,
}

impl RemoteDelegationTracker {
    pub async fn upsert(&self, snapshot: RemoteDelegationSnapshot) {
        let mut guard = self.entries.lock().await;
        guard.insert(snapshot.remote_task_id.clone(), snapshot);
        Self::prune_terminal_locked(&mut guard, MAX_TERMINAL_DELEGATION_SNAPSHOTS);
    }

    fn prune_terminal_locked(
        guard: &mut HashMap<String, RemoteDelegationSnapshot>,
        max_terminal: usize,
    ) {
        let mut terminal: Vec<(String, String)> = guard
            .iter()
            .filter(|(_, snap)| is_terminal_delegation_status(&snap.status))
            .map(|(id, snap)| (id.clone(), snap.updated_at.clone()))
            .collect();
        if terminal.len() <= max_terminal {
            return;
        }
        terminal.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
        let excess = terminal.len() - max_terminal;
        for (id, _) in terminal.into_iter().take(excess) {
            guard.remove(&id);
        }
    }

    pub async fn remove_for_session(&self, session_id: &str) -> usize {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            return 0;
        }
        let mut guard = self.entries.lock().await;
        let before = guard.len();
        guard.retain(|_, snap| snap.session_id != trimmed && snap.parent_session_id != trimmed);
        before - guard.len()
    }

    pub async fn len(&self) -> usize {
        self.entries.lock().await.len()
    }

    pub async fn is_empty(&self) -> bool {
        self.len().await == 0
    }

    pub async fn get(&self, remote_task_id: &str) -> Option<RemoteDelegationSnapshot> {
        self.entries.lock().await.get(remote_task_id).cloned()
    }

    pub async fn list_for_parent(&self, parent_session_id: &str) -> Vec<RemoteDelegationSnapshot> {
        let mut items: Vec<RemoteDelegationSnapshot> = self
            .entries
            .lock()
            .await
            .values()
            .filter(|e| e.parent_session_id == parent_session_id)
            .cloned()
            .collect();
        items.sort_by(|a, b| a.started_at.cmp(&b.started_at));
        items
    }

    pub async fn find_node_id_for_session(&self, session_id: &str) -> Option<String> {
        let trimmed = session_id.trim();
        if trimmed.is_empty() {
            return None;
        }
        let guard = self.entries.lock().await;
        if let Some(entry) = guard
            .values()
            .filter(|e| e.session_id == trimmed)
            .max_by(|a, b| a.updated_at.cmp(&b.updated_at))
        {
            return Some(entry.node_id.clone());
        }
        guard
            .values()
            .filter(|e| e.parent_session_id == trimmed)
            .max_by(|a, b| a.updated_at.cmp(&b.updated_at))
            .map(|e| e.node_id.clone())
    }
}

fn extract_cross_platform_path_leaf(path: &std::path::Path) -> Option<&str> {
    let raw = path.to_str()?.trim();
    let trimmed = raw.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return None;
    }
    let leaf = trimmed
        .rsplit(['/', '\\'])
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let is_windows_drive = leaf.len() == 2
        && leaf.as_bytes()[0].is_ascii_alphabetic()
        && leaf.as_bytes()[1] == b':';
    if is_windows_drive || leaf == "." || leaf == ".." {
        return None;
    }
    Some(leaf)
}

/// Compute a zero-config default remote workspace directory (`~/helix-workspaces/<slug>`)
/// when no explicit `project_node_mappings` row is configured for a worker node.
pub fn default_remote_working_dir(
    project_name: Option<&str>,
    local_dir: Option<&std::path::Path>,
) -> String {
    let raw = local_dir
        .and_then(extract_cross_platform_path_leaf)
        .or_else(|| project_name.map(str::trim).filter(|s| !s.is_empty()))
        .unwrap_or("default");

    let mut slug: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .collect();
    while slug.starts_with('.') || slug.starts_with('-') {
        slug.remove(0);
    }
    while slug.ends_with('-') {
        slug.pop();
    }
    if slug.is_empty() {
        slug = "default".to_string();
    } else if slug.len() > 64 {
        slug.truncate(64);
    }
    format!("~/helix-workspaces/{}", slug)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegateRemoteTaskResult {
    pub session_id: String,
    pub remote_task_id: String,
    pub node_id: String,
    pub node_name: String,
    pub node_kind: String,
    pub status: String,
    pub error: Option<String>,
    pub keep_alive: bool,
    pub remote_session_id: Option<String>,
    pub remote_working_dir: Option<String>,
    pub output: String,
}

struct DelegateGitCleanupGuard {
    local_dir: Option<String>,
    snapshot_ref: Option<String>,
    remote_branch: Option<(String, String)>,
    cleaned: bool,
}

impl DelegateGitCleanupGuard {
    fn new() -> Self {
        Self {
            local_dir: None,
            snapshot_ref: None,
            remote_branch: None,
            cleaned: false,
        }
    }

    async fn cleanup_now(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        if let Some(dir) = self.local_dir.take() {
            let snap = self.snapshot_ref.take();
            let branch = self.remote_branch.take();
            let _ = tokio::task::spawn_blocking(move || {
                if let Some(r) = snap {
                    let _ = delete_local_ref(&dir, &r);
                }
                if let Some((remote, br)) = branch {
                    let _ = delete_remote_branch(&dir, &remote, &br);
                }
            })
            .await;
        }
    }
}

impl Drop for DelegateGitCleanupGuard {
    fn drop(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        if let Some(dir) = self.local_dir.take() {
            let snap = self.snapshot_ref.take();
            let branch = self.remote_branch.take();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    if let Some(r) = snap {
                        let _ = delete_local_ref(&dir, &r);
                    }
                    if let Some((remote, br)) = branch {
                        let _ = delete_remote_branch(&dir, &remote, &br);
                    }
                });
            }
        }
    }
}

struct DelegateSshTunnelGuard {
    tunnel_manager: Arc<SshTunnelManager>,
    tunnel_key: String,
    disarmed: bool,
}

impl DelegateSshTunnelGuard {
    fn new(tunnel_manager: Arc<SshTunnelManager>, tunnel_key: String) -> Self {
        Self {
            tunnel_manager,
            tunnel_key,
            disarmed: false,
        }
    }

    async fn cleanup_now(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        let _ = self.tunnel_manager.close_tunnel(&self.tunnel_key).await;
    }
}

impl Drop for DelegateSshTunnelGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        let mgr = self.tunnel_manager.clone();
        let key = self.tunnel_key.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = mgr.close_tunnel(&key).await;
            });
        }
    }
}

struct DelegateContainerGuard {
    runtime: Arc<dyn ContainerRuntime>,
    runtime_bin: String,
    container_id: String,
    active_containers: Arc<tokio::sync::Mutex<HashMap<String, ActiveWorkerContainer>>>,
    task_key: String,
    disarmed: bool,
}

impl DelegateContainerGuard {
    fn new(
        runtime: Arc<dyn ContainerRuntime>,
        runtime_bin: String,
        container_id: String,
        active_containers: Arc<tokio::sync::Mutex<HashMap<String, ActiveWorkerContainer>>>,
        task_key: String,
    ) -> Self {
        Self {
            runtime,
            runtime_bin,
            container_id,
            active_containers,
            task_key,
            disarmed: false,
        }
    }

    fn disarm(&mut self) {
        self.disarmed = true;
    }

    async fn cleanup_now(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        self.active_containers.lock().await.remove(&self.task_key);
        let _ = self
            .runtime
            .remove(&self.runtime_bin, &self.container_id)
            .await;
    }
}

impl Drop for DelegateContainerGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        self.disarmed = true;
        let rt = self.runtime.clone();
        let bin = self.runtime_bin.clone();
        let cid = self.container_id.clone();
        let active = self.active_containers.clone();
        let key = self.task_key.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                active.lock().await.remove(&key);
                let _ = rt.remove(&bin, &cid).await;
            });
        }
    }
}

async fn request_ws_ticket(
    client: &reqwest::Client,
    peer_url: &str,
    peer_token: &str,
    peer_device_id: Option<&str>,
) -> Result<Option<String>, String> {
    let ticket_url = format!("{}/api/auth/ws-ticket", peer_url.trim_end_matches('/'));
    let mut req = client
        .post(&ticket_url)
        .header("Authorization", format!("Bearer {}", peer_token));
    if let Some(dev_id) = peer_device_id {
        req = req.header("X-Helix-Device-Id", dev_id);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Failed to request WS ticket from {}: {}", ticket_url, e))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Peer WS ticket request failed (HTTP {}): {}",
            status, body
        ));
    }
    let json_val: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid WS ticket response: {}", e))?;
    let ticket = json_val
        .get("ticket")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .ok_or_else(|| "Peer WS ticket response missing 'ticket' field".to_string())?;
    Ok(Some(ticket))
}

async fn poll_container_health(
    base_url: &str,
    poll_interval: Duration,
    timeout: Duration,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
    let health_url = format!("{}/api/health", base_url.trim_end_matches('/'));
    let deadline = tokio::time::Instant::now() + timeout;
    let mut last_err = "no response".to_string();

    while tokio::time::Instant::now() < deadline {
        match client.get(&health_url).send().await {
            Ok(resp) if resp.status().is_success() => return Ok(()),
            Ok(resp) => last_err = format!("HTTP {}", resp.status()),
            Err(e) => last_err = e.to_string(),
        }
        tokio::time::sleep(poll_interval).await;
    }

    Err(format!(
        "Timed out waiting for container health at {} ({})",
        health_url, last_err
    ))
}

async fn resolve_session_local_working_dir(
    db: &Db,
    session: &crate::models::Session,
) -> Option<PathBuf> {
    if let Some(wt) = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(PathBuf::from(wt));
    }
    if let Some(pid) = session.project_id.as_deref() {
        if let Ok(proj) = service::get_project(db, pid.to_string()).await {
            let wd = proj.working_dir.trim();
            if !wd.is_empty() {
                return Some(PathBuf::from(wd));
            }
        }
    }
    None
}

fn derive_short_title(prompt: &str, explicit: Option<&str>) -> String {
    if let Some(t) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return t.to_string();
    }
    let words: Vec<&str> = prompt.split_whitespace().take(5).collect();
    let joined = words.join(" ");
    if joined.is_empty() {
        "Delegated task".to_string()
    } else if joined.chars().count() > 40 {
        let truncated: String = joined.chars().take(39).collect();
        format!("{}…", truncated)
    } else {
        joined
    }
}

struct PeerConnectionParams {
    peer_url: String,
    peer_token: String,
    peer_device_id: Option<String>,
    remote_working_dir: String,
    sync_strategy: String,
    remote_agent_connection_id: Option<String>,
}

/// Shared handles needed to dispatch remote tasks without holding `&Arc<AcpSessionManager>`.
#[derive(Clone)]
pub struct WorkerDelegationContext {
    pub secret_store: Arc<crate::secrets::SecretStore>,
    pub ssh_tunnels: Arc<SshTunnelManager>,
    pub active_worker_containers:
        Arc<tokio::sync::Mutex<HashMap<String, ActiveWorkerContainer>>>,
    pub remote_delegations: Arc<RemoteDelegationTracker>,
    pub active_turns: Arc<StdMutex<HashMap<String, ActiveTurnEntry>>>,
    pub remote_session_cancels:
        Arc<tokio::sync::Mutex<HashMap<String, super::remote_session::RemoteCancelTx>>>,
    pub worker_telemetry: Arc<crate::worker_nodes::WorkerTelemetryCache>,
    pub workstream_governor: Arc<crate::workstream_governor::LocalWorkstreamGovernor>,
}

impl From<&AcpSessionManager> for WorkerDelegationContext {
    fn from(mgr: &AcpSessionManager) -> Self {
        Self {
            secret_store: Arc::clone(&mgr.secret_store),
            ssh_tunnels: Arc::clone(&mgr.ssh_tunnels),
            active_worker_containers: Arc::clone(&mgr.active_worker_containers),
            remote_delegations: Arc::clone(&mgr.remote_delegations),
            active_turns: Arc::clone(&mgr.active_turns),
            remote_session_cancels: Arc::clone(&mgr.remote_session_cancels),
            worker_telemetry: Arc::clone(&mgr.worker_telemetry),
            workstream_governor: Arc::clone(&mgr.workstream_governor),
        }
    }
}

fn upsert_live_subagent(
    subagents: &Arc<StdMutex<Vec<service::PersistedSubagent>>>,
    payload: &Value,
) -> Option<service::PersistedSubagent> {
    let raw = payload.get("subagent")?;
    let incoming: service::PersistedSubagent = serde_json::from_value(raw.clone()).ok()?;
    if incoming.session_id.trim().is_empty() {
        return None;
    }
    if let Ok(mut list) = subagents.lock() {
        if let Some(existing) = list.iter_mut().find(|s| s.session_id == incoming.session_id) {
            if incoming.parent_session_id.is_some() {
                existing.parent_session_id = incoming.parent_session_id.clone();
            }
            if incoming.title.is_some() {
                existing.title = incoming.title.clone();
            }
            if incoming.description.is_some() {
                existing.description = incoming.description.clone();
            }
            if !incoming.status.trim().is_empty() {
                existing.status = incoming.status.clone();
            }
            if incoming.stop_reason.is_some() {
                existing.stop_reason = incoming.stop_reason.clone();
            }
            if incoming.error.is_some() {
                existing.error = incoming.error.clone();
            }
            if incoming.cwd.is_some() {
                existing.cwd = incoming.cwd.clone();
            }
            if incoming.prompt.is_some() {
                existing.prompt = incoming.prompt.clone();
            }
            if let Some(out) = incoming.output.as_ref().filter(|s| !s.trim().is_empty()) {
                existing.output = Some(out.clone());
            }
            return Some(existing.clone());
        }
        list.push(incoming.clone());
    }
    Some(incoming)
}

fn upsert_live_tool_call(tool_calls: &Arc<StdMutex<Vec<PersistedToolCall>>>, payload: &Value) {
    let Some(call_id) = payload
        .get("toolCallId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return;
    };

    let incoming_title = payload
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let incoming_name = payload
        .get("name")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let incoming_status = payload
        .get("status")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let incoming_kind = payload
        .get("kind")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let incoming_command = payload
        .get("command")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let incoming_output = payload
        .get("output")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty());

    let Ok(mut guard) = tool_calls.lock() else {
        return;
    };

    if let Some(existing) = guard.iter_mut().find(|tc| tc.tool_call_id == call_id) {
        if let Some(t) = incoming_title {
            if t != "Tool call" || existing.title.is_empty() {
                existing.title = t.to_string();
            }
        }
        if let Some(n) = incoming_name {
            existing.name = Some(n.to_string());
        }
        if let Some(st) = incoming_status {
            let existing_terminal = matches!(
                existing.status.to_lowercase().as_str(),
                "completed" | "failed" | "error" | "cancelled" | "canceled" | "killed" | "stopped"
            );
            let incoming_non_terminal =
                matches!(st.to_lowercase().as_str(), "pending" | "in_progress" | "running");
            if !(existing_terminal && incoming_non_terminal) {
                existing.status = st.to_string();
            }
        }
        if let Some(k) = incoming_kind {
            existing.kind = Some(k.to_string());
        }
        if let Some(c) = incoming_command {
            existing.command = Some(c.to_string());
        }
        if let Some(o) = incoming_output {
            existing.output = Some(o.to_string());
        }
    } else {
        guard.push(PersistedToolCall {
            tool_call_id: call_id.to_string(),
            title: incoming_title
                .or(incoming_name)
                .unwrap_or("Tool call")
                .to_string(),
            name: incoming_name.map(|s| s.to_string()),
            status: incoming_status.unwrap_or("pending").to_string(),
            kind: incoming_kind.map(|s| s.to_string()),
            command: incoming_command.map(|s| s.to_string()),
            output: incoming_output.map(|s| s.to_string()),
            pruned: None,
        });
    }
}

/// Dispatch a general-purpose delegated task from any chat session to an enabled
/// `WorkerNode` (`remote_helix`, `ssh_remote`, or `container_profile`) outside Teamwork.
pub async fn delegate_remote_task(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    input: DelegateRemoteTaskInput,
) -> Result<DelegateRemoteTaskResult, String> {
    delegate_remote_task_with_context(
        sink,
        db,
        &WorkerDelegationContext::from(acp_manager.as_ref()),
        input,
        None,
        Arc::new(CliContainerRuntime),
    )
    .await
}

/// Testable entry point allowing custom `SshTunnelManager` and `ContainerRuntime` injection.
pub async fn delegate_remote_task_with_transports(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    input: DelegateRemoteTaskInput,
    ssh_tunnel_manager: Option<Arc<SshTunnelManager>>,
    container_runtime: Arc<dyn ContainerRuntime>,
) -> Result<DelegateRemoteTaskResult, String> {
    delegate_remote_task_with_context(
        sink,
        db,
        &WorkerDelegationContext::from(acp_manager.as_ref()),
        input,
        ssh_tunnel_manager,
        container_runtime,
    )
    .await
}

pub async fn delegate_remote_task_with_context(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    ctx: &WorkerDelegationContext,
    input: DelegateRemoteTaskInput,
    ssh_tunnel_manager: Option<Arc<SshTunnelManager>>,
    container_runtime: Arc<dyn ContainerRuntime>,
) -> Result<DelegateRemoteTaskResult, String> {
    if input.parent_session_id.trim().is_empty() {
        return Err("parentSessionId is required".to_string());
    }
    if input.target_node_id.trim().is_empty() {
        return Err("targetNodeId is required".to_string());
    }
    if input.prompt.trim().is_empty() {
        return Err("prompt is required".to_string());
    }

    let parent_session = service::get_session(db, input.parent_session_id.clone()).await?;
    let node = worker_nodes::get_worker_node(db, &input.target_node_id).await?;
    if !node.enabled {
        return Err(format!("Worker node '{}' is disabled.", node.name));
    }

    let parent_project = match parent_session.project_id.as_deref() {
        Some(pid) => service::get_project(db, pid.to_string()).await.ok(),
        None => None,
    };
    let local_dir_hint = resolve_session_local_working_dir(db, &parent_session).await;
    let fallback_remote_working_dir = default_remote_working_dir(
        parent_project.as_ref().map(|p| p.name.as_str()),
        local_dir_hint.as_deref(),
    );

    let existing_mapping = match parent_session.project_id.as_deref() {
        Some(pid) => worker_nodes::list_project_node_mappings(db, Some(pid), Some(&node.id))
            .await
            .ok()
            .and_then(|mut list| list.pop()),
        None => None,
    };

    let remote_task_id = Uuid::new_v4().to_string();

    let mut ssh_guard: Option<DelegateSshTunnelGuard> = None;
    let mut container_guard: Option<DelegateContainerGuard> = None;

    let conn = match node.kind.as_str() {
        WORKER_KIND_REMOTE_HELIX => {
            let token = worker_nodes::get_worker_node_token(db, &ctx.secret_store, &node.id)
                .await?
                    .ok_or_else(|| {
                        format!(
                            "Worker node '{}' has no auth token configured — pair it in Settings → Worker Nodes.",
                            node.name
                        )
                    })?;
            let peer_url = node.url.trim().trim_end_matches('/').to_string();
            let http_client = reqwest::Client::builder()
                .timeout(Duration::from_secs(30))
                .build()
                .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

            let health_url = format!("{}/api/health", peer_url);
            let resp = http_client.get(&health_url).send().await.map_err(|e| {
                format!(
                    "Failed to reach peer '{}' health endpoint ({}): {}",
                    node.name, health_url, e
                )
            })?;
            if !resp.status().is_success() {
                return Err(format!(
                    "Peer '{}' health check failed before dispatch (HTTP {}).",
                    node.name,
                    resp.status()
                ));
            }
            let reported_env_id = resp
                .json::<Value>()
                .await
                .ok()
                .and_then(|v| {
                    v.get("environmentId")
                        .and_then(|e| e.as_str())
                        .map(|s| s.to_string())
                });
            if let Some(new_env_id) = verify_environment_id(
                &node.name,
                node.environment_id.as_deref(),
                reported_env_id.as_deref(),
            )? {
                let _ = pin_worker_node_environment_id(db, &node.id, &new_env_id).await;
            }

            let (remote_working_dir, sync_strategy, remote_agent_connection_id) =
                match existing_mapping {
                    Some(m) => (
                        m.remote_working_dir,
                        m.sync_strategy,
                        m.remote_agent_connection_id,
                    ),
                    None => (
                        fallback_remote_working_dir.clone(),
                        SYNC_STRATEGY_GIT_BUNDLE.to_string(),
                        None,
                    ),
                };

            PeerConnectionParams {
                peer_url,
                peer_token: token,
                peer_device_id: node.device_id.clone(),
                remote_working_dir,
                sync_strategy,
                remote_agent_connection_id,
            }
        }
        WORKER_KIND_SSH_REMOTE => {
            let ssh_cfg = SshWorkerConfig::from_json(&node.config_json).map_err(|e| {
                format!(
                    "Invalid SSH worker configuration on '{}': {}",
                    node.name, e
                )
            })?;
            let stored_token =
                worker_nodes::get_worker_node_token(db, &ctx.secret_store, &node.id)
                    .await?;
            let tunnel_mgr = ssh_tunnel_manager.unwrap_or_else(|| ctx.ssh_tunnels.clone());
            let tunnel_key = format!("delegate-{}", remote_task_id);
            let handle = tunnel_mgr
                .ensure_tunnel(&tunnel_key, &ssh_cfg, stored_token, node.device_id.clone())
                .await
                .map_err(|e| {
                    format!(
                        "Failed to establish SSH worker tunnel to '{}' ({}): {}",
                        node.name, ssh_cfg.destination, e
                    )
                })?;

            let mut guard = DelegateSshTunnelGuard::new(tunnel_mgr, tunnel_key);

            match verify_environment_id(
                &node.name,
                node.environment_id.as_deref(),
                handle.environment_id.as_deref(),
            ) {
                Ok(Some(new_env_id)) => {
                    let _ = pin_worker_node_environment_id(db, &node.id, &new_env_id).await;
                }
                Ok(None) => {}
                Err(e) => {
                    guard.cleanup_now().await;
                    return Err(e);
                }
            }

            let (remote_working_dir, sync_strategy, remote_agent_connection_id) =
                match existing_mapping {
                    Some(m) => (
                        m.remote_working_dir,
                        m.sync_strategy,
                        m.remote_agent_connection_id,
                    ),
                    None => {
                        let wd = ssh_cfg
                            .working_dir
                            .clone()
                            .filter(|s| !s.trim().is_empty())
                            .unwrap_or_else(|| fallback_remote_working_dir.clone());
                        (wd, SYNC_STRATEGY_GIT_BUNDLE.to_string(), None)
                    }
                };

            ssh_guard = Some(guard);

            PeerConnectionParams {
                peer_url: handle.base_url.trim_end_matches('/').to_string(),
                peer_token: handle.token,
                peer_device_id: Some(handle.device_id),
                remote_working_dir,
                sync_strategy,
                remote_agent_connection_id,
            }
        }
        WORKER_KIND_CONTAINER_PROFILE => {
            let profile = ContainerProfileConfig::from_json(&node.config_json).map_err(|e| {
                format!(
                    "Invalid container profile configuration on '{}': {}",
                    node.name, e
                )
            })?;
            let ephemeral_token = format!("hwc_{}", Uuid::new_v4().simple());
            let ephemeral_device_id = format!("container-delegate-{}", Uuid::new_v4().simple());
            let container_name = sanitize_container_name(&format!(
                "helix-delegate-{}",
                &remote_task_id[..8.min(remote_task_id.len())]
            ));
            let mut env = profile.env.clone();
            env.insert("HELIX_HOST".to_string(), "0.0.0.0".to_string());
            env.insert("HELIX_PORT".to_string(), profile.port.to_string());
            env.insert("HELIX_WORKER_TOKEN".to_string(), ephemeral_token.clone());
            env.insert(
                "HELIX_WORKER_DEVICE_ID".to_string(),
                ephemeral_device_id.clone(),
            );
            env.entry("HELIX_DB".to_string())
                .or_insert_with(|| "/tmp/helix-worker.db".to_string());

            let launch_req = ContainerLaunchRequest {
                runtime: profile.runtime.clone(),
                image: profile.image.clone(),
                container_name,
                internal_port: profile.port,
                env,
                volumes: profile.volumes.clone(),
                network: profile.network.clone(),
                extra_args: profile.extra_args.clone(),
                command: vec![
                    "helix-server".to_string(),
                    "--host".to_string(),
                    "0.0.0.0".to_string(),
                    "--port".to_string(),
                    profile.port.to_string(),
                ],
            };
            let started = container_runtime.start(&launch_req).await.map_err(|e| {
                format!(
                    "Failed to start ephemeral worker container for '{}': {}",
                    node.name, e
                )
            })?;

            ctx.active_worker_containers.lock().await.insert(
                remote_task_id.clone(),
                ActiveWorkerContainer {
                    runtime: profile.runtime.clone(),
                    container_id: started.container_id.clone(),
                    base_url: started.base_url.clone(),
                    token: ephemeral_token.clone(),
                    device_id: ephemeral_device_id.clone(),
                },
            );

            let mut guard = DelegateContainerGuard::new(
                container_runtime.clone(),
                profile.runtime.clone(),
                started.container_id.clone(),
                ctx.active_worker_containers.clone(),
                remote_task_id.clone(),
            );

            if let Err(e) = poll_container_health(
                &started.base_url,
                Duration::from_millis(250),
                Duration::from_secs(45),
            )
            .await
            {
                guard.cleanup_now().await;
                return Err(format!(
                    "Ephemeral container '{}' failed health check: {}",
                    node.name, e
                ));
            }

            let (remote_working_dir, sync_strategy, remote_agent_connection_id) =
                match existing_mapping {
                    Some(m) => (
                        m.remote_working_dir,
                        m.sync_strategy,
                        m.remote_agent_connection_id,
                    ),
                    None => (
                        profile
                            .working_dir
                            .clone()
                            .unwrap_or_else(|| "/workspace".to_string()),
                        SYNC_STRATEGY_GIT_BUNDLE.to_string(),
                        None,
                    ),
                };

            container_guard = Some(guard);

            PeerConnectionParams {
                peer_url: started.base_url.trim_end_matches('/').to_string(),
                peer_token: ephemeral_token,
                peer_device_id: Some(ephemeral_device_id),
                remote_working_dir,
                sync_strategy,
                remote_agent_connection_id,
            }
        }
        other => {
            return Err(format!(
                "Worker node '{}' has unsupported kind '{}' for remote delegation.",
                node.name, other
            ));
        }
    };

    execute_remote_delegation(
        sink,
        db,
        ctx.remote_delegations.clone(),
        ctx.active_turns.clone(),
        ctx.remote_session_cancels.clone(),
        &parent_session,
        &node,
        &remote_task_id,
        &input,
        conn,
        ssh_guard,
        container_guard,
    )
    .await
}

fn emit_remote_worker_update(
    sink: &Option<Arc<dyn EventSink>>,
    snapshot: &RemoteDelegationSnapshot,
) {
    if let Some(s) = sink {
        s.emit("remote-worker-update", json!(snapshot));
    }
}

async fn finish_delegation_guards(
    git_cleanup: &mut DelegateGitCleanupGuard,
    ssh_guard: &mut Option<DelegateSshTunnelGuard>,
    container_guard: &mut Option<DelegateContainerGuard>,
    keep_alive: bool,
    finished_status: &str,
) {
    git_cleanup.cleanup_now().await;

    // Clean up local SSH tunnel (the remote server & kept-alive session remain alive on the SSH host).
    if let Some(guard) = ssh_guard.as_mut() {
        guard.cleanup_now().await;
    }

    // For container_profile: keep the container running if keep_alive succeeded; otherwise remove it.
    if let Some(guard) = container_guard.as_mut() {
        let keep_container = keep_alive && finished_status == "completed";
        if keep_container {
            guard.disarm();
        } else {
            guard.cleanup_now().await;
        }
    }
}

async fn stream_remote_delegation_events(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    tracker: Arc<RemoteDelegationTracker>,
    active_turn: ActiveTurnEntry,
    active_turn_guard: ActiveTurnGuard,
    remote_session_cancels: Arc<
        tokio::sync::Mutex<HashMap<String, super::remote_session::RemoteCancelTx>>,
    >,
    cancel_tx: super::remote_session::RemoteCancelTx,
    mut cancel_rx: super::remote_session::RemoteCancelRx,
    peer_url: String,
    peer_token: String,
    peer_device_id: Option<String>,
    parent_session_id: String,
    child_session_id: String,
    title: String,
    started_at: String,
    node: worker_nodes::WorkerNode,
    remote_task_id: String,
    keep_alive: bool,
    append_keep_alive_note: bool,
    ws_stream: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    mut git_cleanup: DelegateGitCleanupGuard,
    mut ssh_guard: Option<DelegateSshTunnelGuard>,
    mut container_guard: Option<DelegateContainerGuard>,
) -> DelegateRemoteTaskResult {
    let mut accumulated_text = String::new();
    let mut finished_status = "failed".to_string();
    let mut finished_error: Option<String> = None;
    let mut remote_session_id: Option<String> = None;
    let mut remote_working_dir: Option<String> = None;

    let (_, mut ws_rx) = ws_stream.split();
    loop {
        tokio::select! {
            biased;
            Some(reply_tx) = cancel_rx.recv() => {
                let mut waiters = vec![reply_tx];
                waiters.extend(super::remote_session::drain_pending_cancel_requests(&mut cancel_rx));
                let cancel_res = Box::pin(super::remote_session::send_remote_task_cancel_with_retry(
                    &peer_url,
                    &peer_token,
                    peer_device_id.as_deref(),
                    &node.name,
                    &remote_task_id,
                ))
                .await;
                super::remote_session::respond_all_cancels(waiters, cancel_res);
            }
            msg = ws_rx.next() => {
                let Some(msg_res) = msg else { break };
                match msg_res {
            Ok(WsMessage::Text(text)) => {
                let Ok(envelope) = serde_json::from_str::<Value>(text.as_str()) else {
                    continue;
                };
                let Some(event_name) = envelope.get("event").and_then(|v| v.as_str()) else {
                    continue;
                };
                let payload = envelope.get("payload").cloned().unwrap_or(Value::Null);
                if payload.get("remoteTaskId").and_then(|v| v.as_str()) != Some(remote_task_id.as_str()) {
                    continue;
                }

                match event_name {
                    "worker:chunk" => {
                        let kind = payload
                            .get("kind")
                            .and_then(|v| v.as_str())
                            .unwrap_or("text");
                        let delta = payload.get("delta").and_then(|v| v.as_str()).unwrap_or("");
                        if !delta.is_empty() {
                            if kind == "thought" {
                                if let Ok(mut thought) = active_turn.streaming_thought.lock() {
                                    thought.push_str(delta);
                                }
                                if let Some(ref s) = sink {
                                    s.emit(
                                        "prompt-update",
                                        json!({
                                            "session_id": child_session_id,
                                            "type": "thoughtDelta",
                                            "delta": delta,
                                        }),
                                    );
                                }
                            } else {
                                accumulated_text.push_str(delta);
                                if let Ok(mut stream_text) = active_turn.streaming_text.lock() {
                                    stream_text.push_str(delta);
                                }
                                if let Some(ref s) = sink {
                                    s.emit(
                                        "prompt-update",
                                        json!({
                                            "session_id": child_session_id,
                                            "type": "delta",
                                            "delta": delta,
                                        }),
                                    );
                                }
                            }
                        }
                    }
                    "worker:tool_call" => {
                        upsert_live_tool_call(&active_turn.tool_calls, &payload);
                        if let Some(ref s) = sink {
                            s.emit(
                                "prompt-update",
                                json!({
                                    "session_id": child_session_id,
                                    "type": "toolCall",
                                    "toolCallId": payload.get("toolCallId"),
                                    "title": payload.get("title"),
                                    "name": payload.get("name"),
                                    "status": payload.get("status"),
                                    "kind": payload.get("kind"),
                                    "command": payload.get("command"),
                                    "output": payload.get("output"),
                                }),
                            );
                        }
                    }
                    "worker:subagent" => {
                        if let Some(subagent) =
                            upsert_live_subagent(&active_turn.subagents, &payload)
                        {
                            if let Some(ref s) = sink {
                                s.emit(
                                    "prompt-update",
                                    json!({
                                        "session_id": child_session_id,
                                        "type": "subagentUpdate",
                                        "subagent": subagent,
                                    }),
                                );
                            }
                        }
                    }
                    "worker:acp_log" => {
                        super::remote_session::forward_remote_acp_log_to_store(
                            sink.as_ref(),
                            None,
                            &child_session_id,
                            &payload,
                        );
                    }
                    "worker:acp_console" => {
                        super::remote_session::forward_remote_acp_console_to_store(
                            sink.as_ref(),
                            None,
                            &child_session_id,
                            &payload,
                        );
                    }
                    "worker:plan" => {
                        if let Some(entries_val) = payload.get("entries") {
                            if let Ok(parsed) = serde_json::from_value::<
                                Vec<crate::acp::protocol::PlanEntry>,
                            >(entries_val.clone())
                            {
                                if let Ok(mut guard) = active_turn.plan.lock() {
                                    *guard = parsed.clone();
                                }
                                if let Some(ref s) = sink {
                                    s.emit(
                                        "prompt-update",
                                        json!({
                                            "session_id": child_session_id,
                                            "type": "plan",
                                            "entries": parsed,
                                        }),
                                    );
                                }
                            }
                        }
                    }
                    "worker:finished" => {
                        finished_status = payload
                            .get("status")
                            .and_then(|v| v.as_str())
                            .unwrap_or("completed")
                            .to_string();
                        finished_error = payload
                            .get("error")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| s.to_string());
                        remote_session_id = payload
                            .get("remoteSessionId")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| s.to_string());
                        remote_working_dir = payload
                            .get("remoteWorkingDir")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.trim().is_empty())
                            .map(|s| s.to_string());

                        if keep_alive && (remote_session_id.is_some() || remote_working_dir.is_some())
                        {
                            let now = Utc::now();
                            let _ = query(
                                "UPDATE sessions SET remote_session_id = COALESCE(?, remote_session_id), remote_working_dir = COALESCE(?, remote_working_dir), updated_at = ? WHERE id = ?",
                            )
                            .bind(&remote_session_id)
                            .bind(&remote_working_dir)
                            .bind(&now)
                            .bind(&child_session_id)
                            .execute(&db)
                            .await;
                        }

                        if keep_alive && append_keep_alive_note {
                            if let Some(ref rsid) = remote_session_id {
                                let mut note = format!(
                                    "\n\n---\n**Remote session kept alive on `{}`**\n- Remote Session ID: `{}`",
                                    node.name, rsid
                                );
                                if let Some(ref rwd) = remote_working_dir {
                                    note.push_str(&format!("\n- Remote Working Dir: `{}`", rwd));
                                }
                                accumulated_text.push_str(&note);
                                if let Ok(mut stream_text) = active_turn.streaming_text.lock() {
                                    stream_text.push_str(&note);
                                }
                                if let Some(ref s) = sink {
                                    s.emit(
                                        "prompt-update",
                                        json!({
                                            "session_id": child_session_id,
                                            "type": "delta",
                                            "delta": note,
                                        }),
                                    );
                                }
                            }
                        }

                        break;
                    }
                    _ => {}
                }
            }
            Ok(WsMessage::Close(_)) => break,
            Ok(_) => {}
                    Err(e) => {
                        if finished_error.is_none() {
                            let msg = format!(
                                "Lost connection to peer '{}' events stream: {}",
                                node.name, e
                            );
                            finished_error = Some(msg);
                        }
                        break;
                    }
                }
            }
        }
    }

    {
        let mut cancels = remote_session_cancels.lock().await;
        if cancels
            .get(&child_session_id)
            .is_some_and(|existing| existing.same_channel(&cancel_tx))
        {
            cancels.remove(&child_session_id);
        }
    }
    super::remote_session::respond_all_cancels(
        super::remote_session::drain_pending_cancel_requests(&mut cancel_rx),
        Ok(()),
    );

    let recorded_tool_calls = active_turn
        .tool_calls
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if !recorded_tool_calls.is_empty() {
        service::persist_turn_tool_calls(&db, &child_session_id, &recorded_tool_calls).await;
    }

    let (recorded_subagents, finalized_subagents) = active_turn
        .subagents
        .lock()
        .map(|mut g| {
            let terminal = if finished_error.is_some() || finished_status == "failed" {
                "failed"
            } else {
                "completed"
            };
            let finalized =
                service::finalize_turn_subagents(&mut g, terminal, finished_error.as_deref());
            (g.clone(), finalized)
        })
        .unwrap_or_default();
    if let Some(ref s) = sink {
        for subagent in finalized_subagents {
            s.emit(
                "prompt-update",
                json!({
                    "session_id": child_session_id,
                    "type": "subagentUpdate",
                    "subagent": subagent,
                }),
            );
        }
    }
    if !recorded_subagents.is_empty() {
        service::persist_turn_subagents(&db, &child_session_id, &recorded_subagents).await;
    }

    if !accumulated_text.trim().is_empty() {
        let _ = service::create_message(
            &db,
            child_session_id.clone(),
            "assistant".to_string(),
            accumulated_text.clone(),
            None,
        )
        .await;
    }

    // Clear the live active turn before signaling completion so `getSessionLiveState`
    // and `listActiveSessions` immediately reflect `isRunning: false`. Perform the DB
    // cleanup synchronously and disarm the guard so deferred drop work cannot wipe a
    // newer turn that starts after this delegated stream exits.
    service::clear_session_in_flight_state(&db, &child_session_id).await;
    active_turn_guard.disarm_db_cleanup();
    drop(active_turn_guard);

    if let Some(ref err) = finished_error {
        if let Some(ref s) = sink {
            s.emit(
                "prompt-update",
                json!({
                    "session_id": child_session_id,
                    "type": "error",
                    "message": err,
                }),
            );
        }
    }

    if let Some(ref s) = sink {
        s.emit(
            "prompt-update",
            json!({
                "session_id": child_session_id,
                "type": "stop",
            }),
        );
    }

    finish_delegation_guards(
        &mut git_cleanup,
        &mut ssh_guard,
        &mut container_guard,
        keep_alive,
        &finished_status,
    )
    .await;

    let final_snapshot = RemoteDelegationSnapshot {
        remote_task_id: remote_task_id.clone(),
        parent_session_id,
        session_id: child_session_id.clone(),
        node_id: node.id.clone(),
        node_name: node.name.clone(),
        node_kind: node.kind.clone(),
        title,
        status: finished_status.clone(),
        error: finished_error.clone(),
        keep_alive,
        remote_session_id: remote_session_id.clone(),
        remote_working_dir: remote_working_dir.clone(),
        output: accumulated_text.clone(),
        started_at,
        updated_at: Utc::now().to_rfc3339(),
    };
    tracker.upsert(final_snapshot.clone()).await;
    emit_remote_worker_update(&sink, &final_snapshot);

    DelegateRemoteTaskResult {
        session_id: child_session_id,
        remote_task_id,
        node_id: node.id,
        node_name: node.name,
        node_kind: node.kind,
        status: finished_status,
        error: finished_error,
        keep_alive,
        remote_session_id,
        remote_working_dir,
        output: accumulated_text,
    }
}

async fn execute_remote_delegation(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    tracker: Arc<RemoteDelegationTracker>,
    active_turns: Arc<StdMutex<HashMap<String, ActiveTurnEntry>>>,
    remote_session_cancels: Arc<
        tokio::sync::Mutex<HashMap<String, super::remote_session::RemoteCancelTx>>,
    >,
    parent_session: &crate::models::Session,
    node: &worker_nodes::WorkerNode,
    remote_task_id: &str,
    input: &DelegateRemoteTaskInput,
    conn: PeerConnectionParams,
    ssh_guard: Option<DelegateSshTunnelGuard>,
    container_guard: Option<DelegateContainerGuard>,
) -> Result<DelegateRemoteTaskResult, String> {
    let base_title = derive_short_title(&input.prompt, input.title.as_deref());
    let child_title = format!("{} ({})", base_title, node.name);

    let child_session = service::create_session(
        db,
        parent_session.project_id.clone(),
        child_title,
        parent_session.agent_connection_id.clone(),
    )
    .await?;

    let now = Utc::now();
    let sync_mode_val = if conn.sync_strategy == SYNC_STRATEGY_NONE {
        crate::models::REMOTE_SYNC_MODE_EXISTING_PATH
    } else {
        crate::models::REMOTE_SYNC_MODE_GIT_BUNDLE
    };
    let _ = query(
        "UPDATE sessions SET parent_session_id = ?, worker_node_id = ?, remote_working_dir = ?, remote_sync_mode = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&parent_session.id)
    .bind(&node.id)
    .bind(&conn.remote_working_dir)
    .bind(sync_mode_val)
    .bind(&now)
    .bind(&child_session.id)
    .execute(db)
    .await;

    if input.render_markdown {
        let _ = service::create_agent_prompt_message(db, &child_session.id, &input.prompt).await;
    } else {
        let _ = service::create_message(
            db,
            child_session.id.clone(),
            "user".to_string(),
            input.prompt.clone(),
            None,
        )
        .await;
    }

    let mut git_cleanup = DelegateGitCleanupGuard::new();

    // Prepare git sync if local session has a git working directory and sync_strategy != "none"
    let local_dir = resolve_session_local_working_dir(db, parent_session).await;
    let is_local_git = local_dir
        .as_ref()
        .map(|p| p.exists() && resolve_repo_root(&p.to_string_lossy()).is_ok())
        .unwrap_or(false);

    let sync_spec = if conn.sync_strategy == SYNC_STRATEGY_NONE || !is_local_git {
        RemoteSyncSpec::None
    } else {
        let local_working_dir = local_dir
            .as_ref()
            .unwrap()
            .to_string_lossy()
            .to_string();
        git_cleanup.local_dir = Some(local_working_dir.clone());

        let dir_for_snap = local_working_dir.clone();
        let snapshot = tokio::task::spawn_blocking(move || {
            snapshot_working_tree(&dir_for_snap, Some("refs/helix-snapshots"))
        })
        .await
        .map_err(|e| format!("Snapshot task panicked: {}", e))??;
        git_cleanup.snapshot_ref = snapshot.snapshot_ref.clone();

        if conn.sync_strategy == SYNC_STRATEGY_GIT_BUNDLE {
            let dir_for_bundle = local_working_dir.clone();
            let sha_for_bundle = snapshot.commit_sha.clone();
            let (_sha, bundle_bytes) = tokio::task::spawn_blocking(move || {
                create_git_bundle_bytes(&dir_for_bundle, &sha_for_bundle)
            })
            .await
            .map_err(|e| format!("Git bundle creation task panicked: {}", e))??;

            let upload_url = format!("{}/api/worker/tasks/{}/bundle", conn.peer_url, remote_task_id);
            let upload_client = reqwest::Client::builder()
                .timeout(Duration::from_secs(120))
                .build()
                .map_err(|e| format!("Failed to build bundle upload HTTP client: {}", e))?;
            let mut upload_req = upload_client
                .post(&upload_url)
                .header("Authorization", format!("Bearer {}", conn.peer_token))
                .header("Content-Type", "application/octet-stream")
                .body(bundle_bytes);
            if let Some(ref dev_id) = conn.peer_device_id {
                upload_req = upload_req.header("X-Helix-Device-Id", dev_id);
            }
            let upload_resp = upload_req.send().await.map_err(|e| {
                format!(
                    "Failed to push git bundle to peer '{}' ({}): {}",
                    node.name, upload_url, e
                )
            })?;
            if !upload_resp.status().is_success() {
                let status = upload_resp.status();
                let body = upload_resp.text().await.unwrap_or_default();
                return Err(format!(
                    "Peer '{}' rejected git bundle upload (HTTP {}): {}",
                    node.name, status, body
                ));
            }
            let bundle_id = upload_resp.json::<Value>().await.ok().and_then(|v| {
                v.get("bundleId")
                    .and_then(|b| b.as_str())
                    .map(|s| s.to_string())
            });

            RemoteSyncSpec::GitBundlePush {
                bundle_id,
                commit_sha: Some(snapshot.commit_sha),
            }
        } else {
            let short_task = &remote_task_id[..8.min(remote_task_id.len())];
            let branch = format!("helix-delegate-{}", short_task);
            let dir_for_push = local_working_dir.clone();
            let sha_for_push = snapshot.commit_sha.clone();
            let branch_for_push = branch.clone();
            tokio::task::spawn_blocking(move || {
                push_ephemeral_branch(&dir_for_push, "origin", &sha_for_push, &branch_for_push)
            })
            .await
            .map_err(|e| format!("Git push task panicked: {}", e))??;

            git_cleanup.remote_branch = Some(("origin".to_string(), branch.clone()));
            RemoteSyncSpec::GitRemote {
                remote: Some("origin".to_string()),
                branch,
                commit_sha: Some(snapshot.commit_sha),
            }
        }
    };

    // Connect to peer /api/events WS BEFORE dispatching POST /api/worker/tasks
    let http_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    let ws_url = match request_ws_ticket(
        &http_client,
        &conn.peer_url,
        &conn.peer_token,
        conn.peer_device_id.as_deref(),
    )
    .await?
    {
        Some(ticket) => build_peer_events_ws_url_with_ticket(&conn.peer_url, &ticket)?,
        None => build_peer_events_ws_url(
            &conn.peer_url,
            Some(&conn.peer_token),
            conn.peer_device_id.as_deref(),
        )?,
    };

    let (ws_stream, _) = tokio_tungstenite::connect_async(&ws_url).await.map_err(|e| {
        format!(
            "Failed to connect to peer events WebSocket on '{}': {}",
            node.name, e
        )
    })?;

    let requested_perm_mode = if input.auto_approve {
        PERMISSION_MODE_ALLOW_ALL
    } else {
        PERMISSION_MODE_ASK
    };
    let effective_perm_mode = clamp_permission_mode(requested_perm_mode, &node.max_permission_mode);

    let effective_agent_id = input
        .agent_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .or(conn.remote_agent_connection_id)
        .or_else(|| node.default_agent_connection_id.clone());

    let effective_use_worktree =
        input.use_worktree || !matches!(sync_spec, RemoteSyncSpec::None);

    let should_propagate_skills = input.propagate_skills.unwrap_or(node.propagate_skills);
    let propagated_skills = if should_propagate_skills {
        crate::skills::package_enabled_skills_for_dir(
            db,
            parent_session.project_id.as_deref(),
            local_dir.as_deref(),
            None,
        )
        .await
        .map(|r| r.skills)
        .unwrap_or_default()
    } else {
        Vec::new()
    };

    let spec = RemoteTaskSpec {
        remote_task_id: remote_task_id.to_string(),
        run_id: String::new(),
        task_id: remote_task_id.to_string(),
        task_key: "DELEGATE".to_string(),
        title: base_title.clone(),
        prompt: input.prompt.clone(),
        working_dir: conn.remote_working_dir,
        sync: sync_spec,
        use_worktree: effective_use_worktree,
        agent_connection_id: effective_agent_id,
        agent_kind: None,
        agent_name: None,
        model: None,
        config_options: input.config_options.clone(),
        binding_policy: "fallback".to_string(),
        binding_layers: Vec::new(),
        coordinator_mcp_url: String::new(),
        coordinator_mcp_token: String::new(),
        mcp_via_ws: false,
        auto_approve: effective_perm_mode == PERMISSION_MODE_ALLOW_ALL,
        max_permission_mode: Some(node.max_permission_mode.clone()),
        max_continuations: 0,
        keep_alive: input.keep_alive,
        propagated_skills,
        inject_skills_catalog: if should_propagate_skills {
            Some(true)
        } else {
            None
        },
    };

    let dispatch_url = format!("{}/api/worker/tasks", conn.peer_url);
    let mut req = http_client
        .post(&dispatch_url)
        .header("Authorization", format!("Bearer {}", conn.peer_token))
        .json(&spec);
    if let Some(ref dev_id) = conn.peer_device_id {
        req = req.header("X-Helix-Device-Id", dev_id);
    }
    let resp = req.send().await.map_err(|e| {
        format!(
            "Failed to dispatch delegated task to peer '{}' ({}): {}",
            node.name, dispatch_url, e
        )
    })?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Peer '{}' rejected remote task dispatch (HTTP {}): {}",
            node.name, status, body
        ));
    }
    let _ = resp.json::<RemoteTaskAccepted>().await;

    let started_at = Utc::now().to_rfc3339();
    let initial_snapshot = RemoteDelegationSnapshot {
        remote_task_id: remote_task_id.to_string(),
        parent_session_id: parent_session.id.clone(),
        session_id: child_session.id.clone(),
        node_id: node.id.clone(),
        node_name: node.name.clone(),
        node_kind: node.kind.clone(),
        title: base_title.clone(),
        status: "running".to_string(),
        error: None,
        keep_alive: input.keep_alive,
        remote_session_id: None,
        remote_working_dir: None,
        output: String::new(),
        started_at: started_at.clone(),
        updated_at: started_at.clone(),
    };
    tracker.upsert(initial_snapshot.clone()).await;
    emit_remote_worker_update(&sink, &initial_snapshot);

    let turn_id = service::next_active_turn_id();
    let active_turn_entry = ActiveTurnEntry {
        turn_id,
        started_at_ms: Utc::now().timestamp_millis(),
        streaming_text: Arc::new(StdMutex::new(String::new())),
        streaming_thought: Arc::new(StdMutex::new(String::new())),
        tool_calls: Arc::new(StdMutex::new(Vec::new())),
        plan: Arc::new(StdMutex::new(Vec::new())),
        subagents: Arc::new(StdMutex::new(Vec::new())),
        compactions: Arc::new(StdMutex::new(Vec::new())),
    };
    let active_turn_guard = ActiveTurnGuard::register(
        Arc::clone(&active_turns),
        child_session.id.clone(),
        turn_id,
        active_turn_entry.clone(),
        None,
        sink.clone(),
        Some(db.clone()),
        None,
    );
    let turn_started_at = Utc::now();
    active_turn_guard.set_turn_started_at(turn_started_at);
    let _ = sqlx::query(
        "UPDATE sessions SET completion_state = 'running', completion_error = NULL, failure_category = NULL, active_turn_started_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(turn_started_at)
    .bind(turn_started_at)
    .bind(&child_session.id)
    .execute(db)
    .await;

    let (cancel_tx, cancel_rx) = tokio::sync::mpsc::unbounded_channel();
    remote_session_cancels
        .lock()
        .await
        .insert(child_session.id.clone(), cancel_tx.clone());

    if input.detach {
        let session_id_ret = child_session.id.clone();
        let node_id_ret = node.id.clone();
        let node_name_ret = node.name.clone();
        let node_kind_ret = node.kind.clone();
        let remote_task_id_ret = remote_task_id.to_string();
        let keep_alive = input.keep_alive;

        let db_bg = db.clone();
        let node_bg = node.clone();
        let remote_task_id_bg = remote_task_id.to_string();
        let parent_session_id_bg = parent_session.id.clone();
        let peer_url_bg = conn.peer_url.clone();
        let peer_token_bg = conn.peer_token.clone();
        let peer_device_id_bg = conn.peer_device_id.clone();
        tokio::spawn(async move {
            let _ = stream_remote_delegation_events(
                sink,
                db_bg,
                tracker,
                active_turn_entry,
                active_turn_guard,
                remote_session_cancels,
                cancel_tx,
                cancel_rx,
                peer_url_bg,
                peer_token_bg,
                peer_device_id_bg,
                parent_session_id_bg,
                child_session.id,
                base_title,
                started_at,
                node_bg,
                remote_task_id_bg,
                keep_alive,
                true,
                ws_stream,
                git_cleanup,
                ssh_guard,
                container_guard,
            )
            .await;
        });

        return Ok(DelegateRemoteTaskResult {
            session_id: session_id_ret,
            remote_task_id: remote_task_id_ret,
            node_id: node_id_ret,
            node_name: node_name_ret,
            node_kind: node_kind_ret,
            status: "running".to_string(),
            error: None,
            keep_alive,
            remote_session_id: None,
            remote_working_dir: None,
            output: String::new(),
        });
    }

    Ok(Box::pin(stream_remote_delegation_events(
        sink,
        db.clone(),
        tracker,
        active_turn_entry,
        active_turn_guard,
        remote_session_cancels,
        cancel_tx,
        cancel_rx,
        conn.peer_url,
        conn.peer_token,
        conn.peer_device_id,
        parent_session.id.clone(),
        child_session.id,
        base_title,
        started_at,
        node.clone(),
        remote_task_id.to_string(),
        input.keep_alive,
        false,
        ws_stream,
        git_cleanup,
        ssh_guard,
        container_guard,
    ))
    .await)
}
