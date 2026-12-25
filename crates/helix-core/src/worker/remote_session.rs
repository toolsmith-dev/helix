use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use chrono::Utc;
use futures::StreamExt;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::query;
use tokio::sync::{mpsc, oneshot, watch, Mutex as TokioMutex};

pub type RemoteCancelReplyTx = oneshot::Sender<Result<(), String>>;
pub type RemoteCancelTx = mpsc::UnboundedSender<RemoteCancelReplyTx>;
pub type RemoteCancelRx = mpsc::UnboundedReceiver<RemoteCancelReplyTx>;

const REMOTE_CANCEL_MAX_ATTEMPTS: usize = 2;
const REMOTE_CANCEL_RETRY_DELAY: Duration = Duration::from_millis(200);
const REMOTE_CANCEL_HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const POST_RPC_STOP_GRACE: Duration = Duration::from_secs(2);
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

use crate::acp::protocol::PlanEntry;
use crate::db::Db;
use crate::events::EventSink;
use crate::models::{
    normalize_remote_sync_mode, ContextTransferMode, HandoffDividerPayload, Session,
    REMOTE_SYNC_MODE_EXISTING_PATH, REMOTE_SYNC_MODE_GIT_BUNDLE, REMOTE_SYNC_MODE_NONE,
};
use crate::service::{
    self, AcpConsoleEvent, AcpLogEvent, AcpSessionManager, ActiveTurnEntry, FileChangeEntry,
    PersistedCompaction, PersistedSubagent, PersistedToolCall, PromptAttachment, RevertDiffResult,
    SessionLiveState, SessionRemoteDirectoryListing, WorkspaceFileContent, WorkspaceFileDownload,
};
use crate::teamwork::executor::{build_peer_events_ws_url, build_peer_events_ws_url_with_ticket};
use crate::terminal::{PtyScrollback, PtySessionInfo};
use crate::worker_nodes::{
    self, clamp_permission_mode, pin_worker_node_environment_id, verify_environment_id,
    UpsertProjectNodeMappingInput, WorkerNode, PERMISSION_MODE_ALLOW_ALL, SYNC_STRATEGY_NONE,
    WORKER_KIND_CONTAINER_PROFILE, WORKER_KIND_REMOTE_HELIX, WORKER_KIND_SSH_REMOTE,
};

use super::container::{
    sanitize_container_name, ActiveWorkerContainer, CliContainerRuntime, ContainerLaunchRequest,
    ContainerProfileConfig, ContainerRuntime,
};
use super::delegate::default_remote_working_dir;
use super::git_sync::{
    create_git_bundle_bytes, delete_local_ref, resolve_repo_root, snapshot_working_tree,
};
use super::peer::{RemoteSyncSpec, RemoteTaskAccepted, RemoteTaskSpec};
use super::ssh::SshWorkerConfig;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionWorkerOptions {
    #[serde(default)]
    pub worker_node_id: Option<String>,
    #[serde(default)]
    pub remote_working_dir: Option<String>,
    #[serde(default)]
    pub remote_sync_mode: Option<String>,
    #[serde(default)]
    pub save_project_mapping: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffSessionWorkerInput {
    pub session_id: String,
    #[serde(default)]
    pub target_worker_node_id: Option<String>,
    #[serde(default)]
    pub remote_working_dir: Option<String>,
    #[serde(default)]
    pub remote_sync_mode: Option<String>,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default)]
    pub context_mode: Option<String>,
    #[serde(default)]
    pub save_project_mapping: Option<bool>,
}

#[derive(Debug, Clone)]
pub struct ResolvedPeerEndpoint {
    pub node: WorkerNode,
    pub peer_url: String,
    pub peer_token: String,
    pub peer_device_id: Option<String>,
    pub container_recreated: bool,
}

#[derive(Clone)]
struct RemotePtyEntry {
    local_pty_id: String,
    remote_pty_id: String,
    local_session_id: Option<String>,
    peer_url: String,
    peer_token: String,
    peer_device_id: Option<String>,
    info: PtySessionInfo,
    stop_tx: watch::Sender<bool>,
}

#[derive(Default)]
pub struct RemotePtyManager {
    entries: TokioMutex<HashMap<String, RemotePtyEntry>>,
}

impl RemotePtyManager {
    pub async fn has(&self, pty_id: &str) -> bool {
        self.entries.lock().await.contains_key(pty_id)
    }

    pub async fn list(&self, session_id: Option<&str>) -> Vec<PtySessionInfo> {
        let guard = self.entries.lock().await;
        guard
            .values()
            .filter(|e| match session_id {
                Some(sid) => e.local_session_id.as_deref() == Some(sid),
                None => true,
            })
            .map(|e| e.info.clone())
            .collect()
    }

    pub async fn create(
        &self,
        endpoint: &ResolvedPeerEndpoint,
        event_sink: Option<Arc<dyn EventSink>>,
        local_session_id: Option<String>,
        remote_session_id: Option<String>,
        cwd: Option<String>,
        shell: Option<String>,
        cols: Option<u16>,
        rows: Option<u16>,
        title: Option<String>,
    ) -> Result<PtySessionInfo, String> {
        let ws_stream = connect_peer_events_ws(endpoint).await?;

        let mut remote_info: PtySessionInfo = peer_rpc_call(
            endpoint,
            "pty_create",
            json!({
                "sessionId": remote_session_id,
                "cwd": cwd,
                "shell": shell,
                "cols": cols,
                "rows": rows,
                "title": title,
            }),
        )
        .await?;

        let remote_pty_id = remote_info.id.clone();
        let local_pty_id = format!("rpty-{}-{}", endpoint.node.id, remote_pty_id);
        remote_info.id = local_pty_id.clone();
        remote_info.session_id = local_session_id.clone();

        let (stop_tx, mut stop_rx) = watch::channel(false);
        let entry = RemotePtyEntry {
            local_pty_id: local_pty_id.clone(),
            remote_pty_id: remote_pty_id.clone(),
            local_session_id: local_session_id.clone(),
            peer_url: endpoint.peer_url.clone(),
            peer_token: endpoint.peer_token.clone(),
            peer_device_id: endpoint.peer_device_id.clone(),
            info: remote_info.clone(),
            stop_tx,
        };
        self.entries
            .lock()
            .await
            .insert(local_pty_id.clone(), entry);

        let entries_ref = Arc::new(());
        let _ = entries_ref;
        let local_id_bg = local_pty_id.clone();
        let remote_id_bg = remote_pty_id.clone();
        let local_sid_bg = local_session_id.clone();
        tokio::spawn(async move {
            let (_, mut ws_rx) = ws_stream.split();
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            break;
                        }
                    }
                    msg = ws_rx.next() => {
                        let Some(msg_res) = msg else { break };
                        let Ok(WsMessage::Text(text)) = msg_res else { continue };
                        let Ok(envelope) = serde_json::from_str::<Value>(text.as_str()) else { continue };
                        let Some(event_name) = envelope.get("event").and_then(|v| v.as_str()) else { continue };
                        if event_name != "pty-output" && event_name != "pty-exit" {
                            continue;
                        }
                        let mut payload = envelope.get("payload").cloned().unwrap_or(Value::Null);
                        let matches_pty = payload
                            .get("ptyId")
                            .and_then(|v| v.as_str())
                            == Some(remote_id_bg.as_str());
                        if !matches_pty {
                            continue;
                        }
                        if let Some(obj) = payload.as_object_mut() {
                            obj.insert("ptyId".to_string(), json!(local_id_bg));
                            if let Some(ref sid) = local_sid_bg {
                                obj.insert("sessionId".to_string(), json!(sid));
                            }
                        }
                        if let Some(ref sink) = event_sink {
                            sink.emit(event_name, payload);
                        }
                        if event_name == "pty-exit" {
                            break;
                        }
                    }
                }
            }
        });

        Ok(remote_info)
    }

    pub async fn write(&self, pty_id: &str, data: &str) -> Result<(), String> {
        let entry = self
            .entries
            .lock()
            .await
            .get(pty_id)
            .cloned()
            .ok_or_else(|| format!("Remote PTY '{}' not found", pty_id))?;
        let _: Value = peer_rpc_raw(
            &entry.peer_url,
            &entry.peer_token,
            entry.peer_device_id.as_deref(),
            "pty_write",
            json!({ "ptyId": entry.remote_pty_id, "data": data }),
        )
        .await?;
        Ok(())
    }

    pub async fn resize(&self, pty_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let mut guard = self.entries.lock().await;
        let entry = guard
            .get_mut(pty_id)
            .ok_or_else(|| format!("Remote PTY '{}' not found", pty_id))?;
        entry.info.cols = cols;
        entry.info.rows = rows;
        let cloned = entry.clone();
        drop(guard);
        let _: Value = peer_rpc_raw(
            &cloned.peer_url,
            &cloned.peer_token,
            cloned.peer_device_id.as_deref(),
            "pty_resize",
            json!({ "ptyId": cloned.remote_pty_id, "cols": cols, "rows": rows }),
        )
        .await?;
        Ok(())
    }

    pub async fn get_scrollback(&self, pty_id: &str) -> Result<PtyScrollback, String> {
        let entry = self
            .entries
            .lock()
            .await
            .get(pty_id)
            .cloned()
            .ok_or_else(|| format!("Remote PTY '{}' not found", pty_id))?;
        let mut sb: PtyScrollback = peer_rpc_raw(
            &entry.peer_url,
            &entry.peer_token,
            entry.peer_device_id.as_deref(),
            "pty_get_scrollback",
            json!({ "ptyId": entry.remote_pty_id }),
        )
        .await?;
        sb.pty_id = entry.local_pty_id;
        Ok(sb)
    }

    pub async fn close(&self, pty_id: &str) -> Result<(), String> {
        let entry = self
            .entries
            .lock()
            .await
            .remove(pty_id)
            .ok_or_else(|| format!("Remote PTY '{}' not found", pty_id))?;
        let _ = entry.stop_tx.send(true);
        let _: Value = peer_rpc_raw(
            &entry.peer_url,
            &entry.peer_token,
            entry.peer_device_id.as_deref(),
            "pty_close",
            json!({ "ptyId": entry.remote_pty_id }),
        )
        .await?;
        Ok(())
    }
}

struct RemoteActiveTurnGuard {
    active_turns: Arc<StdMutex<HashMap<String, ActiveTurnEntry>>>,
    session_id: String,
    streaming_text_ptr: *const StdMutex<String>,
}

unsafe impl Send for RemoteActiveTurnGuard {}
unsafe impl Sync for RemoteActiveTurnGuard {}

impl Drop for RemoteActiveTurnGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.active_turns.lock() {
            let should_remove = map
                .get(&self.session_id)
                .map(|entry| {
                    std::ptr::eq(Arc::as_ptr(&entry.streaming_text), self.streaming_text_ptr)
                })
                .unwrap_or(false);
            if should_remove {
                map.remove(&self.session_id);
            }
        }
    }
}

struct LocalGitSnapshotGuard {
    local_dir: Option<String>,
    snapshot_ref: Option<String>,
}

impl Drop for LocalGitSnapshotGuard {
    fn drop(&mut self) {
        if let (Some(dir), Some(r)) = (self.local_dir.take(), self.snapshot_ref.take()) {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    let _ = delete_local_ref(&dir, &r);
                });
            }
        }
    }
}

async fn poll_container_health(base_url: &str, timeout: Duration) -> Result<(), String> {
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
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    Err(format!(
        "Timed out waiting for container health at {} ({})",
        health_url, last_err
    ))
}

pub async fn resolve_peer_endpoint_for_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    node: &WorkerNode,
    session_id: &str,
) -> Result<ResolvedPeerEndpoint, String> {
    resolve_peer_endpoint_with_runtime(
        db,
        acp_manager,
        node,
        session_id,
        Arc::new(CliContainerRuntime),
    )
    .await
}

