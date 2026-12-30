use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{watch, Mutex as TokioMutex};
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::service::{self, AcpSessionManager};
use crate::teamwork::TeamworkSessionBinding;
use crate::worker_nodes::{
    clamp_permission_mode, resolve_local_worker_max_permission_mode, PERMISSION_MODE_ALLOW_ALL,
    PERMISSION_MODE_ASK,
};

use super::git_sync::{
    create_detached_worktree, fetch_git_bundle, fetch_remote_branch, remove_worktree,
    resolve_commit_sha,
};
use super::ws_mcp::WsMcpBridge;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "strategy", rename_all = "snake_case")]
pub enum RemoteSyncSpec {
    #[serde(rename_all = "camelCase")]
    GitBundle {
        bundle_url: String,
        bundle_token: String,
        #[serde(default)]
        commit_sha: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    GitBundlePush {
        #[serde(default)]
        bundle_id: Option<String>,
        #[serde(default)]
        commit_sha: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    GitRemote {
        #[serde(default)]
        remote: Option<String>,
        branch: String,
        #[serde(default)]
        commit_sha: Option<String>,
    },
    None,
}

impl Default for RemoteSyncSpec {
    fn default() -> Self {
        Self::None
    }
}

fn default_true() -> bool {
    true
}

fn default_max_continuations() -> usize {
    2
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskSpec {
    #[serde(default)]
    pub remote_task_id: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub task_id: String,
    #[serde(default)]
    pub task_key: String,
    pub title: String,
    pub prompt: String,
    pub working_dir: String,
    #[serde(default)]
    pub sync: RemoteSyncSpec,
    #[serde(default = "default_true")]
    pub use_worktree: bool,
    #[serde(default)]
    pub agent_connection_id: Option<String>,
    #[serde(default)]
    pub config_options: HashMap<String, String>,
    #[serde(default)]
    pub coordinator_mcp_url: String,
    #[serde(default)]
    pub coordinator_mcp_token: String,
    #[serde(default)]
    pub mcp_via_ws: bool,
    #[serde(default = "default_true")]
    pub auto_approve: bool,
    #[serde(default)]
    pub max_permission_mode: Option<String>,
    #[serde(default = "default_max_continuations")]
    pub max_continuations: usize,
    #[serde(default)]
    pub keep_alive: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub propagated_skills: Vec<crate::skills::PropagatedSkill>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inject_skills_catalog: Option<bool>,
}

/// Resolve the effective permission mode for a remote worker task by clamping
/// the requested mode (`allow_all` if `auto_approve`, else `ask`) against both
/// the task/node `max_permission_mode` ceiling and any peer-local `server_ceiling`.
pub fn resolve_effective_permission_mode(
    auto_approve: bool,
    max_permission_mode: Option<&str>,
    server_ceiling: Option<&str>,
) -> String {
    let mut mode = if auto_approve {
        PERMISSION_MODE_ALLOW_ALL.to_string()
    } else {
        PERMISSION_MODE_ASK.to_string()
    };
    if let Some(ceiling) = max_permission_mode.map(str::trim).filter(|s| !s.is_empty()) {
        mode = clamp_permission_mode(&mode, ceiling);
    }
    if let Some(local_ceiling) = server_ceiling.map(str::trim).filter(|s| !s.is_empty()) {
        mode = clamp_permission_mode(&mode, local_ceiling);
    }
    mode
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteTaskAccepted {
    pub remote_task_id: String,
    pub status: String,
}

struct ActiveRemoteTask {
    cancel_tx: watch::Sender<bool>,
    local_session_id: Arc<TokioMutex<Option<String>>>,
}

struct PushedBundleEntry {
    bundle_id: String,
    path: PathBuf,
    uploaded_at: Instant,
}

const PUSHED_BUNDLE_STALE_SECS: u64 = 3600;

/// Manages active remote Teamwork tasks executing on a peer `helix-server`.
#[derive(Default)]
pub struct PeerWorkerManager {
    active_tasks: Arc<TokioMutex<HashMap<String, ActiveRemoteTask>>>,
    pushed_bundles: Arc<TokioMutex<HashMap<String, PushedBundleEntry>>>,
    ws_mcp_bridge: Arc<TokioMutex<Option<Arc<WsMcpBridge>>>>,
}

pub struct RemoteWorkerEventSink {
    inner: Arc<dyn EventSink>,
    remote_task_id: String,
    local_session_id: String,
}

impl RemoteWorkerEventSink {
    pub fn new(
        inner: Arc<dyn EventSink>,
        remote_task_id: String,
        local_session_id: String,
    ) -> Self {
        Self {
            inner,
            remote_task_id,
            local_session_id,
        }
    }
}

impl EventSink for RemoteWorkerEventSink {
    fn emit(&self, event: &str, payload: Value) {
        if event == "prompt-update" {
            let sid = payload
                .get("session_id")
                .or_else(|| payload.get("sessionId"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if sid == self.local_session_id {
                let update = payload.get("update").unwrap_or(&payload);
                let kind = update.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match kind {
                    "delta" => {
                        if let Some(delta) = update.get("delta").and_then(|v| v.as_str()) {
                            self.inner.emit(
                                "worker:chunk",
                                json!({
                                    "remoteTaskId": self.remote_task_id,
                                    "kind": "text",
                                    "delta": delta,
                                }),
                            );
                        }
                    }
                    "thoughtDelta" => {
                        if let Some(delta) = update.get("delta").and_then(|v| v.as_str()) {
                            self.inner.emit(
                                "worker:chunk",
                                json!({
                                    "remoteTaskId": self.remote_task_id,
                                    "kind": "thought",
                                    "delta": delta,
                                }),
                            );
                        }
                    }
                    "toolCall" => {
                        self.inner.emit(
                            "worker:tool_call",
                            json!({
                                "remoteTaskId": self.remote_task_id,
                                "toolCallId": update.get("toolCallId"),
                                "title": update.get("title"),
                                "name": update.get("name"),
                                "status": update.get("status"),
                                "kind": update.get("kind"),
                                "command": update.get("command"),
                                "output": update.get("output"),
                            }),
                        );
                    }
                    "subagentUpdate" => {
                        if let Some(subagent) = update.get("subagent") {
                            self.inner.emit(
                                "worker:subagent",
                                json!({
                                    "remoteTaskId": self.remote_task_id,
                                    "subagent": subagent,
                                }),
                            );
                        }
                    }
                    "plan" => {
                        if let Some(entries) = update.get("entries") {
                            self.inner.emit(
                                "worker:plan",
                                json!({
                                    "remoteTaskId": self.remote_task_id,
                                    "entries": entries,
                                }),
                            );
                        }
                    }
                    "compactionUpdate" => {
                        if let Some(compaction) = update.get("compaction") {
                            self.inner.emit(
                                "worker:compaction",
                                json!({
                                    "remoteTaskId": self.remote_task_id,
                                    "compaction": compaction,
                                }),
                            );
                        }
                    }
                    "availableCommands" => {
                        if let Some(commands) = update.get("commands") {
                            self.inner.emit(
                                "worker:available_commands",
                                json!({
                                    "remoteTaskId": self.remote_task_id,
                                    "commands": commands,
                                }),
                            );
                        }
                    }
                    "configOptions" => {
                        if let Some(config_options) = update.get("configOptions") {
                            self.inner.emit(
                                "worker:config_options",
                                json!({
                                    "remoteTaskId": self.remote_task_id,
                                    "configOptions": config_options,
                                }),
                            );
                        }
                    }
                    "fileChanges" => {
                        if let Some(changes) = update.get("changes") {
                            self.inner.emit(
                                "worker:file_changes",
                                json!({
                                    "remoteTaskId": self.remote_task_id,
                                    "changes": changes,
                                }),
                            );
                        }
                    }
                    "usage" => {
                        self.inner.emit(
                            "worker:stats",
                            json!({
                                "remoteTaskId": self.remote_task_id,
                                "usage": update.get("usage"),
                            }),
                        );
                    }
                    "stop" => {
                        self.inner.emit(
                            "worker:stats",
                            json!({
                                "remoteTaskId": self.remote_task_id,
                                "stopReason": update.get("stopReason"),
                                "steps": update.get("steps"),
                                "llmMs": update.get("llmMs"),
                                "toolMs": update.get("toolMs"),
                                "ttftMs": update.get("ttftMs"),
                            }),
                        );
                    }
                    "sessionInfo" => {
                        if let Some(title) = update
                            .get("title")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            self.inner.emit(
                                "worker:session_info",
                                json!({
                                    "remoteTaskId": self.remote_task_id,
                                    "title": title,
                                }),
                            );
                        }
                    }
                    "error" => {
                        let msg = update
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Worker prompt error");
                        self.inner.emit(
                            "worker:status",
                            json!({
                                "remoteTaskId": self.remote_task_id,
                                "status": "error",
                                "message": msg,
                            }),
                        );
                    }
                    _ => {}
                }
            }
        } else if event == "acp-log" {
            let sid = payload
                .get("sessionId")
                .or_else(|| payload.get("session_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if sid == self.local_session_id {
                self.inner.emit(
                    "worker:acp_log",
                    json!({
                        "remoteTaskId": self.remote_task_id,
                        "timestamp": payload.get("timestamp"),
                        "direction": payload.get("direction"),
                        "summary": payload.get("summary"),
                        "raw": payload.get("raw"),
                    }),
                );
            }
        } else if event == "acp-console" {
            let sid = payload
                .get("sessionId")
                .or_else(|| payload.get("session_id"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if sid == self.local_session_id {
                self.inner.emit(
                    "worker:acp_console",
                    json!({
                        "remoteTaskId": self.remote_task_id,
                        "timestamp": payload.get("timestamp"),
                        "source": payload.get("source"),
                        "title": payload.get("title"),
                        "text": payload.get("text"),
                    }),
                );
            }
        }
        self.inner.emit(event, payload);
    }
}

pub fn expand_tilde(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        let home = std::env::var("HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| std::env::var("USERPROFILE").ok().filter(|s| !s.is_empty()));
        if let Some(h) = home {
            if trimmed == "~" {
                return h;
            }
            let rest = &trimmed[2..];
            return PathBuf::from(h).join(rest).to_string_lossy().to_string();
        }
    }
    trimmed.to_string()
}

fn emit_worker_status(
    sink: &Arc<dyn EventSink>,
    remote_task_id: &str,
    status: &str,
    message: Option<&str>,
) {
    sink.emit(
        "worker:status",
        json!({
            "remoteTaskId": remote_task_id,
            "status": status,
            "message": message,
        }),
    );
}

fn emit_worker_finished(
    sink: &Arc<dyn EventSink>,
    remote_task_id: &str,
    status: &str,
    error: Option<String>,
    duration_ms: u64,
    remote_session_id: Option<String>,
    remote_working_dir: Option<String>,
) {
    sink.emit(
        "worker:finished",
        json!({
            "remoteTaskId": remote_task_id,
            "status": status,
            "error": error,
            "durationMs": duration_ms,
            "remoteSessionId": remote_session_id,
            "remoteWorkingDir": remote_working_dir,
        }),
    );
}

impl PeerWorkerManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Store a git bundle pushed by the coordinator for `remote_task_id` in a temporary
    /// file and return its generated `bundle_id`.
    pub async fn store_pushed_bundle(
        &self,
        remote_task_id: &str,
        bytes: &[u8],
    ) -> Result<String, String> {
        let task_id = remote_task_id.trim();
        if task_id.is_empty() {
            return Err("remoteTaskId cannot be empty".to_string());
        }
        if bytes.is_empty() {
            return Err("Git bundle payload cannot be empty".to_string());
        }

        let bundle_id = Uuid::new_v4().to_string();
        let safe_task: String = task_id
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .take(48)
            .collect();
        let temp_path = std::env::temp_dir().join(format!(
            "helix-pushed-bundle-{}-{}.bundle",
            safe_task,
            Uuid::new_v4().simple()
        ));

        tokio::fs::write(&temp_path, bytes)
            .await
            .map_err(|e| format!("Failed to persist pushed git bundle: {}", e))?;

        let mut old_paths = Vec::new();
        {
            let mut bundles = self.pushed_bundles.lock().await;
            if let Some(prev) = bundles.insert(
                task_id.to_string(),
                PushedBundleEntry {
                    bundle_id: bundle_id.clone(),
                    path: temp_path,
                    uploaded_at: Instant::now(),
                },
            ) {
                old_paths.push(prev.path);
            }

            // Opportunistically prune orphaned bundles older than 1 hour.
            let stale_keys: Vec<String> = bundles
                .iter()
                .filter(|(k, entry)| {
                    k.as_str() != task_id
                        && entry.uploaded_at.elapsed().as_secs() > PUSHED_BUNDLE_STALE_SECS
                })
                .map(|(k, _)| k.clone())
                .collect();
            for k in stale_keys {
                if let Some(entry) = bundles.remove(&k) {
                    old_paths.push(entry.path);
                }
            }
        }

        for old_path in old_paths {
            let _ = tokio::fs::remove_file(&old_path).await;
        }

        Ok(bundle_id)
    }

    /// Look up and remove a previously uploaded git bundle for `remote_task_id`,
    /// optionally verifying `bundle_id`.
    pub async fn take_pushed_bundle_path(
        &self,
        remote_task_id: &str,
        bundle_id: Option<&str>,
    ) -> Result<std::path::PathBuf, String> {
        let mut bundles = self.pushed_bundles.lock().await;
        if let Some(expected) = bundle_id.map(str::trim).filter(|s| !s.is_empty()) {
            if let Some(entry) = bundles.get(remote_task_id) {
                if entry.bundle_id == expected {
                    let removed = bundles.remove(remote_task_id).unwrap();
                    return Ok(removed.path);
                }
            }
            if let Some(key) = bundles
                .iter()
                .find(|(_, v)| v.bundle_id == expected)
                .map(|(k, _)| k.clone())
            {
                let removed = bundles.remove(&key).unwrap();
                return Ok(removed.path);
            }
            return Err(format!(
                "No pushed git bundle found for task '{}' (bundleId {})",
                remote_task_id, expected
            ));
        }
        bundles
            .remove(remote_task_id)
            .map(|e| e.path)
            .ok_or_else(|| {
                format!(
                    "No pushed git bundle uploaded for remote task '{}'",
                    remote_task_id
                )
            })
    }

    /// Remove any pushed git bundle associated with `remote_task_id` and delete its file.
    pub async fn remove_pushed_bundle(&self, remote_task_id: &str) {
        let removed = self.pushed_bundles.lock().await.remove(remote_task_id);
        if let Some(entry) = removed {
            let _ = tokio::fs::remove_file(&entry.path).await;
        }
    }

    /// Returns `true` if a pushed git bundle is currently staged for `remote_task_id`.
    pub async fn has_pushed_bundle(&self, remote_task_id: &str) -> bool {
        self.pushed_bundles
            .lock()
            .await
            .contains_key(remote_task_id)
    }

    /// Lazily start (or return the existing) local loopback `WsMcpBridge` used when
    /// remote tasks proxy Teamwork MCP calls over the `/api/events` WebSocket.
    pub async fn get_or_start_ws_mcp_bridge(&self) -> Result<Arc<WsMcpBridge>, String> {
        let mut guard = self.ws_mcp_bridge.lock().await;
        if let Some(ref existing) = *guard {
            return Ok(Arc::clone(existing));
        }
        let bridge = WsMcpBridge::start().await?;
        *guard = Some(Arc::clone(&bridge));
        Ok(bridge)
    }

    /// Deliver a `worker:mcp_response` payload received over `/api/events` WebSocket
    /// back to the waiting local `WsMcpBridge` HTTP request.
    pub async fn complete_mcp_response(
        &self,
        request_id: &str,
        remote_task_id: Option<&str>,
        result: Result<String, String>,
    ) -> bool {
        let bridge = self.ws_mcp_bridge.lock().await.clone();
        match bridge {
            Some(b) => b.complete_response(request_id, remote_task_id, result).await,
            None => false,
        }
    }

    pub async fn start_task(
        &self,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        event_sink: Arc<dyn EventSink>,
        mut spec: RemoteTaskSpec,
    ) -> Result<RemoteTaskAccepted, String> {
        if spec.working_dir.trim().is_empty() {
            return Err("workingDir is required".to_string());
        }
        if spec.prompt.trim().is_empty() {
            return Err("prompt is required".to_string());
        }
        if !spec.propagated_skills.is_empty() {
            crate::skills::validate_and_decode_propagated_skills(&spec.propagated_skills)?;
        }

        if spec.remote_task_id.trim().is_empty() {
            spec.remote_task_id = Uuid::new_v4().to_string();
        }
        if spec.task_id.trim().is_empty() {
            spec.task_id = spec.remote_task_id.clone();
        }

        let remote_task_id = spec.remote_task_id.clone();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let local_session_id_slot: Arc<TokioMutex<Option<String>>> = Arc::new(TokioMutex::new(None));

        let has_teamwork_context = !spec.run_id.trim().is_empty();
        let use_ws_mcp =
            has_teamwork_context && (spec.mcp_via_ws || spec.coordinator_mcp_url.trim().is_empty());
        let ws_mcp_bridge = if use_ws_mcp {
            Some(self.get_or_start_ws_mcp_bridge().await?)
        } else {
            None
        };

        {
            let mut map = self.active_tasks.lock().await;
            if map.contains_key(&remote_task_id) {
                return Err(format!(
                    "Remote task '{}' is already running",
                    remote_task_id
                ));
            }
            map.insert(
                remote_task_id.clone(),
                ActiveRemoteTask {
                    cancel_tx,
                    local_session_id: Arc::clone(&local_session_id_slot),
                },
            );
        }

        let active_tasks = Arc::clone(&self.active_tasks);
        let pushed_bundles = Arc::clone(&self.pushed_bundles);
        let task_id_bg = remote_task_id.clone();

        tokio::spawn(async move {
            run_remote_task(
                db,
                acp_manager,
                event_sink,
                spec,
                cancel_rx,
                local_session_id_slot,
                pushed_bundles,
                ws_mcp_bridge,
            )
            .await;
            active_tasks.lock().await.remove(&task_id_bg);
        });

        Ok(RemoteTaskAccepted {
            remote_task_id,
            status: "accepted".to_string(),
        })
    }

    pub async fn cancel_task(
        &self,
        acp_manager: &AcpSessionManager,
        db: Option<&crate::db::Db>,
        event_sink: &Arc<dyn EventSink>,
        remote_task_id: &str,
    ) -> Result<(), String> {
        let (cancel_tx, session_slot) = {
            let map = self.active_tasks.lock().await;
            let Some(entry) = map.get(remote_task_id) else {
                return Err(format!("Remote task '{}' not found", remote_task_id));
            };
            (entry.cancel_tx.clone(), Arc::clone(&entry.local_session_id))
        };

        let _ = cancel_tx.send(true);
        emit_worker_status(
            event_sink,
            remote_task_id,
            "cancelling",
            Some("Cancellation requested by coordinator"),
        );

        if let Some(sid) = session_slot.lock().await.clone() {
            let _ = service::cancel_prompt_for_session(
                Some(Arc::clone(event_sink)),
                db,
                acp_manager,
                sid,
            )
            .await;
        }

        Ok(())
    }

    pub async fn is_active(&self, remote_task_id: &str) -> bool {
        self.active_tasks.lock().await.contains_key(remote_task_id)
    }
}

async fn sync_repository(
    remote_task_id: &str,
    working_dir: &str,
    sync: &RemoteSyncSpec,
    pushed_bundles: &Arc<TokioMutex<HashMap<String, PushedBundleEntry>>>,
) -> Result<Option<String>, String> {
    match sync {
        RemoteSyncSpec::GitBundle {
            bundle_url,
            bundle_token,
            commit_sha,
        } => {
            let client = reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(120))
                .build()
                .map_err(|e| format!("Failed to build HTTP client: {}", e))?;
            let resp = client
                .get(bundle_url)
                .header("Authorization", format!("Bearer {}", bundle_token.trim()))
                .send()
                .await
                .map_err(|e| format!("Failed to download git bundle from {}: {}", bundle_url, e))?;
            let status = resp.status();
            if !status.is_success() {
                let text = resp.text().await.unwrap_or_default();
                return Err(format!(
                    "Coordinator bundle endpoint returned {}: {}",
                    status,
                    text.trim()
                ));
            }
            let bytes = resp
                .bytes()
                .await
                .map_err(|e| format!("Failed to read git bundle body: {}", e))?;

            let temp_bundle = std::env::temp_dir().join(format!(
                "helix-peer-bundle-{}.bundle",
                Uuid::new_v4().simple()
            ));
            tokio::fs::write(&temp_bundle, &bytes)
                .await
                .map_err(|e| format!("Failed to write temporary bundle file: {}", e))?;

            let wd = working_dir.to_string();
            let expected = commit_sha.clone();
            let bundle_path = temp_bundle.clone();
            let fetch_res = tokio::task::spawn_blocking(move || {
                fetch_git_bundle(&wd, &bundle_path, expected.as_deref())
            })
            .await
            .map_err(|e| format!("Bundle fetch task failed: {}", e))?;

            let _ = tokio::fs::remove_file(&temp_bundle).await;
            fetch_res.map(Some)
        }
        RemoteSyncSpec::GitBundlePush {
            bundle_id,
            commit_sha,
        } => {
            let bundle_path = {
                let bundles = pushed_bundles.lock().await;
                let expected_id = bundle_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let Some(entry) = bundles.get(remote_task_id) {
                    if let Some(exp) = expected_id {
                        if entry.bundle_id != exp {
                            return Err(format!(
                                "Pushed git bundle ID mismatch for task '{}' (expected {}, got {})",
                                remote_task_id, exp, entry.bundle_id
                            ));
                        }
                    }
                    entry.path.clone()
                } else if let Some(exp) = expected_id {
                    bundles
                        .values()
                        .find(|e| e.bundle_id == exp)
                        .map(|e| e.path.clone())
                        .ok_or_else(|| {
                            format!(
                                "No pushed git bundle found for task '{}' (bundleId {})",
                                remote_task_id, exp
                            )
                        })?
                } else {
                    return Err(format!(
                        "No pushed git bundle uploaded for remote task '{}'",
                        remote_task_id
                    ));
                }
            };

            let wd = working_dir.to_string();
            let expected = commit_sha.clone();
            let fetch_res = tokio::task::spawn_blocking(move || {
                fetch_git_bundle(&wd, &bundle_path, expected.as_deref())
            })
            .await
            .map_err(|e| format!("Pushed bundle fetch task failed: {}", e))?;

            fetch_res.map(Some)
        }
        RemoteSyncSpec::GitRemote {
            remote,
            branch,
            commit_sha,
        } => {
            let wd = working_dir.to_string();
            let remote_name = remote
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("origin")
                .to_string();
            let br = branch.clone();
            let expected = commit_sha.clone();
            let fetched = tokio::task::spawn_blocking(move || {
                let sha = fetch_remote_branch(&wd, &remote_name, &br)?;
                if let Some(exp) = expected.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    if sha != exp {
                        return Err(format!(
                            "Fetched remote branch commit {} does not match expected {}",
                            sha, exp
                        ));
                    }
                }
                Ok(sha)
            })
            .await
            .map_err(|e| format!("Remote fetch task failed: {}", e))??;
            Ok(Some(fetched))
        }
        RemoteSyncSpec::None => {
            let wd = working_dir.to_string();
            let sha = tokio::task::spawn_blocking(move || resolve_commit_sha(&wd, "HEAD").ok())
                .await
                .ok()
                .flatten();
            Ok(sha)
        }
    }
}

async fn run_remote_task(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    event_sink: Arc<dyn EventSink>,
    spec: RemoteTaskSpec,
    mut cancel_rx: watch::Receiver<bool>,
    local_session_id_slot: Arc<TokioMutex<Option<String>>>,
    pushed_bundles: Arc<TokioMutex<HashMap<String, PushedBundleEntry>>>,
    ws_mcp_bridge: Option<Arc<WsMcpBridge>>,
) {
    let started = Instant::now();
    let remote_task_id = spec.remote_task_id.clone();
    let working_dir = expand_tilde(&spec.working_dir);

    let mut created_worktree: Option<PathBuf> = None;
    let mut materialized_skills: Option<crate::skills::MaterializedSkills> = None;
    let mut created_project_id: Option<String> = None;
    let mut created_session_id: Option<String> = None;
    let mut effective_working_dir_out: Option<String> = None;
    let mut registered_ws_mcp = false;

    let outcome: Result<&'static str, String> = async {
        if *cancel_rx.borrow() {
            return Ok("cancelled");
        }

        emit_worker_status(
            &event_sink,
            &remote_task_id,
            "syncing",
            Some("Syncing repository"),
        );

        let synced_sha =
            sync_repository(&remote_task_id, &working_dir, &spec.sync, &pushed_bundles).await?;

        if *cancel_rx.borrow() {
            return Ok("cancelled");
        }

        let effective_working_dir = if spec.use_worktree {
            let target_sha = match synced_sha {
                Some(sha) => sha,
                None => {
                    let wd = working_dir.clone();
                    tokio::task::spawn_blocking(move || resolve_commit_sha(&wd, "HEAD"))
                        .await
                        .map_err(|e| format!("Failed resolving HEAD: {}", e))??
                }
            };
            emit_worker_status(
                &event_sink,
                &remote_task_id,
                "preparing_worktree",
                Some("Creating isolated git worktree"),
            );
            let wd = working_dir.clone();
            let wt_name = format!("remote-{}", remote_task_id);
            let wt_path = tokio::task::spawn_blocking(move || {
                create_detached_worktree(&wd, &wt_name, &target_sha)
            })
            .await
            .map_err(|e| format!("Worktree creation task failed: {}", e))??;
            let wt_str = wt_path.to_string_lossy().to_string();
            created_worktree = Some(wt_path);
            wt_str
        } else {
            working_dir.clone()
        };

        if *cancel_rx.borrow() {
            return Ok("cancelled");
        }

        if !spec.propagated_skills.is_empty() {
            emit_worker_status(
                &event_sink,
                &remote_task_id,
                "staging_skills",
                Some("Staging propagated agent skills"),
            );
            let target_wd = PathBuf::from(&effective_working_dir);
            let skills_to_stage = spec.propagated_skills.clone();
            let staged = tokio::task::spawn_blocking(move || {
                crate::skills::materialize_propagated_skills(&target_wd, &skills_to_stage)
            })
            .await
            .map_err(|e| format!("Skills staging task failed: {}", e))??;
            materialized_skills = Some(staged);
        }

        let agent_id = match spec
            .agent_connection_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(id) => Some(id.to_string()),
            None => service::list_agent_connections(&db)
                .await
                .ok()
                .and_then(|list| list.into_iter().next().map(|a| a.id)),
        };

        let Some(agent_id) = agent_id else {
            return Err(
                "No ACP agent is configured on this remote worker. Open this server's Settings → ACP Agents to add an agent, then retry."
                    .to_string(),
            );
        };

        let proj_name = format!("__helix_remote_worker_{}", &remote_task_id[..8.min(remote_task_id.len())]);
        let server_ceiling = resolve_local_worker_max_permission_mode(&db).await;
        let effective_perm_mode = resolve_effective_permission_mode(
            spec.auto_approve,
            spec.max_permission_mode.as_deref(),
            server_ceiling.as_deref(),
        );
        let perm_policy = Some(effective_perm_mode.clone());
        effective_working_dir_out = Some(effective_working_dir.clone());

        let project = service::create_project(
            &db,
            proj_name,
            "Ephemeral remote worker project".to_string(),
            String::new(),
            effective_working_dir,
            Some(agent_id.clone()),
            None,
            perm_policy,
        )
        .await?;
        created_project_id = Some(project.id.clone());

        let sess_title = if spec.task_key.trim().is_empty() {
            format!("[Remote] {}", spec.title)
        } else {
            format!("[Remote {}] {}", spec.task_key, spec.title)
        };
        let session = service::create_session(
            &db,
            Some(project.id.clone()),
            sess_title,
            Some(agent_id),
        )
        .await?;
        created_session_id = Some(session.id.clone());
        *local_session_id_slot.lock().await = Some(session.id.clone());
        event_sink.emit(
            "worker:session_created",
            json!({
                "remoteTaskId": remote_task_id,
                "remoteSessionId": session.id,
                "remoteWorkingDir": effective_working_dir_out,
            }),
        );

        if effective_perm_mode == PERMISSION_MODE_ALLOW_ALL {
            acp_manager
                .session_allow_all
                .lock()
                .await
                .insert(session.id.clone());
        }
        acp_manager
            .browser_pool
            .mark_headless_only(&session.id)
            .await;

        let has_teamwork_context = !spec.run_id.trim().is_empty();
        let effective_mcp_url = if let Some(ref bridge) = ws_mcp_bridge {
            bridge
                .register_task(
                    remote_task_id.clone(),
                    Arc::clone(&event_sink),
                    spec.coordinator_mcp_token.clone(),
                )
                .await;
            registered_ws_mcp = true;
            bridge.url_for_task(&remote_task_id)
        } else {
            spec.coordinator_mcp_url.clone()
        };

        if has_teamwork_context {
            acp_manager.teamwork_session_bindings.lock().await.insert(
                session.id.clone(),
                TeamworkSessionBinding::RemoteWorker {
                    run_id: spec.run_id.clone(),
                    task_id: spec.task_id.clone(),
                    task_key: spec.task_key.clone(),
                    remote_task_id: remote_task_id.clone(),
                    coordinator_mcp_url: effective_mcp_url,
                    coordinator_mcp_token: spec.coordinator_mcp_token.clone(),
                },
            );
        }

        let worker_sink: Arc<dyn EventSink> = Arc::new(RemoteWorkerEventSink {
            inner: Arc::clone(&event_sink),
            remote_task_id: remote_task_id.clone(),
            local_session_id: session.id.clone(),
        });

        // Route execution through this worker's own LocalWorkstreamGovernor so the worker
        // enforces its own concurrency cap and RAM/CPU/disk guards (while still bypassing
        // for cloud/remote agents configured on this worker and respecting helper/planning
        // session rules).
        let (slot_signal, admit_rx) = crate::workstream_governor::QueuedSlotSignal::pair();
        let submit = acp_manager
            .workstream_governor
            .submit_or_enqueue(
                Some(Arc::clone(&event_sink)),
                db.clone(),
                Arc::clone(&acp_manager),
                crate::workstream_governor::WorkstreamLaunchRequest {
                    session_id: session.id.clone(),
                    title: session.title.clone(),
                    project_id: Some(project.id.clone()),
                    project_name: Some(project.name.clone()),
                    parent_session_id: None,
                    is_remote: false,
                    worker_node_id: None,
                    calling_session_id: None,
                    payload: crate::workstream_governor::QueuedWorkstreamPayload::Waiter {
                        kind: crate::workstream_governor::QueuedWorkstreamKind::Session,
                        signal: slot_signal,
                    },
                },
            )
            .await?;

        let mut _flight_guard: Option<crate::workstream_governor::InFlightWorkstreamGuard> = None;
        let mut _helper_guard: Option<crate::workstream_governor::InFlightHelperGuard> = None;
        match submit {
            crate::workstream_governor::SubmitWorkstreamOutcome::Admitted { bypassed_governor } => {
                if !bypassed_governor {
                    _flight_guard = Some(
                        acp_manager
                            .workstream_governor
                            .track_in_flight(session.id.clone()),
                    );
                } else if session
                    .session_kind
                    .eq_ignore_ascii_case(crate::models::SESSION_KIND_HELPER)
                {
                    _helper_guard = Some(
                        acp_manager
                            .workstream_governor
                            .track_helper_in_flight(session.id.clone()),
                    );
                }
            }
            crate::workstream_governor::SubmitWorkstreamOutcome::Queued(summary) => {
                let queued_msg = format!(
                    "Queued on worker (position {}): {}",
                    summary.position, summary.reason_detail
                );
                emit_worker_status(
                    &event_sink,
                    &remote_task_id,
                    "queued",
                    Some(&queued_msg),
                );

                let admitted = tokio::select! {
                    res = admit_rx => {
                        matches!(res, Ok(Ok(())))
                    }
                    _ = async {
                        while !*cancel_rx.borrow() {
                            if cancel_rx.changed().await.is_err() {
                                break;
                            }
                        }
                    } => {
                        acp_manager
                            .workstream_governor
                            .cancel_if_queued(
                                Some(Arc::clone(&event_sink)),
                                Some(&db),
                                &acp_manager,
                                &session.id,
                            )
                            .await;
                        false
                    }
                };

                if !admitted {
                    return Ok("cancelled");
                }

                // Governor already marked `session.id` in-flight when admitting; bind an RAII
                // guard so it is guaranteed to release on completion, error, or cancellation.
                _flight_guard = Some(
                    acp_manager
                        .workstream_governor
                        .track_in_flight(session.id.clone()),
                );

                if *cancel_rx.borrow() {
                    drop(_flight_guard);
                    acp_manager.workstream_governor.trigger_drain(
                        Some(Arc::clone(&event_sink)),
                        db.clone(),
                        Arc::clone(&acp_manager),
                    );
                    return Ok("cancelled");
                }
            }
        }

        if !spec.config_options.is_empty()
            && service::connect_acp_session(
                Some(Arc::clone(&worker_sink)),
                &db,
                &acp_manager,
                session.id.clone(),
            )
            .await
            .is_ok()
        {
            for (k, v) in &spec.config_options {
                if !v.trim().is_empty() {
                    let _ = service::set_session_config_option(
                        Some(Arc::clone(&worker_sink)),
                        &db,
                        &acp_manager,
                        session.id.clone(),
                        k.clone(),
                        v.clone(),
                    )
                    .await;
                }
            }
        }

        if *cancel_rx.borrow() {
            drop(_helper_guard);
            drop(_flight_guard);
            acp_manager.workstream_governor.trigger_drain(
                Some(Arc::clone(&event_sink)),
                db.clone(),
                Arc::clone(&acp_manager),
            );
            return Ok("cancelled");
        }

        emit_worker_status(
            &event_sink,
            &remote_task_id,
            "running",
            Some("Executing remote worker prompt"),
        );

        let effective_prompt = if let Some(ref staged) = materialized_skills {
            if !staged.skills.is_empty()
                && spec.inject_skills_catalog.unwrap_or(true)
                && !service::get_agent_skills_catalog_injection_enabled(&db).await
            {
                let catalog = crate::skills::build_skills_catalog_context(
                    &staged.skills,
                    &std::collections::HashSet::new(),
                );
                if catalog.is_empty() {
                    spec.prompt.clone()
                } else {
                    format!("{}{}", catalog, spec.prompt)
                }
            } else {
                spec.prompt.clone()
            }
        } else {
            spec.prompt.clone()
        };

        let prompt_fut = service::send_prompt(
            Some(Arc::clone(&worker_sink)),
            &db,
            &acp_manager,
            session.id.clone(),
            effective_prompt,
            None,
        );

        let exec_res = tokio::select! {
            res = prompt_fut => {
                if *cancel_rx.borrow() {
                    Ok("cancelled")
                } else {
                    res.map(|()| "completed")
                }
            }
            _ = async {
                while !*cancel_rx.borrow() {
                    if cancel_rx.changed().await.is_err() {
                        break;
                    }
                }
            } => {
                let _ = service::cancel_prompt_for_session(
                    Some(Arc::clone(&worker_sink)),
                    Some(&db),
                    &acp_manager,
                    session.id.clone(),
                )
                .await;
                Ok("cancelled")
            }
        };

        drop(_helper_guard);
        drop(_flight_guard);
        acp_manager.workstream_governor.trigger_drain(
            Some(Arc::clone(&event_sink)),
            db.clone(),
            Arc::clone(&acp_manager),
        );

        exec_res
    }
    .await;

    // Guaranteed cleanup of transient transfer/bridge resources regardless of keep_alive.
    if registered_ws_mcp {
        if let Some(ref bridge) = ws_mcp_bridge {
            bridge.unregister_task(&remote_task_id).await;
        }
    }
    if let Some(entry) = pushed_bundles.lock().await.remove(&remote_task_id) {
        let _ = tokio::fs::remove_file(&entry.path).await;
    }

    let retain_session = spec.keep_alive && matches!(outcome, Ok("completed"));
    let (emitted_session_id, emitted_working_dir) = if retain_session {
        if let Some(ref sid) = created_session_id {
            acp_manager
                .teamwork_session_bindings
                .lock()
                .await
                .remove(sid);
            acp_manager.browser_pool.close_session(sid).await;
        }
        (created_session_id.clone(), effective_working_dir_out.clone())
    } else {
        if let Some(sid) = created_session_id {
            acp_manager
                .teamwork_session_bindings
                .lock()
                .await
                .remove(&sid);
            acp_manager.session_allow_all.lock().await.remove(&sid);
            acp_manager.browser_pool.close_session(&sid).await;
            if let Some(cached) = acp_manager.sessions.lock().await.remove(&sid) {
                let _ = cached.client.close().await;
            }
            let _ = service::delete_session(&db, &acp_manager, sid).await;
        }
        if let Some(pid) = created_project_id {
            let _ = service::delete_project(&db, &acp_manager, pid).await;
        }
        if let Some(mat) = materialized_skills {
            let _ = tokio::task::spawn_blocking(move || mat.cleanup()).await;
        }
        if let Some(wt_path) = created_worktree {
            let wd = working_dir.clone();
            let _ = tokio::task::spawn_blocking(move || remove_worktree(&wd, &wt_path)).await;
        }
        (None, None)
    };

    let duration_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(final_status) => {
            emit_worker_finished(
                &event_sink,
                &remote_task_id,
                final_status,
                None,
                duration_ms,
                emitted_session_id,
                emitted_working_dir,
            );
        }
        Err(err) => {
            emit_worker_finished(
                &event_sink,
                &remote_task_id,
                "failed",
                Some(err),
                duration_ms,
                None,
                None,
            );
        }
    }
}

/// Resolve the git working directory for a Teamwork run on the coordinator.
pub async fn resolve_run_working_dir(db: &Db, run_id: &str) -> Result<PathBuf, String> {
    let run = crate::teamwork::get_teamwork_run(db, run_id).await?;
    if let Some(wt) = run
        .integration_worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(PathBuf::from(wt));
    }
    let session = service::get_session(db, run.session_id).await?;
    if let Some(wt) = session
        .worktree_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(PathBuf::from(wt));
    }
    if let Some(pid) = session.project_id.as_deref() {
        if let Ok(proj) = service::get_project(db, pid.to_string()).await {
            let wd = proj.working_dir.trim();
            if !wd.is_empty() {
                return Ok(PathBuf::from(wd));
            }
        }
    }
    let cwd = std::env::current_dir()
        .map_err(|e| format!("Failed to resolve current working directory: {}", e))?;
    Ok(cwd)
}

/// Helper to check whether a directory is a git repo.
pub fn is_git_repo(path: &Path) -> bool {
    path.exists()
        && super::git_sync::resolve_repo_root(&path.to_string_lossy()).is_ok()
}
