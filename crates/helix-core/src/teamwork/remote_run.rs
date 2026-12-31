use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use futures::StreamExt;
use serde_json::{json, Value};
use sqlx::query;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::models::{
    AgentConnection, Project, Session, REMOTE_SYNC_MODE_EXISTING_PATH,
    REMOTE_SYNC_MODE_GIT_BUNDLE, REMOTE_SYNC_MODE_NONE,
};
use crate::service::{self, AcpSessionManager};
use crate::worker::delegate::default_remote_working_dir;
use crate::worker::git_sync::{
    create_git_bundle_bytes, delete_local_ref, resolve_repo_root, snapshot_working_tree,
};
use crate::worker::remote_session::{
    connect_peer_events_ws, peer_rpc_call, resolve_peer_endpoint_for_session, ResolvedPeerEndpoint,
};
use crate::worker::ssh::SshWorkerConfig;
use crate::worker_nodes::{
    self, clamp_permission_mode, UpsertProjectNodeMappingInput, WorkerNode,
    PERMISSION_MODE_ALLOW_ALL, PERMISSION_MODE_ASK, SYNC_STRATEGY_NONE, WORKER_KIND_REMOTE_HELIX,
    WORKER_KIND_SSH_REMOTE,
};

use super::{
    emit_note_added, emit_run_updated, emit_stats_updated, emit_task_updated, emit_worker_stream,
    get_teamwork_run, get_teamwork_run_snapshot, get_teamwork_task, list_teamwork_notes,
    list_teamwork_runs_for_session, list_teamwork_tasks, StartTeamworkRunInput, TeamRoleConfig,
    TeamworkNote, TeamworkRun, TeamworkRunConfig, TeamworkRunSnapshot, TeamworkRunStats,
    TeamworkTask, UpdateTeamworkTaskPatch, UpsertTeamworkTaskInput,
};

type PeerWsStream = tokio_tungstenite::WebSocketStream<
    tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
>;

pub fn is_remote_native_worker_kind(kind: &str) -> bool {
    matches!(kind, WORKER_KIND_REMOTE_HELIX | WORKER_KIND_SSH_REMOTE)
}

pub fn is_remote_native_run(run: &TeamworkRun) -> bool {
    run.remote_run_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some()
        && run
            .worker_node_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some()
}

pub fn is_terminal_run_status(status: &str) -> bool {
    matches!(status, "completed" | "cancelled" | "failed")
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

async fn resolve_endpoint_for_run(
    db: &Db,
    acp_manager: &AcpSessionManager,
    run: &TeamworkRun,
) -> Result<(ResolvedPeerEndpoint, String, String), String> {
    let worker_node_id = run
        .worker_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Teamwork run is not bound to a remote worker node".to_string())?;
    let remote_run_id = run
        .remote_run_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Teamwork run has no remote_run_id".to_string())?
        .to_string();
    let remote_session_id = run
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();
    let node = worker_nodes::get_worker_node(db, worker_node_id).await?;
    let endpoint = resolve_peer_endpoint_for_session(db, acp_manager, &node, &run.session_id).await?;
    Ok((endpoint, remote_run_id, remote_session_id))
}

/// Ensures a live remote session (and remote workspace directory/project) exists on the peer
/// `helix-server` before dispatching a remote-native `start_teamwork_run`.
pub async fn ensure_remote_session_on_peer(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session: &Session,
    node: &WorkerNode,
) -> Result<(ResolvedPeerEndpoint, String, String), String> {
    let endpoint = resolve_peer_endpoint_for_session(db, acp_manager, node, &session.id).await?;

    if let Some(existing_remote_sid) = session
        .remote_session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if peer_rpc_call::<Value>(&endpoint, "get_session", json!({ "id": existing_remote_sid }))
            .await
            .is_ok()
        {
            return Ok((
                endpoint,
                existing_remote_sid.to_string(),
                session.remote_working_dir.clone().unwrap_or_default(),
            ));
        }
    }

    let project = match session.project_id.as_deref() {
        Some(pid) => service::get_project(db, pid.to_string()).await.ok(),
        None => None,
    };
    let local_dir = resolve_local_working_dir(db, session).await;
    let existing_mapping = match session.project_id.as_deref() {
        Some(pid) => worker_nodes::list_project_node_mappings(db, Some(pid), Some(&node.id))
            .await
            .ok()
            .and_then(|mut list| list.pop()),
        None => None,
    };

    let fallback_remote_dir = if node.kind == WORKER_KIND_SSH_REMOTE {
        SshWorkerConfig::from_json(&node.config_json)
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

    let (resolved_working_dir, resolved_sync_mode) =
        match (explicit_working_dir, explicit_sync_mode) {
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
                None => (
                    fallback_remote_dir.clone(),
                    REMOTE_SYNC_MODE_GIT_BUNDLE.to_string(),
                ),
            },
        };

    // Persist project_node_mapping with sync_strategy = none for existing_path mode.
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
                    node_id: node.id.clone(),
                    remote_working_dir: resolved_working_dir.clone(),
                    sync_strategy: SYNC_STRATEGY_NONE.to_string(),
                    remote_agent_connection_id: None,
                },
            )
            .await;
        }
    }

    // If sync mode is git_bundle and we have a local git repo, push & materialize the bundle on peer.
    let should_skip_sync = resolved_sync_mode == REMOTE_SYNC_MODE_EXISTING_PATH
        || resolved_sync_mode == REMOTE_SYNC_MODE_NONE;
    let is_local_git = local_dir
        .as_ref()
        .map(|p| p.exists() && resolve_repo_root(&p.to_string_lossy()).is_ok())
        .unwrap_or(false);

    if !should_skip_sync && is_local_git {
        let local_working_dir = local_dir
            .as_ref()
            .unwrap()
            .to_string_lossy()
            .to_string();
        let mut git_guard = LocalGitSnapshotGuard {
            local_dir: Some(local_working_dir.clone()),
            snapshot_ref: None,
        };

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

        let remote_task_id = Uuid::new_v4().to_string();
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
        let upload_resp = upload_req.send().await.map_err(|e| {
            format!(
                "Failed to push git bundle to worker '{}' ({}): {}",
                node.name, upload_url, e
            )
        })?;
        if !upload_resp.status().is_success() {
            let status = upload_resp.status();
            let body = upload_resp.text().await.unwrap_or_default();
            return Err(format!(
                "Worker '{}' rejected git bundle upload (HTTP {}): {}",
                node.name, status, body
            ));
        }
        let bundle_id = upload_resp.json::<Value>().await.ok().and_then(|v| {
            v.get("bundleId")
                .and_then(|b| b.as_str())
                .map(|s| s.to_string())
        });

        let _: Value = peer_rpc_call(
            &endpoint,
            "prepare_remote_workspace_from_bundle",
            json!({
                "workingDir": resolved_working_dir,
                "remoteTaskId": remote_task_id,
                "bundleId": bundle_id,
                "commitSha": snapshot.commit_sha,
            }),
        )
        .await?;
    }

    // Find or create a project on the peer pointing to `resolved_working_dir`.
    let remote_project_id: Option<String> = if !resolved_working_dir.trim().is_empty() {
        let projects: Vec<Project> = peer_rpc_call(&endpoint, "list_projects", json!({}))
            .await
            .unwrap_or_default();
        if let Some(existing) = projects
            .into_iter()
            .find(|p| p.working_dir.trim() == resolved_working_dir.trim())
        {
            Some(existing.id)
        } else {
            let proj_name = project
                .as_ref()
                .map(|p| p.name.clone())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("Remote Workspace ({})", node.name));
            let proj_desc = project
                .as_ref()
                .map(|p| p.description.clone())
                .unwrap_or_default();
            let proj_instr = project
                .as_ref()
                .map(|p| p.instructions.clone())
                .unwrap_or_default();
            let created: Project = peer_rpc_call(
                &endpoint,
                "create_project",
                json!({
                    "name": proj_name,
                    "description": proj_desc,
                    "instructions": proj_instr,
                    "workingDir": resolved_working_dir,
                }),
            )
            .await?;
            Some(created.id)
        }
    } else {
        None
    };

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
        .or_else(|| node.default_agent_connection_id.clone());

    let remote_session: Session = peer_rpc_call(
        &endpoint,
        "create_session",
        json!({
            "projectId": remote_project_id,
            "title": session.title,
            "agentConnectionId": effective_agent_id,
        }),
    )
    .await?;

    let now = Utc::now();
    let _ = query(
        "UPDATE sessions SET remote_session_id = ?, remote_working_dir = COALESCE(NULLIF(TRIM(remote_working_dir), ''), ?), remote_sync_mode = COALESCE(NULLIF(TRIM(remote_sync_mode), ''), ?), updated_at = ? WHERE id = ?",
    )
    .bind(&remote_session.id)
    .bind(&resolved_working_dir)
    .bind(&resolved_sync_mode)
    .bind(&now)
    .bind(&session.id)
    .execute(db)
    .await;

    Ok((endpoint, remote_session.id, resolved_working_dir))
}