pub async fn resolve_peer_endpoint_with_runtime(
    db: &Db,
    acp_manager: &AcpSessionManager,
    node: &WorkerNode,
    session_id: &str,
    container_runtime: Arc<dyn ContainerRuntime>,
) -> Result<ResolvedPeerEndpoint, String> {
    if !node.enabled {
        return Err(format!("Worker node '{}' is disabled.", node.name));
    }

    match node.kind.as_str() {
        WORKER_KIND_REMOTE_HELIX => {
            let token = worker_nodes::get_worker_node_token(db, &acp_manager.secret_store, &node.id)
                .await?
                .ok_or_else(|| {
                    format!(
                        "Worker node '{}' has no auth token configured — pair it in Settings → Worker Nodes.",
                        node.name
                    )
                })?;
            let peer_url = node.url.trim().trim_end_matches('/').to_string();
            if peer_url.is_empty() {
                return Err(format!("Worker node '{}' has an empty URL.", node.name));
            }
            let http_client = reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
            let health_url = format!("{}/api/health", peer_url);
            let resp = http_client.get(&health_url).send().await.map_err(|e| {
                format!(
                    "Failed to reach worker '{}' at {}: {}",
                    node.name, health_url, e
                )
            })?;
            if !resp.status().is_success() {
                return Err(format!(
                    "Worker '{}' health check failed (HTTP {}).",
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
            Ok(ResolvedPeerEndpoint {
                node: node.clone(),
                peer_url,
                peer_token: token,
                peer_device_id: node.device_id.clone(),
                container_recreated: false,
            })
        }
        WORKER_KIND_SSH_REMOTE => {
            let ssh_cfg = SshWorkerConfig::from_json(&node.config_json).map_err(|e| {
                format!("Invalid SSH worker config on '{}': {}", node.name, e)
            })?;
            let stored_token =
                worker_nodes::get_worker_node_token(db, &acp_manager.secret_store, &node.id)
                    .await?;
            let tunnel_key = format!("remote-session-{}", session_id);
            let handle = acp_manager
                .ssh_tunnels
                .ensure_tunnel(&tunnel_key, &ssh_cfg, stored_token, node.device_id.clone())
                .await
                .map_err(|e| {
                    format!(
                        "Failed to establish SSH tunnel to worker '{}' ({}): {}",
                        node.name, ssh_cfg.destination, e
                    )
                })?;
            if let Some(new_env_id) = verify_environment_id(
                &node.name,
                node.environment_id.as_deref(),
                handle.environment_id.as_deref(),
            )? {
                let _ = pin_worker_node_environment_id(db, &node.id, &new_env_id).await;
            }
            Ok(ResolvedPeerEndpoint {
                node: node.clone(),
                peer_url: handle.base_url.trim_end_matches('/').to_string(),
                peer_token: handle.token,
                peer_device_id: Some(handle.device_id),
                container_recreated: false,
            })
        }
        WORKER_KIND_CONTAINER_PROFILE => {
            let container_key = format!("remote-session-{}", session_id);
            if let Some(existing) = acp_manager
                .active_worker_containers
                .lock()
                .await
                .get(&container_key)
                .cloned()
            {
                if poll_container_health(&existing.base_url, Duration::from_secs(3))
                    .await
                    .is_ok()
                {
                    return Ok(ResolvedPeerEndpoint {
                        node: node.clone(),
                        peer_url: existing.base_url.trim_end_matches('/').to_string(),
                        peer_token: existing.token,
                        peer_device_id: Some(existing.device_id),
                        container_recreated: false,
                    });
                }
                acp_manager
                    .active_worker_containers
                    .lock()
                    .await
                    .remove(&container_key);
            }

            let profile = ContainerProfileConfig::from_json(&node.config_json).map_err(|e| {
                format!(
                    "Invalid container profile configuration on '{}': {}",
                    node.name, e
                )
            })?;
            let ephemeral_token = format!("hwc_{}", Uuid::new_v4().simple());
            let ephemeral_device_id = format!("container-sess-{}", Uuid::new_v4().simple());
            let container_name = sanitize_container_name(&format!(
                "helix-sess-{}",
                &session_id[..8.min(session_id.len())]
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
                    "Failed to start worker container for '{}': {}",
                    node.name, e
                )
            })?;

            if let Err(e) = poll_container_health(&started.base_url, Duration::from_secs(45)).await
            {
                let _ = container_runtime
                    .remove(&profile.runtime, &started.container_id)
                    .await;
                return Err(format!(
                    "Worker container '{}' failed health check: {}",
                    node.name, e
                ));
            }

            acp_manager.active_worker_containers.lock().await.insert(
                container_key,
                ActiveWorkerContainer {
                    runtime: profile.runtime.clone(),
                    container_id: started.container_id,
                    base_url: started.base_url.clone(),
                    token: ephemeral_token.clone(),
                    device_id: ephemeral_device_id.clone(),
                },
            );

            Ok(ResolvedPeerEndpoint {
                node: node.clone(),
                peer_url: started.base_url.trim_end_matches('/').to_string(),
                peer_token: ephemeral_token,
                peer_device_id: Some(ephemeral_device_id),
                container_recreated: true,
            })
        }
        other => Err(format!(
            "Worker node '{}' has unsupported kind '{}' for remote-bound sessions.",
            node.name, other
        )),
    }
}

pub async fn peer_rpc_raw<T: DeserializeOwned>(
    peer_url: &str,
    peer_token: &str,
    peer_device_id: Option<&str>,
    command: &str,
    body: Value,
) -> Result<T, String> {
    peer_rpc_raw_with_timeout(
        peer_url,
        peer_token,
        peer_device_id,
        command,
        body,
        Duration::from_secs(180),
    )
    .await
}

pub async fn peer_rpc_raw_with_timeout<T: DeserializeOwned>(
    peer_url: &str,
    peer_token: &str,
    peer_device_id: Option<&str>,
    command: &str,
    body: Value,
    timeout: Duration,
) -> Result<T, String> {
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
    let url = format!("{}/api/rpc/{}", peer_url.trim_end_matches('/'), command);
    let mut req = client
        .post(&url)
        .header("Authorization", format!("Bearer {}", peer_token))
        .json(&body);
    if let Some(dev_id) = peer_device_id.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("X-Helix-Device-Id", dev_id);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Peer RPC '{}' at {} failed: {}", command, url, e))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        let detail = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
            .unwrap_or(text);
        return Err(format!(
            "Peer RPC '{}' failed (HTTP {}): {}",
            command, status, detail
        ));
    }
    resp.json::<T>()
        .await
        .map_err(|e| format!("Invalid JSON response from peer RPC '{}': {}", command, e))
}

pub async fn peer_rpc_call<T: DeserializeOwned>(
    endpoint: &ResolvedPeerEndpoint,
    command: &str,
    body: Value,
) -> Result<T, String> {
    peer_rpc_raw(
        &endpoint.peer_url,
        &endpoint.peer_token,
        endpoint.peer_device_id.as_deref(),
        command,
        body,
    )
    .await
}

pub async fn peer_rpc_call_with_timeout<T: DeserializeOwned>(
    endpoint: &ResolvedPeerEndpoint,
    command: &str,
    body: Value,
    timeout: Duration,
) -> Result<T, String> {
    peer_rpc_raw_with_timeout(
        &endpoint.peer_url,
        &endpoint.peer_token,
        endpoint.peer_device_id.as_deref(),
        command,
        body,
        timeout,
    )
    .await
}

pub(crate) fn drain_pending_cancel_requests(
    cancel_rx: &mut RemoteCancelRx,
) -> Vec<RemoteCancelReplyTx> {
    let mut pending = Vec::new();
    while let Ok(reply_tx) = cancel_rx.try_recv() {
        pending.push(reply_tx);
    }
    pending
}

pub(crate) fn respond_all_cancels(waiters: Vec<RemoteCancelReplyTx>, result: Result<(), String>) {
    for tx in waiters {
        let _ = tx.send(result.clone());
    }
}

async fn await_or_cancel<F, T>(
    fut: F,
    cancel_rx: &mut RemoteCancelRx,
) -> Result<Option<T>, String>
where
    F: std::future::Future<Output = Result<T, String>>,
{
    let pending = drain_pending_cancel_requests(cancel_rx);
    if !pending.is_empty() {
        respond_all_cancels(pending, Ok(()));
        return Ok(None);
    }
    tokio::select! {
        biased;
        Some(reply_tx) = cancel_rx.recv() => {
            let mut waiters = vec![reply_tx];
            waiters.extend(drain_pending_cancel_requests(cancel_rx));
            respond_all_cancels(waiters, Ok(()));
            Ok(None)
        }
        res = fut => res.map(Some),
    }
}

async fn send_remote_cancel_prompt_with_retry(
    endpoint: &ResolvedPeerEndpoint,
    remote_sid: &str,
) -> Result<(), String> {
    let mut last_err = String::new();
    for attempt in 1..=REMOTE_CANCEL_MAX_ATTEMPTS {
        match peer_rpc_call_with_timeout::<Value>(
            endpoint,
            "cancel_prompt",
            json!({ "sessionId": remote_sid }),
            REMOTE_CANCEL_HTTP_TIMEOUT,
        )
        .await
        {
            Ok(_) => return Ok(()),
            Err(err) => {
                last_err = err;
                if attempt < REMOTE_CANCEL_MAX_ATTEMPTS {
                    tokio::time::sleep(REMOTE_CANCEL_RETRY_DELAY).await;
                }
            }
        }
    }
    Err(format!(
        "Failed to cancel remote turn on worker '{}': {}",
        endpoint.node.name, last_err
    ))
}

pub(crate) async fn send_remote_task_cancel_with_retry(
    peer_url: &str,
    peer_token: &str,
    peer_device_id: Option<&str>,
    node_name: &str,
    remote_task_id: &str,
) -> Result<(), String> {
    let http_client = reqwest::Client::builder()
        .timeout(REMOTE_CANCEL_HTTP_TIMEOUT)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
    let cancel_url = format!(
        "{}/api/worker/tasks/{}/cancel",
        peer_url.trim_end_matches('/'),
        remote_task_id
    );
    let mut last_err = String::new();
    for attempt in 1..=REMOTE_CANCEL_MAX_ATTEMPTS {
        let mut req = http_client
            .post(&cancel_url)
            .header("Authorization", format!("Bearer {}", peer_token));
        if let Some(dev_id) = peer_device_id.map(str::trim).filter(|s| !s.is_empty()) {
            req = req.header("X-Helix-Device-Id", dev_id);
        }
        match req.send().await {
            Ok(resp) if resp.status().is_success() => return Ok(()),
            Ok(resp) => {
                let status = resp.status();
                let body = resp.text().await.unwrap_or_default();
                let detail = serde_json::from_str::<Value>(&body)
                    .ok()
                    .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
                    .unwrap_or(body);
                last_err = format!("HTTP {}: {}", status, detail);
            }
            Err(e) => {
                last_err = e.to_string();
            }
        }
        if attempt < REMOTE_CANCEL_MAX_ATTEMPTS {
            tokio::time::sleep(REMOTE_CANCEL_RETRY_DELAY).await;
        }
    }
    Err(format!(
        "Failed to cancel remote task '{}' on worker '{}': {}",
        remote_task_id, node_name, last_err
    ))
}

/// Directly forward `cancel_prompt` to the bound peer for an observed/reconnected
/// remote-bound session that does not currently have a local `send_remote_bound_prompt`
/// task registered in `remote_session_cancels`.
pub async fn cancel_remote_bound_session_direct(
    db: &Db,
    acp_manager: &AcpSessionManager,
    local_session_id: &str,
    worker_node_id: &str,
    remote_session_id: &str,
) -> Result<(), String> {
    let node = worker_nodes::get_worker_node(db, worker_node_id).await?;
    let endpoint = resolve_peer_endpoint_for_session(db, acp_manager, &node, local_session_id)
        .await?;
    send_remote_cancel_prompt_with_retry(&endpoint, remote_session_id).await
}

async fn request_ws_ticket(endpoint: &ResolvedPeerEndpoint) -> Result<Option<String>, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
    let ticket_url = format!(
        "{}/api/auth/ws-ticket",
        endpoint.peer_url.trim_end_matches('/')
    );
    let mut req = client
        .post(&ticket_url)
        .header("Authorization", format!("Bearer {}", endpoint.peer_token));
    if let Some(ref dev_id) = endpoint.peer_device_id {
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

pub async fn connect_peer_events_ws(
    endpoint: &ResolvedPeerEndpoint,
) -> Result<
    tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    String,
> {
    let ws_url = match request_ws_ticket(endpoint).await? {
        Some(ticket) => build_peer_events_ws_url_with_ticket(&endpoint.peer_url, &ticket)?,
        None => build_peer_events_ws_url(
            &endpoint.peer_url,
            Some(&endpoint.peer_token),
            endpoint.peer_device_id.as_deref(),
        )?,
    };
    let (ws_stream, _) = tokio_tungstenite::connect_async(&ws_url).await.map_err(|e| {
        format!(
            "Failed to connect to worker '{}' events WebSocket: {}",
            endpoint.node.name, e
        )
    })?;
    Ok(ws_stream)
}

async fn resolve_local_working_dir(db: &Db, session: &Session) -> Option<PathBuf> {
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

async fn build_rehydration_context(
    db: &Db,
    session_id: &str,
    current_user_prompt: &str,
) -> Option<String> {
    let messages = service::list_messages_for_session(db, session_id.to_string())
        .await
        .ok()?;
    let mut turns: Vec<(String, String)> = messages
        .into_iter()
        .filter(|m| (m.role == "user" || m.role == "assistant") && !m.content.trim().is_empty())
        .map(|m| (m.role, m.content))
        .collect();
    if let Some((last_role, last_content)) = turns.last() {
        if last_role == "user" && last_content.trim() == current_user_prompt.trim() {
            turns.pop();
        }
    }
    if turns.is_empty() {
        return None;
    }
    let recent: Vec<(String, String)> = if turns.len() > 10 {
        turns[turns.len() - 10..].to_vec()
    } else {
        turns
    };
    let mut buf = String::from(
        "[Reconnected Remote Session Context — prior conversation history on this session:]\n",
    );
    for (role, text) in recent {
        let label = if role == "user" { "User" } else { "Assistant" };
        let clipped: String = if text.chars().count() > 1500 {
            format!("{}…", text.chars().take(1500).collect::<String>())
        } else {
            text
        };
        buf.push_str(&format!("{}: {}\n\n", label, clipped));
    }
    buf.push_str("[End of prior context. Continue seamlessly with the latest user message below:]\n\n");
    Some(buf)
}

fn upsert_live_tool_call(
    tool_calls: &Arc<StdMutex<Vec<PersistedToolCall>>>,
    payload: &Value,
) -> Option<PersistedToolCall> {
    let call_id = payload
        .get("toolCallId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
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
        .filter(|s| !s.is_empty());

    if let Ok(mut list) = tool_calls.lock() {
        if let Some(existing) = list.iter_mut().find(|tc| tc.tool_call_id == call_id) {
            if let Some(t) = incoming_title {
                if t != "Tool call" || existing.title.is_empty() {
                    existing.title = t.to_string();
                }
            }
            if let Some(n) = incoming_name {
                existing.name = Some(n.to_string());
            }
            if let Some(s) = incoming_status {
                if !(service::is_terminal_tool_or_subagent_status(&existing.status)
                    && service::is_non_terminal_tool_or_subagent_status(s))
                {
                    existing.status = s.to_string();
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
            return Some(existing.clone());
        } else {
            let item = PersistedToolCall {
                tool_call_id: call_id.to_string(),
                title: incoming_title
                    .or(incoming_name)
                    .unwrap_or("Tool call")
                    .to_string(),
                name: incoming_name.map(String::from),
                status: incoming_status.unwrap_or("pending").to_string(),
                kind: incoming_kind.map(String::from),
                command: incoming_command.map(String::from),
                output: incoming_output.map(String::from),
                pruned: None,
            };
            list.push(item.clone());
            return Some(item);
        }
    }
    None
}

fn upsert_live_compaction(
    compactions: &Arc<StdMutex<Vec<PersistedCompaction>>>,
    payload: &Value,
) -> Option<PersistedCompaction> {
    let raw = payload.get("compaction")?;
    let incoming: PersistedCompaction = serde_json::from_value(raw.clone()).ok()?;
    if incoming.compaction_id.trim().is_empty() {
        return None;
    }
    if let Ok(mut list) = compactions.lock() {
        return Some(service::apply_compaction_update(
            &mut list,
            incoming.compaction_id,
            incoming.status,
            incoming.summary,
            incoming.error,
            incoming.before_tokens,
            incoming.after_tokens,
        ));
    }
    Some(incoming)
}

pub(crate) fn forward_remote_acp_log_to_store(
    sink: Option<&Arc<dyn EventSink>>,
    acp_logs: Option<&StdMutex<HashMap<String, std::collections::VecDeque<AcpLogEvent>>>>,
    local_session_id: &str,
    payload: &Value,
) -> bool {
    let direction = payload
        .get("direction")
        .and_then(|v| v.as_str())
        .unwrap_or("in")
        .to_string();
    let summary = payload
        .get("summary")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let raw = payload
        .get("raw")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if summary.is_empty() && raw.is_empty() {
        return false;
    }
    let timestamp = payload
        .get("timestamp")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| Utc::now().to_rfc3339());
    service::emit_acp_log(
        sink,
        acp_logs,
        AcpLogEvent {
            session_id: local_session_id.to_string(),
            timestamp,
            direction,
            summary,
            raw,
        },
    );
    true
}

pub(crate) fn forward_remote_acp_log(
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: &AcpSessionManager,
    local_session_id: &str,
    payload: &Value,
) -> bool {
    forward_remote_acp_log_to_store(
        sink,
        Some(&acp_manager.session_acp_logs),
        local_session_id,
        payload,
    )
}

pub(crate) fn forward_remote_acp_console_to_store(
    sink: Option<&Arc<dyn EventSink>>,
    console_logs: Option<&StdMutex<HashMap<String, std::collections::VecDeque<AcpConsoleEvent>>>>,
    local_session_id: &str,
    payload: &Value,
) -> bool {
    let text = match payload.get("text").and_then(|v| v.as_str()) {
        Some(t) => t.to_string(),
        None => return false,
    };
    let source = payload
        .get("source")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("info")
        .to_string();
    let title = payload
        .get("title")
        .and_then(|v| v.as_str())
        .map(String::from);
    let timestamp = payload
        .get("timestamp")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(String::from)
        .unwrap_or_else(|| Utc::now().to_rfc3339());
    service::emit_console_event(
        sink,
        console_logs,
        AcpConsoleEvent {
            session_id: local_session_id.to_string(),
            timestamp,
            source,
            title,
            text,
        },
    );
    true
}

pub(crate) fn forward_remote_acp_console(
    sink: Option<&Arc<dyn EventSink>>,
    acp_manager: &AcpSessionManager,
    local_session_id: &str,
    payload: &Value,
) -> bool {
    forward_remote_acp_console_to_store(
        sink,
        Some(&acp_manager.session_console_logs),
        local_session_id,
        payload,
    )
}

#[derive(Debug, Clone, Default)]
struct RemoteStopStats {
    stop_reason: Option<String>,
    steps: Option<i64>,
    llm_ms: Option<i64>,
    tool_ms: Option<i64>,
    ttft_ms: Option<i64>,
}

impl RemoteStopStats {
    fn capture_from_value(&mut self, val: &Value) {
        if let Some(sr) = val
            .get("stopReason")
            .or_else(|| val.get("stop_reason"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
        {
            self.stop_reason = Some(sr.to_string());
        }
        if let Some(steps) = val.get("steps").and_then(|v| v.as_i64()) {
            self.steps = Some(steps);
        }
        if let Some(llm_ms) = val.get("llmMs").and_then(|v| v.as_i64()) {
            self.llm_ms = Some(llm_ms);
        }
        if let Some(tool_ms) = val.get("toolMs").and_then(|v| v.as_i64()) {
            self.tool_ms = Some(tool_ms);
        }
        if let Some(ttft_ms) = val.get("ttftMs").and_then(|v| v.as_i64()) {
            self.ttft_ms = Some(ttft_ms);
        }
    }

    fn to_stop_payload(&self, session_id: &str) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("session_id".to_string(), json!(session_id));
        obj.insert("type".to_string(), json!("stop"));
        if let Some(ref sr) = self.stop_reason {
            obj.insert("stopReason".to_string(), json!(sr));
        }
        if let Some(steps) = self.steps {
            obj.insert("steps".to_string(), json!(steps));
        }
        if let Some(llm_ms) = self.llm_ms {
            obj.insert("llmMs".to_string(), json!(llm_ms));
        }
        if let Some(tool_ms) = self.tool_ms {
            obj.insert("toolMs".to_string(), json!(tool_ms));
        }
        if let Some(ttft_ms) = self.ttft_ms {
            obj.insert("ttftMs".to_string(), json!(ttft_ms));
        }
        Value::Object(obj)
    }
}

async fn sync_remote_logs_from_peer(
    endpoint: &ResolvedPeerEndpoint,
    acp_manager: &AcpSessionManager,
    sink: Option<&Arc<dyn EventSink>>,
    local_session_id: &str,
    remote_sid: &str,
    need_acp_logs: bool,
    need_console_logs: bool,
) {
    if !need_acp_logs && !need_console_logs {
        return;
    }
    let Ok(Some(remote_live)) = peer_rpc_call_with_timeout::<Option<SessionLiveState>>(
        endpoint,
        "get_session_live_state",
        json!({ "sessionId": remote_sid }),
        Duration::from_secs(5),
    )
    .await
    else {
        return;
    };
    if need_acp_logs {
        for mut entry in remote_live.acp_logs {
            entry.session_id = local_session_id.to_string();
            service::emit_acp_log(sink, Some(&acp_manager.session_acp_logs), entry);
        }
    }
    if need_console_logs {
        for mut entry in remote_live.console_entries {
            entry.session_id = local_session_id.to_string();
            service::emit_console_event(sink, Some(&acp_manager.session_console_logs), entry);
        }
    }
}

fn upsert_live_subagent(
    subagents: &Arc<StdMutex<Vec<PersistedSubagent>>>,
    payload: &Value,
) -> Option<PersistedSubagent> {
    let raw = payload.get("subagent")?;
    let incoming: PersistedSubagent = serde_json::from_value(raw.clone()).ok()?;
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

/// Route a user prompt on a remote-bound session (`session.worker_node_id.is_some()`)
/// to its bound worker node with keep-alive, streaming, and transparent reconnect/rehydration.
pub async fn send_remote_bound_prompt(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session: Session,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
) -> Result<(), String> {
    send_remote_bound_prompt_with_outcome(sink, db, acp_manager, session, content, attachments)
        .await
        .map(|_| ())
}

/// Same as `send_remote_bound_prompt`, returning `Ok(true)` if the remote turn ended
/// because it was cancelled, or `Ok(false)` on normal completion.
pub async fn send_remote_bound_prompt_with_outcome(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session: Session,
    content: String,
    attachments: Option<Vec<PromptAttachment>>,
) -> Result<bool, String> {
    let worker_node_id = session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Session is not bound to a remote worker node".to_string())?
        .to_string();

    let node = worker_nodes::get_worker_node(db, &worker_node_id).await?;

    // Note: callers (UI, pending-message drain loop, activity/app-control helpers)
    // persist the user message via `create_message` before invoking `send_prompt`,
    // matching local `send_prompt_inner` which never inserts a duplicate user row.

    let had_default_title = service::is_default_session_title(&session.title);
    let provisional_title: Option<String> = if had_default_title {
        let prov = service::shorten_session_title(&content);
        if !prov.is_empty() && !service::is_default_session_title(&prov) {
            if let Ok(updated) =
                service::update_session_title(db, session.id.clone(), prov.clone()).await
            {
                if let Some(ref s) = sink {
                    if let Ok(val) = serde_json::to_value(updated) {
                        s.emit("session-updated", val);
                    }
                }
            }
            Some(prov)
        } else {
            None
        }
    } else {
        None
    };
    let title_ctx = RemoteTitleContext {
        had_default_title,
        provisional_title,
        acp_title: Arc::new(StdMutex::new(None)),
    };

    let active_turn = ActiveTurnEntry {
        started_at_ms: Utc::now().timestamp_millis(),
        streaming_text: Arc::new(StdMutex::new(String::new())),
        streaming_thought: Arc::new(StdMutex::new(String::new())),
        tool_calls: Arc::new(StdMutex::new(Vec::new())),
        plan: Arc::new(StdMutex::new(Vec::new())),
        subagents: Arc::new(StdMutex::new(Vec::new())),
        compactions: Arc::new(StdMutex::new(Vec::new())),
    };
    let active_turn_guard = RemoteActiveTurnGuard {
        active_turns: Arc::clone(&acp_manager.active_turns),
        session_id: session.id.clone(),
        streaming_text_ptr: Arc::as_ptr(&active_turn.streaming_text),
    };
    if let Ok(mut active) = acp_manager.active_turns.lock() {
        active.insert(session.id.clone(), active_turn.clone());
    }
    if let Some(ref pid) = session.project_id {
        crate::activity::emit_project_activity_updated(db, acp_manager, sink.as_ref(), pid).await;
    }

    let (cancel_tx, mut cancel_rx) = mpsc::unbounded_channel::<RemoteCancelReplyTx>();
    acp_manager
        .remote_session_cancels
        .lock()
        .await
        .insert(session.id.clone(), cancel_tx.clone());

    let mut resolved_endpoint: Option<ResolvedPeerEndpoint> = None;
    let result = async {
        let Some(endpoint) = await_or_cancel(
            resolve_peer_endpoint_for_session(db, acp_manager, &node, &session.id),
            &mut cancel_rx,
        )
        .await?
        else {
            return Ok(RemoteTurnOutcome::cancelled());
        };
        resolved_endpoint = Some(endpoint.clone());

        run_remote_bound_turn(
            sink.clone(),
            db,
            acp_manager,
            &session,
            &endpoint,
            &content,
            attachments.as_deref(),
            &active_turn,
            &title_ctx,
            &mut cancel_rx,
        )
        .await
    }
    .await;

    {
        let mut cancels = acp_manager.remote_session_cancels.lock().await;
        if cancels
            .get(&session.id)
            .is_some_and(|existing| existing.same_channel(&cancel_tx))
        {
            cancels.remove(&session.id);
        }
    }
    // Reply Ok(()) to any late cancel request that raced with turn completion.
    respond_all_cancels(drain_pending_cancel_requests(&mut cancel_rx), Ok(()));

    let terminal = match &result {
        Err(_) => "failed",
        Ok(outcome) if outcome.cancelled => "cancelled",
        Ok(_) => "completed",
    };

    let mut recorded_tool_calls = active_turn
        .tool_calls
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    service::finalize_turn_tool_calls(&mut recorded_tool_calls, terminal);
    if !recorded_tool_calls.is_empty() {
        service::persist_turn_tool_calls(db, &session.id, &recorded_tool_calls).await;
    }

    let recorded_plan = active_turn
        .plan
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if !recorded_plan.is_empty() {
        service::persist_turn_plan(db, &session.id, &recorded_plan).await;
    }

    let (recorded_subagents, finalized_subagents) = active_turn
        .subagents
        .lock()
        .map(|mut g| {
            let err_ref = result.as_ref().err().map(String::as_str);
            let finalized = service::finalize_turn_subagents(&mut g, terminal, err_ref);
            (g.clone(), finalized)
        })
        .unwrap_or_default();
    if let Some(ref s) = sink {
        for subagent in finalized_subagents {
            s.emit(
                "prompt-update",
                json!({
                    "session_id": session.id,
                    "type": "subagentUpdate",
                    "subagent": subagent,
                }),
            );
        }
    }
    if !recorded_subagents.is_empty() {
        service::persist_turn_subagents(db, &session.id, &recorded_subagents).await;
    }

    let recorded_compactions = active_turn
        .compactions
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    if !recorded_compactions.is_empty() {
        service::persist_turn_compactions(db, &session.id, &recorded_compactions).await;
    }

    match result {
        Ok(outcome) => {
            if !outcome.file_changes.is_empty() {
                service::persist_turn_file_changes(db, &session.id, outcome.file_changes).await;
            }
            let reply_preview: String = outcome.assistant_text.chars().take(400).collect();
            if !outcome.assistant_text.trim().is_empty() {
                let _ = service::create_message(
                    db,
                    session.id.clone(),
                    "assistant".to_string(),
                    outcome.assistant_text,
                    None,
                )
                .await;
            }
            if title_ctx.had_default_title && !outcome.cancelled {
                let existing_acp_title = title_ctx
                    .acp_title
                    .lock()
                    .ok()
                    .and_then(|g| g.clone());
                if let Some(acp_t) = existing_acp_title {
                    apply_remote_acp_title_update(
                        db,
                        sink.as_ref(),
                        &session.id,
                        &title_ctx,
                        &acp_t,
                    )
                    .await;
                } else {
                    let db_bg = db.clone();
                    let sink_bg = sink.clone();
                    let secret_store_bg = acp_manager.secret_store.clone();
                    let session_id_bg = session.id.clone();
                    let local_agent_id_bg = session.agent_connection_id.clone();
                    let remote_agent_id_bg = outcome.remote_agent_id.clone();
                    let remote_working_dir_bg = outcome.remote_working_dir.clone();
                    let prompt_bg = content.clone();
                    let reply_bg = reply_preview;
                    let provisional_bg = title_ctx.provisional_title.clone();
                    let acp_title_bg = title_ctx.acp_title.clone();
                    let endpoint_bg = resolved_endpoint.clone();
                    tokio::spawn(async move {
                        if acp_title_bg.lock().ok().and_then(|g| g.clone()).is_some() {
                            return;
                        }
                        let current_title =
                            match service::get_session(&db_bg, session_id_bg.clone()).await {
                                Ok(s) => s.title,
                                Err(_) => return,
                            };
                        if !service::can_auto_update_session_title(
                            &current_title,
                            provisional_bg.as_deref(),
                        ) {
                            return;
                        }

                        // Prefer generating the title on the remote worker (which has the remote agent).
                        let mut generated_raw: Option<String> = None;
                        if let Some(ref ep) = endpoint_bg {
                            let rpc_body = json!({
                                "userPrompt": prompt_bg,
                                "assistantReply": reply_bg,
                                "agentConnectionId": remote_agent_id_bg,
                                "workingDir": remote_working_dir_bg,
                            });
                            if let Ok(resp) = peer_rpc_call_with_timeout::<Value>(
                                ep,
                                "generate_session_title",
                                rpc_body,
                                Duration::from_secs(25),
                            )
                            .await
                            {
                                if let Some(t) = resp.get("title").and_then(|v| v.as_str()) {
                                    if !t.trim().is_empty() {
                                        generated_raw = Some(t.to_string());
                                    }
                                }
                            }
                        }

                        // Fallback to a local ephemeral ACP prompt if the peer doesn't support generate_session_title.
                        if generated_raw.is_none() {
                            let title_prompt =
                                service::build_title_generation_prompt(&prompt_bg, &reply_bg);
                            if let Ok((raw, _)) = service::run_ephemeral_acp_prompt(
                                &db_bg,
                                secret_store_bg.as_ref(),
                                local_agent_id_bg,
                                None,
                                title_prompt,
                                Duration::from_secs(20),
                            )
                            .await
                            {
                                generated_raw = Some(raw);
                            }
                        }

                        let Some(raw) = generated_raw else {
                            return;
                        };
                        let generated = service::sanitize_generated_title(&raw);
                        if generated.is_empty() || service::is_default_session_title(&generated) {
                            return;
                        }
                        if acp_title_bg.lock().ok().and_then(|g| g.clone()).is_some() {
                            return;
                        }
                        if let Ok(latest) = service::get_session(&db_bg, session_id_bg.clone()).await
                        {
                            if service::can_auto_update_session_title(
                                &latest.title,
                                provisional_bg.as_deref(),
                            ) {
                                if let Ok(updated) = service::update_session_title(
                                    &db_bg,
                                    session_id_bg.clone(),
                                    generated,
                                )
                                .await
                                {
                                    if let Some(ref s) = sink_bg {
                                        if let Ok(val) = serde_json::to_value(updated) {
                                            s.emit("session-updated", val);
                                        }
                                    }
                                }
                            }
                        }
                    });
                }
            }
            drop(active_turn_guard);
            if let Some(ref pid) = session.project_id {
                crate::activity::emit_project_activity_updated(db, acp_manager, sink.as_ref(), pid)
                    .await;
            }
            if let Some(ref s) = sink {
                s.emit(
                    "prompt-update",
                    outcome.stop_stats.to_stop_payload(&session.id),
                );
            }
            Ok(outcome.cancelled)
        }
        Err(err) => {
            drop(active_turn_guard);
            if let Some(ref pid) = session.project_id {
                crate::activity::emit_project_activity_updated(db, acp_manager, sink.as_ref(), pid)
                    .await;
            }
            if let Some(ref s) = sink {
                s.emit(
                    "prompt-update",
                    json!({
                        "session_id": session.id,
                        "type": "error",
                        "message": err,
                    }),
                );
                s.emit(
                    "prompt-update",
                    json!({
                        "session_id": session.id,
                        "type": "stop",
                    }),
                );
            }
            Err(err)
        }
    }
}

struct RemoteTitleContext {
    had_default_title: bool,
    provisional_title: Option<String>,
    acp_title: Arc<StdMutex<Option<String>>>,
}

async fn apply_remote_acp_title_update(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    session_id: &str,
    title_ctx: &RemoteTitleContext,
    raw_title: &str,
) {
    let clean = service::sanitize_generated_title(raw_title);
    if clean.is_empty() || service::is_default_session_title(&clean) {
        return;
    }
    if let Ok(mut slot) = title_ctx.acp_title.lock() {
        *slot = Some(clean.clone());
    }
    if !title_ctx.had_default_title {
        return;
    }
    if let Ok(current) = service::get_session(db, session_id.to_string()).await {
        if service::can_auto_update_session_title(
            &current.title,
            title_ctx.provisional_title.as_deref(),
        ) {
            if let Ok(updated) =
                service::update_session_title(db, session_id.to_string(), clean).await
            {
                if let Some(s) = sink {
                    if let Ok(val) = serde_json::to_value(updated) {
                        s.emit("session-updated", val);
                    }
                }
            }
        }
    }
}

struct RemoteTurnOutcome {
    assistant_text: String,
    file_changes: Vec<FileChangeEntry>,
    cancelled: bool,
    remote_agent_id: Option<String>,
    remote_working_dir: Option<String>,
    stop_stats: RemoteStopStats,
}

impl RemoteTurnOutcome {
    fn cancelled() -> Self {
        Self {
            assistant_text: String::new(),
            file_changes: Vec::new(),
            cancelled: true,
            remote_agent_id: None,
            remote_working_dir: None,
            stop_stats: RemoteStopStats::default(),
        }
    }
}

async fn run_remote_bound_turn(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session: &Session,
    endpoint: &ResolvedPeerEndpoint,
    content: &str,
    attachments: Option<&[PromptAttachment]>,
    active_turn: &ActiveTurnEntry,
    title_ctx: &RemoteTitleContext,
    cancel_rx: &mut RemoteCancelRx,
) -> Result<RemoteTurnOutcome, String> {
    let pending = drain_pending_cancel_requests(cancel_rx);
    if !pending.is_empty() {
        respond_all_cancels(pending, Ok(()));
        return Ok(RemoteTurnOutcome::cancelled());
    }

    let existing_remote_sid = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if let Some(ref remote_sid) = existing_remote_sid {
        if !endpoint.container_recreated {
            let Some(exists) = await_or_cancel(
                async {
                    Ok(
                        peer_rpc_call::<Value>(endpoint, "get_session", json!({ "id": remote_sid }))
                            .await
                            .is_ok(),
                    )
                },
                cancel_rx,
            )
            .await?
            else {
                return Ok(RemoteTurnOutcome::cancelled());
            };
            if exists {
                return send_followup_to_live_remote_session(
                    sink,
                    db,
                    acp_manager,
                    session,
                    endpoint,
                    remote_sid,
                    content,
                    attachments,
                    active_turn,
                    title_ctx,
                    cancel_rx,
                )
                .await;
            }
        }

        // Stale remote session (peer restarted / session pruned / container recreated): clear and rehydrate!
        let now = Utc::now();
        let _ = query("UPDATE sessions SET remote_session_id = NULL, updated_at = ? WHERE id = ?")
            .bind(&now)
            .bind(&session.id)
            .execute(db)
            .await;

        let rehydration_prefix = build_rehydration_context(db, &session.id, content).await;
        return dispatch_initial_remote_bound_turn(
            sink,
            db,
            acp_manager,
            session,
            endpoint,
            content,
            rehydration_prefix.as_deref(),
            true,
            active_turn,
            title_ctx,
            cancel_rx,
        )
        .await;
    }

    dispatch_initial_remote_bound_turn(
        sink,
        db,
        acp_manager,
        session,
        endpoint,
        content,
        None,
        false,
        active_turn,
        title_ctx,
        cancel_rx,
    )
    .await
}

async fn send_followup_to_live_remote_session(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session: &Session,
    endpoint: &ResolvedPeerEndpoint,
    remote_sid: &str,
    content: &str,
    attachments: Option<&[PromptAttachment]>,
    active_turn: &ActiveTurnEntry,
    title_ctx: &RemoteTitleContext,
    cancel_rx: &mut RemoteCancelRx,
) -> Result<RemoteTurnOutcome, String> {
    let mut effective_content = content.to_string();
    if let Some(payload) = session
        .pending_context_payload
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        effective_content = format!("{}\n\n{}", payload, effective_content);
        let now = Utc::now();
        let _ = query(
            "UPDATE sessions SET pending_context_mode = NULL, pending_context_payload = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(&now)
        .bind(&session.id)
        .execute(db)
        .await;
    }

    let Some(ws_stream) = await_or_cancel(connect_peer_events_ws(endpoint), cancel_rx).await? else {
        return Ok(RemoteTurnOutcome::cancelled());
    };
    let (_, mut ws_rx) = ws_stream.split();

    // Check one last time right before dispatching the remote prompt.
    let pending = drain_pending_cancel_requests(cancel_rx);
    if !pending.is_empty() {
        respond_all_cancels(pending, Ok(()));
        return Ok(RemoteTurnOutcome::cancelled());
    }

    let endpoint_for_rpc = endpoint.clone();
    let remote_sid_for_rpc = remote_sid.to_string();
    let rpc_body = json!({
        "sessionId": remote_sid_for_rpc,
        "content": effective_content,
        "attachments": attachments,
    });
    let mut rpc_handle = tokio::spawn(async move {
        peer_rpc_call::<Value>(&endpoint_for_rpc, "send_prompt", rpc_body).await
    });

    let mut accumulated_text = String::new();
    let mut file_changes: Vec<FileChangeEntry> = Vec::new();
    let mut stop_stats = RemoteStopStats::default();
    let mut saw_acp_log = false;
    let mut saw_acp_console = false;
    let mut stream_error: Option<String> = None;
    let mut rpc_finished = false;
    let mut rpc_result: Option<Result<Value, String>> = None;
    let mut saw_stop = false;
    let mut cancel_requested = false;
    let post_rpc_grace = tokio::time::sleep(POST_RPC_STOP_GRACE);
    tokio::pin!(post_rpc_grace);

    loop {
        tokio::select! {
            biased;
            Some(reply_tx) = cancel_rx.recv() => {
                cancel_requested = true;
                let mut waiters = vec![reply_tx];
                waiters.extend(drain_pending_cancel_requests(cancel_rx));
                let cancel_res =
                    Box::pin(send_remote_cancel_prompt_with_retry(endpoint, remote_sid)).await;
                if let Err(ref err) = cancel_res {
                    service::emit_console(
                        sink.as_ref(),
                        Some(&acp_manager.session_console_logs),
                        &session.id,
                        "warn",
                        None,
                        err,
                    );
                }
                respond_all_cancels(waiters, cancel_res);
            }
            res = &mut rpc_handle, if !rpc_finished => {
                rpc_finished = true;
                rpc_result = Some(match res {
                    Ok(inner) => inner,
                    Err(e) => Err(format!("Remote follow-up prompt task panicked: {}", e)),
                });
                if saw_stop || rpc_result.as_ref().is_some_and(|r| r.is_err()) {
                    break;
                }
                post_rpc_grace
                    .as_mut()
                    .reset(tokio::time::Instant::now() + POST_RPC_STOP_GRACE);
            }
            _ = &mut post_rpc_grace, if rpc_finished && !saw_stop => {
                break;
            }
            msg = ws_rx.next() => {
                let Some(msg_res) = msg else {
                    break;
                };
                match msg_res {
                    Ok(WsMessage::Text(text)) => {
                        let Ok(envelope) = serde_json::from_str::<Value>(text.as_str()) else {
                            continue;
                        };
                        let Some(event_name) = envelope.get("event").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let payload = envelope.get("payload").cloned().unwrap_or(Value::Null);
                        if event_name == "acp-log" {
                            let sid = payload
                                .get("sessionId")
                                .or_else(|| payload.get("session_id"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if sid == remote_sid
                                && forward_remote_acp_log(
                                    sink.as_ref(),
                                    acp_manager,
                                    &session.id,
                                    &payload,
                                )
                            {
                                saw_acp_log = true;
                            }
                            continue;
                        }
                        if event_name == "acp-console" {
                            let sid = payload
                                .get("sessionId")
                                .or_else(|| payload.get("session_id"))
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if sid == remote_sid
                                && forward_remote_acp_console(
                                    sink.as_ref(),
                                    acp_manager,
                                    &session.id,
                                    &payload,
                                )
                            {
                                saw_acp_console = true;
                            }
                            continue;
                        }
                        if event_name != "prompt-update" {
                            continue;
                        }
                        let sid = payload
                            .get("session_id")
                            .or_else(|| payload.get("sessionId"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        if sid != remote_sid {
                            continue;
                        }
                        let update = payload.get("update").unwrap_or(&payload);
                        let kind = update.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        match kind {
                            "delta" => {
                                if let Some(delta) = update.get("delta").and_then(|v| v.as_str()) {
                                    if !delta.is_empty() {
                                        accumulated_text.push_str(delta);
                                        if let Ok(mut st) = active_turn.streaming_text.lock() {
                                            st.push_str(delta);
                                        }
                                        if let Some(ref s) = sink {
                                            s.emit(
                                                "prompt-update",
                                                json!({
                                                    "session_id": session.id,
                                                    "type": "delta",
                                                    "delta": delta,
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                            "thoughtDelta" => {
                                if let Some(delta) = update.get("delta").and_then(|v| v.as_str()) {
                                    if !delta.is_empty() {
                                        if let Ok(mut th) = active_turn.streaming_thought.lock() {
                                            th.push_str(delta);
                                        }
                                        if let Some(ref s) = sink {
                                            s.emit(
                                                "prompt-update",
                                                json!({
                                                    "session_id": session.id,
                                                    "type": "thoughtDelta",
                                                    "delta": delta,
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                            "toolCall" => {
                                if let Some(tc) = upsert_live_tool_call(&active_turn.tool_calls, update) {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "toolCall",
                                                "toolCallId": tc.tool_call_id,
                                                "title": tc.title,
                                                "name": tc.name,
                                                "status": tc.status,
                                                "kind": tc.kind,
                                                "command": tc.command,
                                                "output": tc.output,
                                            }),
                                        );
                                    }
                                }
                            }
                            "subagentUpdate" => {
                                if let Some(sub) = upsert_live_subagent(&active_turn.subagents, update) {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "subagentUpdate",
                                                "subagent": sub,
                                            }),
                                        );
                                    }
                                }
                            }
                            "plan" => {
                                if let Some(entries_val) = update.get("entries") {
                                    if let Ok(parsed) =
                                        serde_json::from_value::<Vec<PlanEntry>>(entries_val.clone())
                                    {
                                        if let Ok(mut guard) = active_turn.plan.lock() {
                                            *guard = parsed.clone();
                                        }
                                        if let Some(ref s) = sink {
                                            s.emit(
                                                "prompt-update",
                                                json!({
                                                    "session_id": session.id,
                                                    "type": "plan",
                                                    "entries": parsed,
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                            "compactionUpdate" => {
                                if let Some(comp) =
                                    upsert_live_compaction(&active_turn.compactions, update)
                                {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "compactionUpdate",
                                                "compaction": comp,
                                            }),
                                        );
                                    }
                                }
                            }
                            "usage" => {
                                if let Some(usage) = update.get("usage") {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "usage",
                                                "usage": usage,
                                            }),
                                        );
                                    }
                                }
                            }
                            "availableCommands" => {
                                if let Some(commands) = update.get("commands") {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "availableCommands",
                                                "commands": commands,
                                            }),
                                        );
                                    }
                                }
                            }
                            "configOptions" => {
                                if let Some(config_options) = update.get("configOptions") {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "configOptions",
                                                "configOptions": config_options,
                                            }),
                                        );
                                    }
                                }
                            }
                            "fileChanges" => {
                                if let Some(changes_val) = update.get("changes") {
                                    if let Ok(parsed) =
                                        serde_json::from_value::<Vec<FileChangeEntry>>(changes_val.clone())
                                    {
                                        file_changes = parsed.clone();
                                        if let Some(ref s) = sink {
                                            s.emit(
                                                "prompt-update",
                                                json!({
                                                    "session_id": session.id,
                                                    "type": "fileChanges",
                                                    "changes": parsed,
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                            "sessionInfo" => {
                                if let Some(title) = update.get("title").and_then(|v| v.as_str()) {
                                    apply_remote_acp_title_update(
                                        db,
                                        sink.as_ref(),
                                        &session.id,
                                        title_ctx,
                                        title,
                                    )
                                    .await;
                                }
                            }
                            "error" => {
                                if let Some(msg) = update.get("message").and_then(|v| v.as_str()) {
                                    stream_error = Some(msg.to_string());
                                }
                            }
                            "stop" => {
                                stop_stats.capture_from_value(update);
                                saw_stop = true;
                                if rpc_finished {
                                    break;
                                }
                            }
                            _ => {}
                        }
                    }
                    Ok(WsMessage::Close(_)) => break,
                    Ok(_) => {}
                    Err(e) => {
                        if stream_error.is_none() {
                            stream_error = Some(format!(
                                "Lost connection to worker '{}' events stream: {}",
                                endpoint.node.name, e
                            ));
                        }
                        break;
                    }
                }
            }
        }
    }

    if !rpc_finished {
        if let Ok(res) = rpc_handle.await {
            rpc_result = Some(res);
        }
    }

    if !saw_acp_log || !saw_acp_console {
        let need_acp = !saw_acp_log && acp_manager.get_acp_logs(&session.id).is_empty();
        let need_console =
            !saw_acp_console && acp_manager.get_console_entries(&session.id).is_empty();
        sync_remote_logs_from_peer(
            endpoint,
            acp_manager,
            sink.as_ref(),
            &session.id,
            remote_sid,
            need_acp,
            need_console,
        )
        .await;
    }

    if let Some(Err(e)) = rpc_result {
        return Err(e);
    }
    if let Some(err) = stream_error {
        return Err(err);
    }

    let followup_remote_agent_id = session
        .remote_agent_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| endpoint.node.default_agent_connection_id.clone());

    Ok(RemoteTurnOutcome {
        assistant_text: accumulated_text,
        file_changes,
        cancelled: cancel_requested,
        remote_agent_id: followup_remote_agent_id,
        remote_working_dir: session.remote_working_dir.clone(),
        stop_stats,
    })
}

async fn dispatch_initial_remote_bound_turn(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session: &Session,
    endpoint: &ResolvedPeerEndpoint,
    content: &str,
    rehydration_prefix: Option<&str>,
    is_rehydrating: bool,
    active_turn: &ActiveTurnEntry,
    title_ctx: &RemoteTitleContext,
    cancel_rx: &mut RemoteCancelRx,
) -> Result<RemoteTurnOutcome, String> {
    let project = match session.project_id.as_deref() {
        Some(pid) => service::get_project(db, pid.to_string()).await.ok(),
        None => None,
    };
    let local_dir = resolve_local_working_dir(db, session).await;
    let existing_mapping = match session.project_id.as_deref() {
        Some(pid) => worker_nodes::list_project_node_mappings(db, Some(pid), Some(&endpoint.node.id))
            .await
            .ok()
            .and_then(|mut list| list.pop()),
        None => None,
    };

    let fallback_remote_dir = if endpoint.node.kind == WORKER_KIND_CONTAINER_PROFILE {
        ContainerProfileConfig::from_json(&endpoint.node.config_json)
            .ok()
            .and_then(|p| p.working_dir)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "/workspace".to_string())
    } else if endpoint.node.kind == WORKER_KIND_SSH_REMOTE {
        SshWorkerConfig::from_json(&endpoint.node.config_json)
            .ok()
            .and_then(|c| c.working_dir)
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                default_remote_working_dir(
                    project.as_ref().map(|p| p.name.as_str()),
                    local_dir.as_deref(),
                )
            })
    } else {
        default_remote_working_dir(
            project.as_ref().map(|p| p.name.as_str()),
            local_dir.as_deref(),
        )
    };

    let explicit_working_dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let explicit_sync_mode = session
        .remote_sync_mode
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let (resolved_working_dir, resolved_sync_mode) = match (explicit_working_dir, explicit_sync_mode) {
        (Some(wd), Some(mode)) => (wd, mode),
        (Some(wd), None) => (wd, REMOTE_SYNC_MODE_EXISTING_PATH.to_string()),
        (None, Some(mode)) => {
            let wd = existing_mapping
                .as_ref()
                .map(|m| m.remote_working_dir.clone())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| fallback_remote_dir.clone());
            (wd, mode)
        }
        (None, None) => match existing_mapping.as_ref() {
            Some(m) => {
                let mode = if m.sync_strategy == SYNC_STRATEGY_NONE {
                    REMOTE_SYNC_MODE_EXISTING_PATH.to_string()
                } else {
                    REMOTE_SYNC_MODE_GIT_BUNDLE.to_string()
                };
                (m.remote_working_dir.clone(), mode)
            }
            None => (fallback_remote_dir.clone(), REMOTE_SYNC_MODE_GIT_BUNDLE.to_string()),
        },
    };

    // If `existing_path` and project is unmapped, persist the mapping with `sync_strategy = none`.
    if resolved_sync_mode == REMOTE_SYNC_MODE_EXISTING_PATH
        && existing_mapping.is_none()
        && session.project_id.is_some()
        && !resolved_working_dir.trim().is_empty()
    {
        if let Some(pid) = session.project_id.as_deref() {
            let _ = worker_nodes::upsert_project_node_mapping(
                db,
                UpsertProjectNodeMappingInput {
                    project_id: pid.to_string(),
                    node_id: endpoint.node.id.clone(),
                    remote_working_dir: resolved_working_dir.clone(),
                    sync_strategy: SYNC_STRATEGY_NONE.to_string(),
                    remote_agent_connection_id: None,
                },
            )
            .await;
        }
    }

    let remote_task_id = Uuid::new_v4().to_string();
    let mut git_guard = LocalGitSnapshotGuard {
        local_dir: None,
        snapshot_ref: None,
    };

    let should_skip_sync = resolved_sync_mode == REMOTE_SYNC_MODE_EXISTING_PATH
        || resolved_sync_mode == REMOTE_SYNC_MODE_NONE
        || (is_rehydrating && !endpoint.container_recreated);

    let is_local_git = local_dir
        .as_ref()
        .map(|p| p.exists() && resolve_repo_root(&p.to_string_lossy()).is_ok())
        .unwrap_or(false);

    let sync_spec = if should_skip_sync || !is_local_git {
        RemoteSyncSpec::None
    } else {
        let local_working_dir = local_dir
            .as_ref()
            .unwrap()
            .to_string_lossy()
            .to_string();
        git_guard.local_dir = Some(local_working_dir.clone());

        let dir_for_snap = local_working_dir.clone();
        let snapshot = tokio::task::spawn_blocking(move || {
            snapshot_working_tree(&dir_for_snap, Some("refs/helix-snapshots"))
        })
        .await
        .map_err(|e| format!("Snapshot task panicked: {}", e))??;
        git_guard.snapshot_ref = snapshot.snapshot_ref.clone();

        let dir_for_bundle = local_working_dir.clone();
        let sha_for_bundle = snapshot.commit_sha.clone();
        let (_sha, bundle_bytes) = tokio::task::spawn_blocking(move || {
            create_git_bundle_bytes(&dir_for_bundle, &sha_for_bundle)
        })
        .await
        .map_err(|e| format!("Git bundle creation task panicked: {}", e))??;

        let upload_url = format!(
            "{}/api/worker/tasks/{}/bundle",
            endpoint.peer_url, remote_task_id
        );
        let upload_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| format!("Failed to build bundle upload client: {}", e))?;
        let mut upload_req = upload_client
            .post(&upload_url)
            .header("Authorization", format!("Bearer {}", endpoint.peer_token))
            .header("Content-Type", "application/octet-stream")
            .body(bundle_bytes);
        if let Some(ref dev_id) = endpoint.peer_device_id {
            upload_req = upload_req.header("X-Helix-Device-Id", dev_id);
        }
        let Some(upload_resp) = await_or_cancel(
            async {
                upload_req.send().await.map_err(|e| {
                    format!(
                        "Failed to push git bundle to worker '{}' ({}): {}",
                        endpoint.node.name, upload_url, e
                    )
                })
            },
            cancel_rx,
        )
        .await?
        else {
            return Ok(RemoteTurnOutcome::cancelled());
        };
        if !upload_resp.status().is_success() {
            let status = upload_resp.status();
            let body = upload_resp.text().await.unwrap_or_default();
            return Err(format!(
                "Worker '{}' rejected git bundle upload (HTTP {}): {}",
                endpoint.node.name, status, body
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
    };

    let Some(ws_stream) = await_or_cancel(connect_peer_events_ws(endpoint), cancel_rx).await? else {
        return Ok(RemoteTurnOutcome::cancelled());
    };
    let (_, mut ws_rx) = ws_stream.split();

    let mut prompt_text = content.to_string();
    if let Some(pending) = session
        .pending_context_payload
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        prompt_text = format!("{}\n\n{}", pending, prompt_text);
        let now = Utc::now();
        let _ = query(
            "UPDATE sessions SET pending_context_mode = NULL, pending_context_payload = NULL, updated_at = ? WHERE id = ?",
        )
        .bind(&now)
        .bind(&session.id)
        .execute(db)
        .await;
    } else if let Some(prefix) = rehydration_prefix {
        prompt_text = format!("{}{}", prefix, prompt_text);
    }

    let config_options = acp_manager
        .session_config_overrides
        .lock()
        .await
        .get(&session.id)
        .cloned()
        .unwrap_or_default();

    let effective_agent_id = session
        .remote_agent_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| {
            existing_mapping
                .as_ref()
                .and_then(|m| m.remote_agent_connection_id.clone())
        })
        .or_else(|| endpoint.node.default_agent_connection_id.clone());

    let effective_perm_mode =
        clamp_permission_mode(PERMISSION_MODE_ALLOW_ALL, &endpoint.node.max_permission_mode);

    let propagated_skills = if endpoint.node.propagate_skills {
        crate::skills::package_enabled_skills_for_dir(
            db,
            session.project_id.as_deref(),
            local_dir.as_deref(),
            None,
        )
        .await
        .map(|r| r.skills)
        .unwrap_or_default()
    } else {
        Vec::new()
    };

    let use_worktree = !matches!(sync_spec, RemoteSyncSpec::None);

    let spec = RemoteTaskSpec {
        remote_task_id: remote_task_id.clone(),
        run_id: String::new(),
        task_id: remote_task_id.clone(),
        task_key: String::new(),
        title: session.title.clone(),
        prompt: prompt_text,
        working_dir: resolved_working_dir.clone(),
        sync: sync_spec,
        use_worktree,
        agent_connection_id: effective_agent_id.clone(),
        config_options,
        coordinator_mcp_url: String::new(),
        coordinator_mcp_token: String::new(),
        mcp_via_ws: false,
        auto_approve: effective_perm_mode == PERMISSION_MODE_ALLOW_ALL,
        max_permission_mode: Some(endpoint.node.max_permission_mode.clone()),
        max_continuations: 0,
        keep_alive: true,
        propagated_skills,
        inject_skills_catalog: if endpoint.node.propagate_skills {
            Some(true)
        } else {
            None
        },
    };

    let pending = drain_pending_cancel_requests(cancel_rx);
    if !pending.is_empty() {
        respond_all_cancels(pending, Ok(()));
        return Ok(RemoteTurnOutcome::cancelled());
    }

    let http_client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
    let dispatch_url = format!("{}/api/worker/tasks", endpoint.peer_url);
    let mut req = http_client
        .post(&dispatch_url)
        .header("Authorization", format!("Bearer {}", endpoint.peer_token))
        .json(&spec);
    if let Some(ref dev_id) = endpoint.peer_device_id {
        req = req.header("X-Helix-Device-Id", dev_id);
    }
    let resp = req.send().await.map_err(|e| {
        format!(
            "Failed to dispatch prompt to worker '{}' ({}): {}",
            endpoint.node.name, dispatch_url, e
        )
    })?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!(
            "Worker '{}' rejected prompt dispatch (HTTP {}): {}",
            endpoint.node.name, status, body
        ));
    }
    let _ = resp.json::<RemoteTaskAccepted>().await;

    let mut accumulated_text = String::new();
    let mut file_changes: Vec<FileChangeEntry> = Vec::new();
    let mut stop_stats = RemoteStopStats::default();
    let mut saw_acp_log = false;
    let mut saw_acp_console = false;
    let mut finished_error: Option<String> = None;
    let mut remote_session_id: Option<String> = None;
    let mut remote_working_dir_out: Option<String> = None;
    let mut cancel_requested = false;

    loop {
        tokio::select! {
            biased;
            Some(reply_tx) = cancel_rx.recv() => {
                cancel_requested = true;
                let mut waiters = vec![reply_tx];
                waiters.extend(drain_pending_cancel_requests(cancel_rx));
                let cancel_res = Box::pin(send_remote_task_cancel_with_retry(
                    &endpoint.peer_url,
                    &endpoint.peer_token,
                    endpoint.peer_device_id.as_deref(),
                    &endpoint.node.name,
                    &remote_task_id,
                ))
                .await;
                if let Err(ref err) = cancel_res {
                    service::emit_console(
                        sink.as_ref(),
                        Some(&acp_manager.session_console_logs),
                        &session.id,
                        "warn",
                        None,
                        err,
                    );
                }
                respond_all_cancels(waiters, cancel_res);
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
                        if payload.get("remoteTaskId").and_then(|v| v.as_str())
                            != Some(remote_task_id.as_str())
                        {
                            continue;
                        }
                        match event_name {
                            "worker:session_created" => {
                                if let Some(rsid) = payload
                                    .get("remoteSessionId")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.trim().is_empty())
                                {
                                    remote_session_id = Some(rsid.to_string());
                                    if let Some(rwd) = payload
                                        .get("remoteWorkingDir")
                                        .and_then(|v| v.as_str())
                                        .filter(|s| !s.trim().is_empty())
                                    {
                                        remote_working_dir_out = Some(rwd.to_string());
                                    }
                                    let early_now = Utc::now();
                                    let _ = query(
                                        "UPDATE sessions SET remote_session_id = ?, remote_working_dir = COALESCE(?, remote_working_dir), updated_at = ? WHERE id = ?",
                                    )
                                    .bind(rsid)
                                    .bind(&remote_working_dir_out)
                                    .bind(&early_now)
                                    .bind(&session.id)
                                    .execute(db)
                                    .await;
                                }
                            }
                            "worker:acp_log" => {
                                if forward_remote_acp_log(
                                    sink.as_ref(),
                                    acp_manager,
                                    &session.id,
                                    &payload,
                                ) {
                                    saw_acp_log = true;
                                }
                            }
                            "worker:acp_console" => {
                                if forward_remote_acp_console(
                                    sink.as_ref(),
                                    acp_manager,
                                    &session.id,
                                    &payload,
                                ) {
                                    saw_acp_console = true;
                                }
                            }
                            "worker:status" => {
                                if let Some(msg_text) = payload
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                {
                                    let status = payload
                                        .get("status")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("info");
                                    let source = if status == "error" { "stderr" } else { "info" };
                                    service::emit_console(
                                        sink.as_ref(),
                                        Some(&acp_manager.session_console_logs),
                                        &session.id,
                                        source,
                                        Some(endpoint.node.name.clone()),
                                        msg_text,
                                    );
                                }
                            }
                            "worker:chunk" => {
                                let kind = payload
                                    .get("kind")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("text");
                                let delta = payload
                                    .get("delta")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("");
                                if !delta.is_empty() {
                                    if kind == "thought" {
                                        if let Ok(mut th) = active_turn.streaming_thought.lock() {
                                            th.push_str(delta);
                                        }
                                        if let Some(ref s) = sink {
                                            s.emit(
                                                "prompt-update",
                                                json!({
                                                    "session_id": session.id,
                                                    "type": "thoughtDelta",
                                                    "delta": delta,
                                                }),
                                            );
                                        }
                                    } else {
                                        accumulated_text.push_str(delta);
                                        if let Ok(mut st) = active_turn.streaming_text.lock() {
                                            st.push_str(delta);
                                        }
                                        if let Some(ref s) = sink {
                                            s.emit(
                                                "prompt-update",
                                                json!({
                                                    "session_id": session.id,
                                                    "type": "delta",
                                                    "delta": delta,
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                            "worker:tool_call" => {
                                if let Some(tc) =
                                    upsert_live_tool_call(&active_turn.tool_calls, &payload)
                                {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "toolCall",
                                                "toolCallId": tc.tool_call_id,
                                                "title": tc.title,
                                                "name": tc.name,
                                                "status": tc.status,
                                                "kind": tc.kind,
                                                "command": tc.command,
                                                "output": tc.output,
                                            }),
                                        );
                                    }
                                }
                            }
                            "worker:subagent" => {
                                if let Some(sub) = upsert_live_subagent(&active_turn.subagents, &payload) {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "subagentUpdate",
                                                "subagent": sub,
                                            }),
                                        );
                                    }
                                }
                            }
                            "worker:plan" => {
                                if let Some(entries_val) = payload.get("entries") {
                                    if let Ok(parsed) =
                                        serde_json::from_value::<Vec<PlanEntry>>(entries_val.clone())
                                    {
                                        if let Ok(mut guard) = active_turn.plan.lock() {
                                            *guard = parsed.clone();
                                        }
                                        if let Some(ref s) = sink {
                                            s.emit(
                                                "prompt-update",
                                                json!({
                                                    "session_id": session.id,
                                                    "type": "plan",
                                                    "entries": parsed,
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                            "worker:compaction" => {
                                if let Some(comp) =
                                    upsert_live_compaction(&active_turn.compactions, &payload)
                                {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "compactionUpdate",
                                                "compaction": comp,
                                            }),
                                        );
                                    }
                                }
                            }
                            "worker:available_commands" => {
                                if let Some(commands) = payload.get("commands") {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "availableCommands",
                                                "commands": commands,
                                            }),
                                        );
                                    }
                                }
                            }
                            "worker:config_options" => {
                                if let Some(config_options) = payload.get("configOptions") {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "configOptions",
                                                "configOptions": config_options,
                                            }),
                                        );
                                    }
                                }
                            }
                            "worker:stats" => {
                                if let Some(usage) = payload.get("usage").filter(|v| !v.is_null()) {
                                    if let Some(ref s) = sink {
                                        s.emit(
                                            "prompt-update",
                                            json!({
                                                "session_id": session.id,
                                                "type": "usage",
                                                "usage": usage,
                                            }),
                                        );
                                    }
                                }
                                stop_stats.capture_from_value(&payload);
                            }
                            "worker:file_changes" => {
                                if let Some(changes_val) = payload.get("changes") {
                                    if let Ok(parsed) =
                                        serde_json::from_value::<Vec<FileChangeEntry>>(changes_val.clone())
                                    {
                                        file_changes = parsed.clone();
                                        if let Some(ref s) = sink {
                                            s.emit(
                                                "prompt-update",
                                                json!({
                                                    "session_id": session.id,
                                                    "type": "fileChanges",
                                                    "changes": parsed,
                                                }),
                                            );
                                        }
                                    }
                                }
                            }
                            "worker:session_info" => {
                                if let Some(title) = payload.get("title").and_then(|v| v.as_str()) {
                                    apply_remote_acp_title_update(
                                        db,
                                        sink.as_ref(),
                                        &session.id,
                                        title_ctx,
                                        title,
                                    )
                                    .await;
                                }
                            }
                            "worker:finished" => {
                                finished_error = payload
                                    .get("error")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.trim().is_empty())
                                    .map(String::from);
                                if let Some(rsid) = payload
                                    .get("remoteSessionId")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.trim().is_empty())
                                {
                                    remote_session_id = Some(rsid.to_string());
                                }
                                if let Some(rwd) = payload
                                    .get("remoteWorkingDir")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.trim().is_empty())
                                {
                                    remote_working_dir_out = Some(rwd.to_string());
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
                            finished_error = Some(format!(
                                "Lost connection to worker '{}' events stream: {}",
                                endpoint.node.name, e
                            ));
                        }
                        break;
                    }
                }
            }
        }
    }

    // Backfill remote ACP logs / console entries if the peer didn't emit worker:acp_log / worker:acp_console
    // (e.g., older peer server version or dropped WS frames).
    if let Some(ref rsid) = remote_session_id {
        if !saw_acp_log || !saw_acp_console {
            let need_acp = !saw_acp_log && acp_manager.get_acp_logs(&session.id).is_empty();
            let need_console = !saw_acp_console;
            sync_remote_logs_from_peer(
                endpoint,
                acp_manager,
                sink.as_ref(),
                &session.id,
                rsid,
                need_acp,
                need_console,
            )
            .await;
        }
    }

    // Persist the live remote session ID and resolved working directory on the local session.
    let final_working_dir = remote_working_dir_out.unwrap_or(resolved_working_dir);
    let now = Utc::now();
    let _ = query(
        "UPDATE sessions SET remote_session_id = COALESCE(?, remote_session_id), remote_working_dir = ?, remote_sync_mode = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&remote_session_id)
    .bind(&final_working_dir)
    .bind(&resolved_sync_mode)
    .bind(&now)
    .bind(&session.id)
    .execute(db)
    .await;

    if let Some(err) = finished_error {
        return Err(err);
    }

    Ok(RemoteTurnOutcome {
        assistant_text: accumulated_text,
        file_changes,
        cancelled: cancel_requested,
        remote_agent_id: effective_agent_id,
        remote_working_dir: Some(final_working_dir),
        stop_stats,
    })
}

/// Hand off an existing session (local or remote-bound) to another worker node, or back to Local (`target_worker_node_id = None`).
pub async fn handoff_session_worker(
    db: &Db,
    acp_manager: &AcpSessionManager,
    input: HandoffSessionWorkerInput,
) -> Result<Session, String> {
    let session = service::get_session(db, input.session_id.clone()).await?;
    let target_node_id = input
        .target_worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    let from_label = match session.worker_node_id.as_deref() {
        Some(prev_id) => worker_nodes::get_worker_node(db, prev_id)
            .await
            .map(|n| n.name)
            .unwrap_or_else(|_| "Remote Worker".to_string()),
        None => "Local".to_string(),
    };

    let (to_label, normalized_sync_mode, resolved_working_dir) = if let Some(ref tid) = target_node_id
    {
        let target_node = worker_nodes::get_worker_node(db, tid).await?;
        if !target_node.enabled {
            return Err(format!("Worker node '{}' is disabled.", target_node.name));
        }
        let sync_mode = normalize_remote_sync_mode(input.remote_sync_mode.as_deref())?;
        let explicit_dir = input
            .remote_working_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);

        let existing_mapping = match session.project_id.as_deref() {
            Some(pid) => worker_nodes::list_project_node_mappings(db, Some(pid), Some(tid))
                .await
                .ok()
                .and_then(|mut l| l.pop()),
            None => None,
        };

        let final_dir = explicit_dir
            .clone()
            .or_else(|| existing_mapping.as_ref().map(|m| m.remote_working_dir.clone()));

        let final_mode = sync_mode.or_else(|| {
            if explicit_dir.is_some() {
                Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string())
            } else if let Some(ref m) = existing_mapping {
                if m.sync_strategy == SYNC_STRATEGY_NONE {
                    Some(REMOTE_SYNC_MODE_EXISTING_PATH.to_string())
                } else {
                    Some(REMOTE_SYNC_MODE_GIT_BUNDLE.to_string())
                }
            } else {
                Some(REMOTE_SYNC_MODE_GIT_BUNDLE.to_string())
            }
        });

        if final_mode.as_deref() == Some(REMOTE_SYNC_MODE_EXISTING_PATH)
            && input.save_project_mapping.unwrap_or(true)
        {
            if let (Some(pid), Some(dir)) = (session.project_id.as_deref(), final_dir.as_deref()) {
                let _ = worker_nodes::upsert_project_node_mapping(
                    db,
                    UpsertProjectNodeMappingInput {
                        project_id: pid.to_string(),
                        node_id: tid.clone(),
                        remote_working_dir: dir.to_string(),
                        sync_strategy: SYNC_STRATEGY_NONE.to_string(),
                        remote_agent_connection_id: None,
                    },
                )
                .await;
            }
        }

        (target_node.name, final_mode, final_dir)
    } else {
        ("Local".to_string(), None, None)
    };

    // Disconnect any cached local ACP session & close any previous SSH tunnel for this session.
    if let Some(cached) = acp_manager.sessions.lock().await.remove(&session.id) {
        let _ = cached.client.close().await;
    }
    let tunnel_key = format!("remote-session-{}", session.id);
    let _ = acp_manager.ssh_tunnels.close_tunnel(&tunnel_key).await;

    let mode = input
        .context_mode
        .as_deref()
        .and_then(ContextTransferMode::from_str_opt)
        .unwrap_or(ContextTransferMode::Recent);

    let (pending_mode, pending_payload, message_count, estimated_tokens) =
        if mode == ContextTransferMode::Fresh {
            (None, None, 0usize, 0usize)
        } else {
            let messages = service::list_messages_for_session(db, session.id.clone())
                .await
                .unwrap_or_default();
            let turns: Vec<(String, String)> = messages
                .into_iter()
                .filter(|m| {
                    (m.role == "user" || m.role == "assistant") && !m.content.trim().is_empty()
                })
                .map(|m| (m.role, m.content))
                .collect();
            if turns.is_empty() {
                (None, None, 0, 0)
            } else {
                let selected: Vec<(String, String)> = match mode {
                    ContextTransferMode::Full => turns,
                    _ => {
                        if turns.len() > 10 {
                            turns[turns.len() - 10..].to_vec()
                        } else {
                            turns
                        }
                    }
                };
                let count = selected.len();
                let mut buf = format!(
                    "[Worker Handoff Context — handed off from {} to {}:]\n",
                    from_label, to_label
                );
                for (role, text) in &selected {
                    let label = if role == "user" { "User" } else { "Assistant" };
                    buf.push_str(&format!("{}: {}\n\n", label, text));
                }
                buf.push_str("[End of handoff context.]");
                let est = buf.len() / 4;
                (Some(mode.as_str().to_string()), Some(buf), count, est)
            }
        };

    let (next_local_agent_id, next_remote_agent_id) = if target_node_id.is_some() {
        let remote_aid = input
            .agent_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        (session.agent_connection_id.clone(), remote_aid)
    } else {
        let local_aid = match input.agent_connection_id {
            Some(aid) => {
                let trimmed = aid.trim();
                if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed.to_string())
                }
            }
            None => session.agent_connection_id.clone(),
        };
        (local_aid, None)
    };

    let now = Utc::now();
    query(
        "UPDATE sessions SET worker_node_id = ?, remote_session_id = NULL, remote_working_dir = ?, remote_sync_mode = ?, agent_connection_id = ?, remote_agent_connection_id = ?, acp_session_id = NULL, pending_context_mode = ?, pending_context_payload = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&target_node_id)
    .bind(&resolved_working_dir)
    .bind(&normalized_sync_mode)
    .bind(&next_local_agent_id)
    .bind(&next_remote_agent_id)
    .bind(&pending_mode)
    .bind(&pending_payload)
    .bind(&now)
    .bind(&session.id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    let divider = HandoffDividerPayload {
        handoff_id: Uuid::new_v4().to_string(),
        from_agent_name: Some(from_label),
        to_agent_name: Some(to_label),
        from_model: None,
        to_model: None,
        mode,
        message_count,
        estimated_tokens,
        summary: None,
    };
    if let Ok(divider_json) = serde_json::to_string(&divider) {
        let _ = service::create_message(
            db,
            session.id.clone(),
            "handoff".to_string(),
            divider_json,
            None,
        )
        .await;
    }

    service::get_session(db, session.id).await
}

async fn resolve_endpoint_for_bound_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
) -> Result<ResolvedPeerEndpoint, String> {
    let node_id = session
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Session is not bound to a remote worker".to_string())?;
    let node = worker_nodes::get_worker_node(db, node_id).await?;
    resolve_peer_endpoint_for_session(db, acp_manager, &node, &session.id).await
}