async fn mirror_remote_run(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    local_session_id: &str,
    worker_node_id: &str,
    remote_session_id: &str,
    mut remote_run: TeamworkRun,
    emit: bool,
) -> Result<TeamworkRun, String> {
    let remote_run_id = remote_run.id.clone();
    remote_run.session_id = local_session_id.to_string();
    remote_run.worker_node_id = Some(worker_node_id.to_string());
    remote_run.remote_run_id = Some(remote_run_id.clone());
    remote_run.remote_session_id = Some(remote_session_id.to_string());

    query(
        "INSERT INTO teamwork_runs (id, session_id, preset_id, goal_prompt, status, config_json, error, worker_node_id, remote_run_id, remote_session_id, integration_worktree_path, integration_branch, started_at, completed_at, created_at, updated_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET \
           status = excluded.status, \
           config_json = excluded.config_json, \
           error = excluded.error, \
           worker_node_id = excluded.worker_node_id, \
           remote_run_id = excluded.remote_run_id, \
           remote_session_id = excluded.remote_session_id, \
           integration_worktree_path = excluded.integration_worktree_path, \
           integration_branch = excluded.integration_branch, \
           started_at = excluded.started_at, \
           completed_at = excluded.completed_at, \
           updated_at = excluded.updated_at",
    )
    .bind(&remote_run.id)
    .bind(&remote_run.session_id)
    .bind(&remote_run.preset_id)
    .bind(&remote_run.goal_prompt)
    .bind(&remote_run.status)
    .bind(&remote_run.config_json)
    .bind(&remote_run.error)
    .bind(&remote_run.worker_node_id)
    .bind(&remote_run.remote_run_id)
    .bind(&remote_run.remote_session_id)
    .bind(&remote_run.integration_worktree_path)
    .bind(&remote_run.integration_branch)
    .bind(&remote_run.started_at)
    .bind(&remote_run.completed_at)
    .bind(&remote_run.created_at)
    .bind(&remote_run.updated_at)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if emit {
        emit_run_updated(sink, &remote_run);
    }
    if is_terminal_run_status(&remote_run.status) {
        if let Err(err) =
            crate::task_queue::sync_queued_task_for_teamwork_run(db, sink, &remote_run).await
        {
            eprintln!(
                "[helix] Warning: failed to sync queued task for mirrored teamwork run {}: {}",
                remote_run.id, err
            );
        }
    }
    Ok(remote_run)
}