pub async fn list_remote_session_workspace_files(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    query_str: Option<String>,
) -> Result<Vec<String>, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    if let Some(rsid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(files) = peer_rpc_call::<Vec<String>>(
            &endpoint,
            "list_session_workspace_files",
            json!({ "sessionId": rsid, "query": query_str }),
        )
        .await
        {
            return Ok(files);
        }
    }
    let dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote session has no remote_working_dir configured".to_string())?;
    peer_rpc_call::<Vec<String>>(
        &endpoint,
        "list_directory_workspace_files",
        json!({ "dir": dir, "query": query_str }),
    )
    .await
}

pub async fn list_remote_session_workspace_directory(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    relative_path: Option<String>,
) -> Result<Vec<crate::service::WorkspaceDirectoryEntry>, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    if let Some(rsid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(entries) = peer_rpc_call::<Vec<crate::service::WorkspaceDirectoryEntry>>(
            &endpoint,
            "list_session_workspace_directory",
            json!({ "sessionId": rsid, "path": relative_path }),
        )
        .await
        {
            return Ok(entries);
        }
    }
    let dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote session has no remote_working_dir configured".to_string())?;
    peer_rpc_call::<Vec<crate::service::WorkspaceDirectoryEntry>>(
        &endpoint,
        "list_directory_workspace_entries",
        json!({ "dir": dir, "path": relative_path }),
    )
    .await
}

pub async fn list_remote_session_directory(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    path: Option<String>,
) -> Result<SessionRemoteDirectoryListing, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    let default_path = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("~")
        .to_string();
    let target_path = path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| default_path.clone());

    let fs_listing: crate::filesystem::FilesystemListResponse = peer_rpc_call(
        &endpoint,
        "list_filesystem_entries",
        json!({ "path": target_path, "includeFiles": true }),
    )
    .await?;

    let entries = fs_listing
        .entries
        .into_iter()
        .map(|e| crate::acp::hermes_gateway::HermesRemoteDirectoryEntry {
            name: e.name,
            path: e.path,
            is_directory: e.is_dir,
        })
        .collect();

    Ok(SessionRemoteDirectoryListing {
        path: fs_listing.current_path,
        parent_path: fs_listing.parent_path,
        default_path,
        entries,
    })
}

pub async fn read_remote_session_workspace_file(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    path: String,
) -> Result<WorkspaceFileContent, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    if let Some(rsid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(content) = peer_rpc_call::<WorkspaceFileContent>(
            &endpoint,
            "read_session_workspace_file",
            json!({ "sessionId": rsid, "path": path }),
        )
        .await
        {
            return Ok(content);
        }
    }
    let dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote session has no remote_working_dir configured".to_string())?;
    peer_rpc_call::<WorkspaceFileContent>(
        &endpoint,
        "read_workspace_file_for_dir",
        json!({ "dir": dir, "path": path }),
    )
    .await
}