async fn mirror_remote_task(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    local_run_id: &str,
    mut remote_task: TeamworkTask,
    emit: bool,
) -> Result<TeamworkTask, String> {
    remote_task.run_id = local_run_id.to_string();
    // Remote worker sessions live on the peer; clearing worker_session_id avoids local FK violations.
    remote_task.worker_session_id = None;

    query(
        "INSERT INTO teamwork_tasks (\
            id, run_id, task_key, title, description, acceptance_criteria, assigned_role, \
            agent_connection_id, config_options_json, depends_on_json, status, use_worktree, \
            worker_session_id, worktree_branch, worktree_merged, worktree_merge_error, \
            retry_count, max_retries, result_summary, rework_feedback, position, \
            target_node_id, remote_task_id, resolved_os, started_at, completed_at, created_at, updated_at\
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(id) DO UPDATE SET \
            task_key = excluded.task_key, \
            title = excluded.title, \
            description = excluded.description, \
            acceptance_criteria = excluded.acceptance_criteria, \
            assigned_role = excluded.assigned_role, \
            agent_connection_id = excluded.agent_connection_id, \
            config_options_json = excluded.config_options_json, \
            depends_on_json = excluded.depends_on_json, \
            status = excluded.status, \
            use_worktree = excluded.use_worktree, \
            worktree_branch = excluded.worktree_branch, \
            worktree_merged = excluded.worktree_merged, \
            worktree_merge_error = excluded.worktree_merge_error, \
            retry_count = excluded.retry_count, \
            max_retries = excluded.max_retries, \
            result_summary = excluded.result_summary, \
            rework_feedback = excluded.rework_feedback, \
            position = excluded.position, \
            target_node_id = excluded.target_node_id, \
            remote_task_id = excluded.remote_task_id, \
            resolved_os = excluded.resolved_os, \
            started_at = excluded.started_at, \
            completed_at = excluded.completed_at, \
            updated_at = excluded.updated_at",
    )
    .bind(&remote_task.id)
    .bind(&remote_task.run_id)
    .bind(&remote_task.task_key)
    .bind(&remote_task.title)
    .bind(&remote_task.description)
    .bind(&remote_task.acceptance_criteria)
    .bind(&remote_task.assigned_role)
    .bind(&remote_task.agent_connection_id)
    .bind(&remote_task.config_options_json)
    .bind(&remote_task.depends_on_json)
    .bind(&remote_task.status)
    .bind(remote_task.use_worktree)
    .bind(&remote_task.worktree_branch)
    .bind(remote_task.worktree_merged)
    .bind(&remote_task.worktree_merge_error)
    .bind(remote_task.retry_count)
    .bind(remote_task.max_retries)
    .bind(&remote_task.result_summary)
    .bind(&remote_task.rework_feedback)
    .bind(remote_task.position)
    .bind(&remote_task.target_node_id)
    .bind(&remote_task.remote_task_id)
    .bind(&remote_task.resolved_os)
    .bind(&remote_task.started_at)
    .bind(&remote_task.completed_at)
    .bind(&remote_task.created_at)
    .bind(&remote_task.updated_at)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if emit {
        emit_task_updated(sink, &remote_task);
    }
    Ok(remote_task)
}