pub async fn read_remote_session_workspace_file_for_download(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    path: String,
) -> Result<WorkspaceFileDownload, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    if let Some(rsid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(dl) = peer_rpc_call::<WorkspaceFileDownload>(
            &endpoint,
            "read_session_workspace_file_for_download",
            json!({ "sessionId": rsid, "path": path }),
        )
        .await
        {
            return Ok(dl);
        }
    }
    let dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote session has no remote_working_dir configured".to_string())?;
    peer_rpc_call::<WorkspaceFileDownload>(
        &endpoint,
        "read_workspace_file_for_download_for_dir",
        json!({ "dir": dir, "path": path }),
    )
    .await
}

pub async fn get_remote_session_git_diff(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
) -> Result<Vec<FileChangeEntry>, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    if let Some(rsid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(changes) = peer_rpc_call::<Vec<FileChangeEntry>>(
            &endpoint,
            "get_session_git_diff",
            json!({ "sessionId": rsid }),
        )
        .await
        {
            return Ok(changes);
        }
    }
    let dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote session has no remote_working_dir configured".to_string())?;
    peer_rpc_call::<Vec<FileChangeEntry>>(
        &endpoint,
        "get_directory_git_diff",
        json!({ "dir": dir }),
    )
    .await
}

pub async fn get_remote_session_git_branch(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
) -> Result<Option<String>, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    if let Some(rsid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(branch) = peer_rpc_call::<Option<String>>(
            &endpoint,
            "get_session_git_branch",
            json!({ "sessionId": rsid }),
        )
        .await
        {
            return Ok(branch);
        }
    }
    let dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote session has no remote_working_dir configured".to_string())?;
    peer_rpc_call::<Option<String>>(
        &endpoint,
        "get_directory_git_branch",
        json!({ "dir": dir }),
    )
    .await
}

pub async fn revert_remote_diff_file(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    file_path: String,
) -> Result<RevertDiffResult, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    if let Some(rsid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(res) = peer_rpc_call::<RevertDiffResult>(
            &endpoint,
            "revert_diff_file",
            json!({ "sessionId": rsid, "filePath": file_path }),
        )
        .await
        {
            return Ok(res);
        }
    }
    let dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote session has no remote_working_dir configured".to_string())?;
    peer_rpc_call::<RevertDiffResult>(
        &endpoint,
        "revert_directory_diff_file",
        json!({ "dir": dir, "filePath": file_path }),
    )
    .await
}

pub async fn revert_remote_diff_hunk(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    file_path: String,
    hunk_patch: String,
) -> Result<RevertDiffResult, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    if let Some(rsid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(res) = peer_rpc_call::<RevertDiffResult>(
            &endpoint,
            "revert_diff_hunk",
            json!({ "sessionId": rsid, "filePath": file_path, "hunkPatch": hunk_patch }),
        )
        .await
        {
            return Ok(res);
        }
    }
    let dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote session has no remote_working_dir configured".to_string())?;
    peer_rpc_call::<RevertDiffResult>(
        &endpoint,
        "revert_directory_diff_hunk",
        json!({ "dir": dir, "filePath": file_path, "hunkPatch": hunk_patch }),
    )
    .await
}