async fn mirror_remote_note(
    db: &Db,
    sink: Option<&Arc<dyn EventSink>>,
    local_run_id: &str,
    mut remote_note: TeamworkNote,
    emit: bool,
) -> Result<TeamworkNote, String> {
    remote_note.run_id = local_run_id.to_string();
    if let Some(ref tid) = remote_note.task_id {
        if get_teamwork_task(db, tid).await.is_err() {
            remote_note.task_id = None;
        }
    }

    let res = query(
        "INSERT OR IGNORE INTO teamwork_notes (id, run_id, task_id, author_role, author_label, kind, content, created_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&remote_note.id)
    .bind(&remote_note.run_id)
    .bind(&remote_note.task_id)
    .bind(&remote_note.author_role)
    .bind(&remote_note.author_label)
    .bind(&remote_note.kind)
    .bind(&remote_note.content)
    .bind(&remote_note.created_at)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    if emit && res.rows_affected() > 0 {
        emit_note_added(sink, &remote_note);
    }
    Ok(remote_note)
}

/// Fetches the latest snapshot for a remote-native run from its peer `helix-server`,
/// mirrors run/tasks/notes into local SQLite, and optionally emits UI events.
pub async fn sync_remote_teamwork_snapshot(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    local_run_id: &str,
    emit_events: bool,
) -> Result<TeamworkRunSnapshot, String> {
    let local_run = get_teamwork_run(db, local_run_id).await?;
    let worker_node_id = local_run
        .worker_node_id
        .clone()
        .ok_or_else(|| "Run is not remote-native".to_string())?;
    let (endpoint, remote_run_id, remote_session_id) =
        resolve_endpoint_for_run(db, acp_manager, &local_run).await?;

    let remote_snap: TeamworkRunSnapshot = peer_rpc_call(
        &endpoint,
        "get_teamwork_run_snapshot",
        json!({ "runId": remote_run_id }),
    )
    .await?;

    let mirrored_run = mirror_remote_run(
        db,
        sink,
        &local_run.session_id,
        &worker_node_id,
        &remote_session_id,
        remote_snap.run,
        emit_events,
    )
    .await?;

    // Remove any local tasks that no longer exist on the peer.
    let remote_task_ids: HashSet<String> = remote_snap.tasks.iter().map(|t| t.id.clone()).collect();
    if let Ok(local_tasks) = list_teamwork_tasks(db, &mirrored_run.id).await {
        for lt in local_tasks {
            if !remote_task_ids.contains(&lt.id) {
                let _ = query("DELETE FROM teamwork_tasks WHERE id = ?")
                    .bind(&lt.id)
                    .execute(db)
                    .await;
            }
        }
    }

    let mut mirrored_tasks = Vec::with_capacity(remote_snap.tasks.len());
    for task in remote_snap.tasks {
        mirrored_tasks.push(mirror_remote_task(db, sink, &mirrored_run.id, task, emit_events).await?);
    }

    let mut mirrored_notes = Vec::with_capacity(remote_snap.notes.len());
    for note in remote_snap.notes {
        mirrored_notes.push(mirror_remote_note(db, sink, &mirrored_run.id, note, emit_events).await?);
    }

    let mut stats = remote_snap.stats;
    stats.run_id = mirrored_run.id.clone();
    if emit_events {
        emit_stats_updated(sink, &stats);
    }

    Ok(TeamworkRunSnapshot {
        run: mirrored_run,
        tasks: mirrored_tasks,
        notes: mirrored_notes,
        stats,
        artifacts: remote_snap.artifacts,
    })
}

async fn sync_remote_session_final_messages(
    db: &Db,
    acp_manager: &AcpSessionManager,
    local_run: &TeamworkRun,
) {
    let Ok((endpoint, _, remote_session_id)) =
        resolve_endpoint_for_run(db, acp_manager, local_run).await
    else {
        return;
    };
    if remote_session_id.is_empty() {
        return;
    }
    let Ok(remote_msgs) = peer_rpc_call::<Vec<crate::models::Message>>(
        &endpoint,
        "list_messages_for_session",
        json!({ "sessionId": remote_session_id }),
    )
    .await
    else {
        return;
    };
    let local_msgs = service::list_messages_for_session(db, local_run.session_id.clone())
        .await
        .unwrap_or_default();
    let local_ids: HashSet<String> = local_msgs.into_iter().map(|m| m.id).collect();
    for msg in remote_msgs {
        if msg.role == "assistant"
            && !msg.content.trim().is_empty()
            && !local_ids.contains(&msg.id)
        {
            let _ = query(
                "INSERT OR IGNORE INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(&msg.id)
            .bind(&local_run.session_id)
            .bind(&msg.role)
            .bind(&msg.content)
            .bind(&msg.created_at)
            .execute(db)
            .await;
        }
    }
}

/// Ensures a background WebSocket event bridge is running for a non-terminal remote-native run.
/// Idempotent: if a bridge is already active for `local_run_id`, this is a no-op.
pub async fn ensure_remote_run_bridge_running(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    local_run_id: String,
    initial_ws: Option<PeerWsStream>,
) {
    let Ok(run) = get_teamwork_run(&db, &local_run_id).await else {
        return;
    };
    if !is_remote_native_run(&run) || is_terminal_run_status(&run.status) {
        return;
    }

    let (stop_tx, stop_rx) = watch::channel(false);
    {
        let mut bridges = acp_manager.remote_teamwork_bridges.lock().await;
        if bridges.contains_key(&local_run_id) {
            return;
        }
        bridges.insert(local_run_id.clone(), stop_tx.clone());
    }

    let local_session_id = run.session_id.clone();
    let worker_node_id = run.worker_node_id.clone().unwrap_or_default();
    let remote_run_id = run.remote_run_id.clone().unwrap_or_default();
    let remote_session_id = run.remote_session_id.clone().unwrap_or_default();

    tokio::spawn(async move {
        Box::pin(run_remote_bridge_loop(
            sink,
            db,
            acp_manager,
            local_run_id,
            local_session_id,
            worker_node_id,
            remote_run_id,
            remote_session_id,
            initial_ws,
            stop_tx,
            stop_rx,
        ))
        .await;
    });
}

#[allow(clippy::too_many_arguments)]
async fn run_remote_bridge_loop(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    local_run_id: String,
    local_session_id: String,
    worker_node_id: String,
    remote_run_id: String,
    remote_session_id: String,
    initial_ws: Option<PeerWsStream>,
    stop_tx: watch::Sender<bool>,
    mut stop_rx: watch::Receiver<bool>,
) {
        let mut ws_opt = initial_ws;
        let mut reconnect_backoff_ms: u64 = 500;
        let mut first_iteration = true;

        loop {
            if *stop_rx.borrow() {
                break;
            }

            // Reconcile full snapshot on startup and after every reconnect so zero updates are lost.
            if let Ok(snap) = Box::pin(sync_remote_teamwork_snapshot(
                sink.as_ref(),
                &db,
                &acp_manager,
                &local_run_id,
                true,
            ))
            .await
            {
                if is_terminal_run_status(&snap.run.status) {
                    Box::pin(sync_remote_session_final_messages(&db, &acp_manager, &snap.run)).await;
                    break;
                }
            }

            let ws_stream = match ws_opt.take() {
                Some(ws) => ws,
                None => {
                    let Ok(latest_run) = get_teamwork_run(&db, &local_run_id).await else {
                        break;
                    };
                    if is_terminal_run_status(&latest_run.status) {
                        break;
                    }
                    let connect_res = match resolve_endpoint_for_run(&db, &acp_manager, &latest_run).await {
                        Ok((endpoint, _, _)) => Box::pin(connect_peer_events_ws(&endpoint)).await,
                        Err(e) => Err(e),
                    };
                    match connect_res {
                        Ok(ws) => {
                            reconnect_backoff_ms = 500;
                            if !first_iteration {
                                // Re-sync immediately after reconnect
                                if let Ok(snap) = sync_remote_teamwork_snapshot(
                                    sink.as_ref(),
                                    &db,
                                    &acp_manager,
                                    &local_run_id,
                                    true,
                                )
                                .await
                                {
                                    if is_terminal_run_status(&snap.run.status) {
                                        sync_remote_session_final_messages(
                                            &db,
                                            &acp_manager,
                                            &snap.run,
                                        )
                                        .await;
                                        break;
                                    }
                                }
                            }
                            ws
                        }
                        Err(_) => {
                            let delay = Duration::from_millis(reconnect_backoff_ms);
                            reconnect_backoff_ms = (reconnect_backoff_ms * 2).min(5_000);
                            tokio::select! {
                                _ = stop_rx.changed() => {
                                    if *stop_rx.borrow() {
                                        break;
                                    }
                                }
                                _ = tokio::time::sleep(delay) => {}
                            }
                            first_iteration = false;
                            continue;
                        }
                    }
                }
            };
            first_iteration = false;

            let (_, mut ws_rx) = ws_stream.split();
            let mut reached_terminal = false;

            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() {
                            reached_terminal = true;
                            break;
                        }
                    }
                    msg = ws_rx.next() => {
                        let Some(msg_res) = msg else {
                            break;
                        };
                        let Ok(WsMessage::Text(text)) = msg_res else {
                            continue;
                        };
                        let Ok(envelope) = serde_json::from_str::<Value>(text.as_str()) else {
                            continue;
                        };
                        let Some(event_name) = envelope.get("event").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let payload = envelope.get("payload").cloned().unwrap_or(Value::Null);

                        match event_name {
                            "teamwork:run_updated" => {
                                if let Ok(remote_run) = serde_json::from_value::<TeamworkRun>(payload) {
                                    if remote_run.id == remote_run_id {
                                        if let Ok(mirrored) = mirror_remote_run(
                                            &db,
                                            sink.as_ref(),
                                            &local_session_id,
                                            &worker_node_id,
                                            &remote_session_id,
                                            remote_run,
                                            true,
                                        )
                                        .await
                                        {
                                            if is_terminal_run_status(&mirrored.status) {
                                                let _ = sync_remote_teamwork_snapshot(
                                                    sink.as_ref(),
                                                    &db,
                                                    &acp_manager,
                                                    &local_run_id,
                                                    true,
                                                )
                                                .await;
                                                sync_remote_session_final_messages(
                                                    &db,
                                                    &acp_manager,
                                                    &mirrored,
                                                )
                                                .await;
                                                reached_terminal = true;
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                            "teamwork:task_updated" => {
                                if let Ok(remote_task) = serde_json::from_value::<TeamworkTask>(payload) {
                                    if remote_task.run_id == remote_run_id {
                                        let _ = mirror_remote_task(
                                            &db,
                                            sink.as_ref(),
                                            &local_run_id,
                                            remote_task,
                                            true,
                                        )
                                        .await;
                                    }
                                }
                            }
                            "teamwork:note_added" => {
                                if let Ok(remote_note) = serde_json::from_value::<TeamworkNote>(payload) {
                                    if remote_note.run_id == remote_run_id {
                                        let _ = mirror_remote_note(
                                            &db,
                                            sink.as_ref(),
                                            &local_run_id,
                                            remote_note,
                                            true,
                                        )
                                        .await;
                                    }
                                }
                            }
                            "teamwork:stats_updated" | "teamwork:stats-updated" => {
                                if let Ok(mut stats) = serde_json::from_value::<TeamworkRunStats>(payload) {
                                    if stats.run_id == remote_run_id {
                                        stats.run_id = local_run_id.clone();
                                        emit_stats_updated(sink.as_ref(), &stats);
                                    }
                                }
                            }
                            "teamwork:worker-stream" => {
                                let matches_run = payload
                                    .get("runId")
                                    .and_then(|v| v.as_str())
                                    == Some(remote_run_id.as_str());
                                if matches_run {
                                    let mut rewritten = payload;
                                    if let Some(obj) = rewritten.as_object_mut() {
                                        obj.insert("runId".to_string(), json!(local_run_id));
                                    }
                                    emit_worker_stream(sink.as_ref(), rewritten);
                                }
                            }
                            "prompt-update" => {
                                if !remote_session_id.is_empty() {
                                    let sid = payload
                                        .get("session_id")
                                        .or_else(|| payload.get("sessionId"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    if sid == remote_session_id {
                                        let mut rewritten = payload;
                                        if let Some(obj) = rewritten.as_object_mut() {
                                            obj.insert(
                                                "session_id".to_string(),
                                                json!(local_session_id),
                                            );
                                        }
                                        if let Some(ref s) = sink {
                                            s.emit("prompt-update", rewritten);
                                        }
                                    }
                                }
                            }
                            "acp-log" => {
                                if !remote_session_id.is_empty() {
                                    let sid = payload
                                        .get("sessionId")
                                        .or_else(|| payload.get("session_id"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    if sid == remote_session_id {
                                        crate::worker::remote_session::forward_remote_acp_log(
                                            sink.as_ref(),
                                            &acp_manager,
                                            &local_session_id,
                                            &payload,
                                        );
                                    }
                                }
                            }
                            "acp-console" => {
                                if !remote_session_id.is_empty() {
                                    let sid = payload
                                        .get("sessionId")
                                        .or_else(|| payload.get("session_id"))
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    if sid == remote_session_id {
                                        crate::worker::remote_session::forward_remote_acp_console(
                                            sink.as_ref(),
                                            &acp_manager,
                                            &local_session_id,
                                            &payload,
                                        );
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }

            if reached_terminal || *stop_rx.borrow() {
                break;
            }

            // Brief delay before reconnecting WS
            let delay = Duration::from_millis(reconnect_backoff_ms);
            reconnect_backoff_ms = (reconnect_backoff_ms * 2).min(5_000);
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break;
                    }
                }
                _ = tokio::time::sleep(delay) => {}
            }
        }

        let mut bridges = acp_manager.remote_teamwork_bridges.lock().await;
        if bridges
            .get(&local_run_id)
            .is_some_and(|tx| tx.same_channel(&stop_tx))
        {
            bridges.remove(&local_run_id);
        }
}

pub async fn stop_remote_run_bridge(acp_manager: &AcpSessionManager, local_run_id: &str) {
    if let Some(tx) = acp_manager
        .remote_teamwork_bridges
        .lock()
        .await
        .remove(local_run_id)
    {
        let _ = tx.send(true);
    }
}

/// Converts coordinator-compiled roles into roles for a remote-native team run.
/// Roles carrying logical refs keep them (no coordinator runtime default injection);
/// coordinator-local concrete ids are translated to logical `agentKind`/`agentName`
/// when possible, and only explicit local pins without a portable kind fall back to the
/// worker's configured default agent. Worker-side pins pass through unchanged.
pub fn build_remote_native_roles(
    roles: &[TeamRoleConfig],
    local_agents: &[AgentConnection],
    remote_default_agent: Option<&str>,
) -> Vec<TeamRoleConfig> {
    let clean = |raw: Option<&str>| {
        raw.map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    roles
        .iter()
        .map(|role| {
            let mut r = role.clone();
            r.target_node_id = None;
            let has_logical = clean(r.agent_kind.as_deref()).is_some()
                || clean(r.agent_name.as_deref()).is_some();
            match clean(r.agent_connection_id.as_deref()) {
                Some(pid) => {
                    if let Some(local) = local_agents.iter().find(|a| a.id == pid) {
                        if has_logical {
                            // Declared logical refs take precedence over a coordinator-local id.
                            r.agent_connection_id = None;
                        } else if let Some(kind) = local
                            .agent_kind
                            .as_deref()
                            .map(crate::workflows::normalize_agent_kind)
                            .filter(|k| !k.is_empty())
                        {
                            r.agent_kind = Some(kind);
                            r.agent_name = Some(local.name.trim().to_string());
                            r.agent_connection_id = None;
                        } else {
                            // Explicit local pin that cannot be expressed portably: remap to
                            // the remote worker's configured default agent.
                            r.agent_connection_id =
                                clean(remote_default_agent).map(|s| s.to_string());
                        }
                    } else {
                        // Explicit worker-side pin: preserve verbatim.
                        r.agent_connection_id = Some(pid);
                    }
                }
                None => {
                    // Do not inject the coordinator runtime default into every remote role;
                    // leave logical refs intact and let the worker resolve defaults.
                    r.agent_connection_id = None;
                }
            }
            r.agent_kind = clean(r.agent_kind.as_deref())
                .map(|k| crate::workflows::normalize_agent_kind(&k))
                .filter(|k| !k.is_empty());
            r.agent_name = clean(r.agent_name.as_deref());
            r.target_node_id = None;
            r
        })
        .collect()
}

/// Dispatches `start_teamwork_run` natively on the remote peer `helix-server`,
/// mirrors the resulting run into local SQLite, and starts the live WS event bridge.
pub async fn start_remote_native_teamwork_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    session: &Session,
    node: &WorkerNode,
    input: &StartTeamworkRunInput,
    resolved_cfg: &TeamworkRunConfig,
) -> Result<TeamworkRun, String> {
    let (endpoint, remote_session_id, _remote_working_dir) =
        Box::pin(ensure_remote_session_on_peer(&db, &acp_manager, session, node)).await?;

    // Connect peer events WS BEFORE calling start_teamwork_run so no early events are missed.
    let initial_ws = Box::pin(connect_peer_events_ws(&endpoint)).await.ok();

    // Collect local connections so coordinator-local agent IDs are converted to logical
    // refs instead of being forwarded to the remote peer.
    let local_agents: Vec<AgentConnection> = service::list_agent_connections(&db)
        .await
        .unwrap_or_default();
    let remote_default_agent = session
        .remote_agent_connection_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .or_else(|| node.default_agent_connection_id.clone());

    let remote_roles = build_remote_native_roles(
        &resolved_cfg.roles,
        &local_agents,
        remote_default_agent.as_deref(),
    );

    let requested_perm_mode = if resolved_cfg.auto_approve_workers {
        PERMISSION_MODE_ALLOW_ALL
    } else {
        PERMISSION_MODE_ASK
    };
    let effective_perm_mode =
        clamp_permission_mode(requested_perm_mode, &node.max_permission_mode);
    let clamped_auto_approve_workers = effective_perm_mode == PERMISSION_MODE_ALLOW_ALL;

    let remote_input = StartTeamworkRunInput {
        session_id: remote_session_id.clone(),
        goal_prompt: input.goal_prompt.trim().to_string(),
        preset_id: None,
        roles: Some(remote_roles),
        max_parallel_workers: Some(resolved_cfg.max_parallel_workers),
        max_retries: Some(resolved_cfg.max_retries),
        auto_run_plan: Some(resolved_cfg.auto_run_plan),
        auto_approve_workers: Some(clamped_auto_approve_workers),
        auto_merge_worktrees: Some(resolved_cfg.auto_merge_worktrees),
        auto_roles: resolved_cfg.auto_roles,
        inherited_config_options: if resolved_cfg.inherited_config_options.is_empty() {
            None
        } else {
            Some(resolved_cfg.inherited_config_options.clone())
        },
        render_markdown: input.render_markdown,
    };

    let remote_run: TeamworkRun = peer_rpc_call(
        &endpoint,
        "start_teamwork_run",
        json!({ "input": remote_input }),
    )
    .await?;

    let mirrored = mirror_remote_run(
        &db,
        sink.as_ref(),
        &session.id,
        &node.id,
        &remote_session_id,
        remote_run,
        true,
    )
    .await?;

    super::engine::persist_teamwork_goal_user_message(
        &db,
        &session.id,
        &mirrored.goal_prompt,
        mirrored.created_at,
        input.render_markdown,
    )
    .await?;

    ensure_remote_run_bridge_running(sink, db, acp_manager, mirrored.id.clone(), initial_ws).await;

    Ok(mirrored)
}

/// Returns the snapshot for a Teamwork run, syncing from the peer and ensuring the live
/// event bridge is active if the run is remote-native (with graceful fallback to local cache).
pub async fn get_teamwork_run_snapshot_live(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    run_id: String,
) -> Result<TeamworkRunSnapshot, String> {
    let run = get_teamwork_run(db, &run_id).await?;
    if !is_remote_native_run(&run) {
        return get_teamwork_run_snapshot(db, run_id).await;
    }

    match sync_remote_teamwork_snapshot(sink.as_ref(), db, acp_manager, &run_id, false).await {
        Ok(snap) => {
            if !is_terminal_run_status(&snap.run.status) {
                ensure_remote_run_bridge_running(
                    sink,
                    db.clone(),
                    acp_manager.clone(),
                    run_id,
                    None,
                )
                .await;
            }
            Ok(snap)
        }
        Err(_) => {
            // Peer temporarily unreachable — serve cached local snapshot and try to reconnect bridge.
            if !is_terminal_run_status(&run.status) {
                ensure_remote_run_bridge_running(
                    sink,
                    db.clone(),
                    acp_manager.clone(),
                    run_id.clone(),
                    None,
                )
                .await;
            }
            get_teamwork_run_snapshot(db, run_id).await
        }
    }
}

/// Lists Teamwork runs for a session and re-attaches live WS bridges for any active
/// remote-native runs so reconnects resume live DAG streaming automatically.
pub async fn list_teamwork_runs_for_session_live(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    session_id: String,
) -> Result<Vec<TeamworkRun>, String> {
    let runs = list_teamwork_runs_for_session(db, session_id).await?;
    for run in &runs {
        if is_remote_native_run(run) && !is_terminal_run_status(&run.status) {
            ensure_remote_run_bridge_running(
                sink.clone(),
                db.clone(),
                acp_manager.clone(),
                run.id.clone(),
                None,
            )
            .await;
        }
    }
    Ok(runs)
}

// ---------------------------------------------------------------------------
// Remote-native mutating proxies
// ---------------------------------------------------------------------------

pub async fn proxy_approve_remote_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: &TeamworkRun,
) -> Result<TeamworkRun, String> {
    let (endpoint, remote_run_id, remote_session_id) =
        resolve_endpoint_for_run(&db, &acp_manager, run).await?;
    let remote_run: TeamworkRun =
        peer_rpc_call(&endpoint, "approve_teamwork_run", json!({ "runId": remote_run_id })).await?;
    let mirrored = mirror_remote_run(
        &db,
        sink.as_ref(),
        &run.session_id,
        run.worker_node_id.as_deref().unwrap_or_default(),
        &remote_session_id,
        remote_run,
        true,
    )
    .await?;
    ensure_remote_run_bridge_running(sink, db, acp_manager, mirrored.id.clone(), None).await;
    Ok(mirrored)
}

pub async fn proxy_resume_remote_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: &TeamworkRun,
) -> Result<TeamworkRun, String> {
    let (endpoint, remote_run_id, remote_session_id) =
        resolve_endpoint_for_run(&db, &acp_manager, run).await?;
    let remote_run: TeamworkRun =
        peer_rpc_call(&endpoint, "resume_teamwork_run", json!({ "runId": remote_run_id })).await?;
    let mirrored = mirror_remote_run(
        &db,
        sink.as_ref(),
        &run.session_id,
        run.worker_node_id.as_deref().unwrap_or_default(),
        &remote_session_id,
        remote_run,
        true,
    )
    .await?;
    ensure_remote_run_bridge_running(sink, db, acp_manager, mirrored.id.clone(), None).await;
    Ok(mirrored)
}

pub async fn proxy_cancel_remote_run(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: &TeamworkRun,
) -> Result<TeamworkRun, String> {
    stop_remote_run_bridge(&acp_manager, &run.id).await;
    let (endpoint, remote_run_id, remote_session_id) =
        resolve_endpoint_for_run(&db, &acp_manager, run).await?;
    let remote_run: TeamworkRun =
        peer_rpc_call(&endpoint, "cancel_teamwork_run", json!({ "runId": remote_run_id })).await?;
    let mirrored = mirror_remote_run(
        &db,
        sink.as_ref(),
        &run.session_id,
        run.worker_node_id.as_deref().unwrap_or_default(),
        &remote_session_id,
        remote_run,
        true,
    )
    .await?;
    let _ = sync_remote_teamwork_snapshot(sink.as_ref(), &db, &acp_manager, &run.id, true).await;
    Ok(mirrored)
}

pub async fn proxy_refine_remote_plan(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: &TeamworkRun,
    feedback: String,
) -> Result<TeamworkRun, String> {
    let (endpoint, remote_run_id, remote_session_id) =
        resolve_endpoint_for_run(&db, &acp_manager, run).await?;
    let remote_run: TeamworkRun = peer_rpc_call(
        &endpoint,
        "refine_teamwork_plan",
        json!({ "runId": remote_run_id, "feedback": feedback }),
    )
    .await?;
    let mirrored = mirror_remote_run(
        &db,
        sink.as_ref(),
        &run.session_id,
        run.worker_node_id.as_deref().unwrap_or_default(),
        &remote_session_id,
        remote_run,
        true,
    )
    .await?;
    ensure_remote_run_bridge_running(sink, db, acp_manager, mirrored.id.clone(), None).await;
    Ok(mirrored)
}

#[allow(clippy::too_many_arguments)]
pub async fn proxy_update_remote_run_config(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: &TeamworkRun,
    max_retries: Option<i64>,
    max_parallel_workers: Option<i64>,
    roles: Option<Vec<TeamRoleConfig>>,
    auto_merge_worktrees: Option<bool>,
) -> Result<TeamworkRun, String> {
    let (endpoint, remote_run_id, remote_session_id) =
        resolve_endpoint_for_run(&db, &acp_manager, run).await?;
    let remote_run: TeamworkRun = peer_rpc_call(
        &endpoint,
        "update_teamwork_run_config",
        json!({
            "runId": remote_run_id,
            "maxRetries": max_retries,
            "maxParallelWorkers": max_parallel_workers,
            "roles": roles,
            "autoMergeWorktrees": auto_merge_worktrees,
        }),
    )
    .await?;
    mirror_remote_run(
        &db,
        sink.as_ref(),
        &run.session_id,
        run.worker_node_id.as_deref().unwrap_or_default(),
        &remote_session_id,
        remote_run,
        true,
    )
    .await
}

pub async fn proxy_retry_remote_task(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: &TeamworkRun,
    task_id: String,
    assigned_role: Option<String>,
    agent_connection_id: Option<String>,
    config_options: Option<HashMap<String, String>>,
    role_overrides: Option<super::UpdateTeamworkRoleOverrides>,
) -> Result<TeamworkTask, String> {
    let (endpoint, _, _) = resolve_endpoint_for_run(&db, &acp_manager, run).await?;
    let remote_task: TeamworkTask = peer_rpc_call(
        &endpoint,
        "retry_teamwork_task",
        json!({
            "taskId": task_id,
            "assignedRole": assigned_role,
            "agentConnectionId": agent_connection_id,
            "configOptions": config_options,
            "roleOverrides": role_overrides,
        }),
    )
    .await?;
    let mirrored = mirror_remote_task(&db, sink.as_ref(), &run.id, remote_task, true).await?;
    ensure_remote_run_bridge_running(sink, db, acp_manager, run.id.clone(), None).await;
    Ok(mirrored)
}

pub async fn proxy_skip_remote_task(
    sink: Option<Arc<dyn EventSink>>,
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    run: &TeamworkRun,
    task_id: String,
) -> Result<TeamworkTask, String> {
    let (endpoint, _, _) = resolve_endpoint_for_run(&db, &acp_manager, run).await?;
    let remote_task: TeamworkTask =
        peer_rpc_call(&endpoint, "skip_teamwork_task", json!({ "taskId": task_id })).await?;
    mirror_remote_task(&db, sink.as_ref(), &run.id, remote_task, true).await
}

pub async fn upsert_teamwork_task_live(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    run_id: String,
    task: UpsertTeamworkTaskInput,
) -> Result<Vec<TeamworkTask>, String> {
    let run = get_teamwork_run(db, &run_id).await?;
    if !is_remote_native_run(&run) {
        return super::upsert_teamwork_tasks(db, sink, run_id, vec![task]).await;
    }
    let (endpoint, remote_run_id, _) = resolve_endpoint_for_run(db, acp_manager, &run).await?;
    let remote_tasks: Vec<TeamworkTask> = peer_rpc_call(
        &endpoint,
        "upsert_teamwork_task",
        json!({ "runId": remote_run_id, "task": task }),
    )
    .await?;
    let mut mirrored = Vec::with_capacity(remote_tasks.len());
    for t in remote_tasks {
        mirrored.push(mirror_remote_task(db, sink, &run.id, t, true).await?);
    }
    Ok(mirrored)
}

pub async fn update_teamwork_task_live(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    task_id: String,
    patch: UpdateTeamworkTaskPatch,
) -> Result<TeamworkTask, String> {
    let existing = get_teamwork_task(db, &task_id).await?;
    let run = get_teamwork_run(db, &existing.run_id).await?;
    if !is_remote_native_run(&run) {
        return super::update_teamwork_task(db, sink, task_id, patch).await;
    }
    let (endpoint, _, _) = resolve_endpoint_for_run(db, acp_manager, &run).await?;
    let remote_task: TeamworkTask = peer_rpc_call(
        &endpoint,
        "update_teamwork_task",
        json!({ "taskId": task_id, "patch": patch }),
    )
    .await?;
    mirror_remote_task(db, sink, &run.id, remote_task, true).await
}

pub async fn delete_teamwork_task_live(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    task_id: String,
) -> Result<(), String> {
    let existing = get_teamwork_task(db, &task_id).await?;
    let run = get_teamwork_run(db, &existing.run_id).await?;
    if !is_remote_native_run(&run) {
        return super::delete_teamwork_task(db, sink, task_id).await;
    }
    let (endpoint, _, _) = resolve_endpoint_for_run(db, acp_manager, &run).await?;
    let _: Value =
        peer_rpc_call(&endpoint, "delete_teamwork_task", json!({ "taskId": task_id })).await?;
    let _ = query("DELETE FROM teamwork_tasks WHERE id = ?")
        .bind(&task_id)
        .execute(db)
        .await;
    Ok(())
}

pub async fn add_teamwork_note_live(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    run_id: String,
    task_id: Option<String>,
    kind: String,
    content: String,
) -> Result<TeamworkNote, String> {
    let run = get_teamwork_run(db, &run_id).await?;
    if !is_remote_native_run(&run) {
        return super::add_teamwork_note(
            db,
            sink,
            run_id,
            task_id,
            "user".to_string(),
            "User".to_string(),
            kind,
            content,
        )
        .await;
    }
    let (endpoint, remote_run_id, _) = resolve_endpoint_for_run(db, acp_manager, &run).await?;
    let remote_note: TeamworkNote = peer_rpc_call(
        &endpoint,
        "add_teamwork_note",
        json!({
            "runId": remote_run_id,
            "taskId": task_id,
            "kind": kind,
            "content": content,
        }),
    )
    .await?;
    mirror_remote_note(db, sink, &run.id, remote_note, true).await
}

pub async fn merge_teamwork_task_worktree_live(
    sink: Option<&Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &Arc<AcpSessionManager>,
    task_id: String,
) -> Result<TeamworkTask, String> {
    let existing = get_teamwork_task(db, &task_id).await?;
    let run = get_teamwork_run(db, &existing.run_id).await?;
    if !is_remote_native_run(&run) {
        return super::engine::merge_teamwork_task_worktree_with_acp(
            sink,
            db,
            acp_manager,
            task_id,
        )
        .await;
    }
    let (endpoint, _, _) = resolve_endpoint_for_run(db, acp_manager, &run).await?;
    let remote_task: TeamworkTask = peer_rpc_call(
        &endpoint,
        "merge_teamwork_task_worktree",
        json!({ "taskId": task_id }),
    )
    .await?;
    mirror_remote_task(db, sink, &run.id, remote_task, true).await
}

/// Applies container-fallback role targeting: defaults all non-planner roles (without an explicit
/// `target_node_id`) to target the bound `container_profile` worker node.
pub fn apply_container_fallback_role_targets(cfg: &mut TeamworkRunConfig, container_node_id: &str) {
    let trimmed = container_node_id.trim();
    if trimmed.is_empty() {
        return;
    }
    for role in &mut cfg.roles {
        if role.role != "planner"
            && role
                .target_node_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_none()
        {
            role.target_node_id = Some(trimmed.to_string());
        }
    }
}

/// Helper to check if a local `teamwork_notes` list already contains a note ID (used in tests/reconciliation).
pub async fn list_mirrored_notes_for_run(db: &Db, run_id: &str) -> Result<Vec<TeamworkNote>, String> {
    list_teamwork_notes(db, run_id).await
}