pub async fn commit_remote_session_changes(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    message: String,
) -> Result<String, String> {
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    if let Some(rsid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(out) = peer_rpc_call::<String>(
            &endpoint,
            "commit_session_changes",
            json!({ "sessionId": rsid, "message": message }),
        )
        .await
        {
            return Ok(out);
        }
    }
    let dir = session
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Remote session has no remote_working_dir configured".to_string())?;
    peer_rpc_call::<String>(
        &endpoint,
        "commit_directory_changes",
        json!({ "dir": dir, "message": message }),
    )
    .await
}

pub async fn fetch_remote_session_live_state(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
) -> Result<Option<SessionLiveState>, String> {
    let remote_sid = match session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(sid) => sid,
        None => return Ok(None),
    };
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    let mut live_opt = peer_rpc_call_with_timeout::<Option<SessionLiveState>>(
        &endpoint,
        "get_session_live_state",
        json!({ "sessionId": remote_sid }),
        Duration::from_secs(5),
    )
    .await?;

    if let Some(ref mut live) = live_opt {
        live.session_id = session.id.clone();
        for entry in &mut live.console_entries {
            entry.session_id = session.id.clone();
        }
        for entry in &mut live.acp_logs {
            entry.session_id = session.id.clone();
        }
        for perm in &mut live.pending_permissions {
            if let Some(obj) = perm.as_object_mut() {
                obj.insert("sessionId".to_string(), json!(session.id));
            }
        }
    }
    Ok(live_opt)
}

pub async fn clear_remote_session_logs(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    scope: Option<&str>,
) -> Result<(), String> {
    let remote_sid = match session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(sid) => sid,
        None => return Ok(()),
    };
    let endpoint = resolve_endpoint_for_bound_session(db, acp_manager, session).await?;
    let _ = peer_rpc_call_with_timeout::<Value>(
        &endpoint,
        "clear_session_logs",
        json!({ "sessionId": remote_sid, "scope": scope }),
        Duration::from_secs(5),
    )
    .await?;
    Ok(())
}
