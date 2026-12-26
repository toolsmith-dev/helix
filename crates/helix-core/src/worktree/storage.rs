use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sqlx::{query, query_as};
use sysinfo::Disks;

use crate::db::Db;
use crate::events::EventSink;
use crate::service::AcpSessionManager;

use super::cleanup::{
    cleanup_worktree_if_safe, has_unpushed_commits, is_branch_merged_into_target,
    is_worktree_clean, remove_worktree_and_prune, resolve_main_repo_root_from_worktree,
    SafeWorktreeCleanupOutcome,
};
use super::git_cmd;

const BYTES_PER_GIB_U64: u64 = 1024 * 1024 * 1024;

/// A single discovered git worktree under a project's `.helix-worktrees/` directory.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeStorageItem {
    pub project_id: String,
    pub project_name: String,
    pub path: String,
    pub branch: String,
    pub size_bytes: u64,
    pub is_dirty: bool,
    pub is_merged: bool,
    pub has_unpushed_commits: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_title: Option<String>,
    pub can_clean: bool,
}

/// Aggregated worktree disk usage for a single project.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectWorktreeStorageSummary {
    pub project_id: String,
    pub project_name: String,
    pub working_dir: String,
    pub size_bytes: u64,
    pub worktree_count: usize,
    pub cleanable_count: usize,
    pub cleanable_size_bytes: u64,
}

/// Workspace-wide worktree storage summary returned by `list_worktree_storage_summary`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeStorageSummary {
    pub total_size_bytes: u64,
    pub worktree_count: usize,
    pub cleanable_count: usize,
    pub cleanable_size_bytes: u64,
    pub host_free_disk_bytes: u64,
    pub low_disk_space_warning_gb: u32,
    pub low_disk_warning: bool,
    pub projects: Vec<ProjectWorktreeStorageSummary>,
    pub worktrees: Vec<WorktreeStorageItem>,
}

/// Result summary returned by `cleanup_merged_worktrees`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCleanupReport {
    pub removed_count: usize,
    pub reclaimed_bytes: u64,
    pub skipped_dirty_count: usize,
    pub errors: Vec<String>,
}

fn normalize_path_key(path: &str) -> String {
    let trimmed = path.trim();
    let canonical = std::fs::canonicalize(trimmed)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| trimmed.to_string());
    let unified = canonical.replace('\\', "/");
    let stripped = unified.trim_end_matches('/');
    #[cfg(windows)]
    {
        stripped.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        stripped.to_string()
    }
}

/// Computes total disk usage in bytes for a directory tree without following symlinks.
pub fn compute_dir_size_bytes(root: &Path) -> u64 {
    if !root.exists() {
        return 0;
    }
    let mut total: u64 = 0;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

/// Evaluates whether the low-disk-space warning should be active.
/// `low_disk_space_warning_gb == 0` disables the warning.
pub fn compute_low_disk_warning(
    host_free_disk_bytes: Option<u64>,
    low_disk_space_warning_gb: u32,
) -> bool {
    if low_disk_space_warning_gb == 0 {
        return false;
    }
    let threshold = (low_disk_space_warning_gb as u64).saturating_mul(BYTES_PER_GIB_U64);
    host_free_disk_bytes.is_some_and(|free| free < threshold)
}

/// Detects available free disk space (in bytes) on the host volume containing the first
/// matching reference path (or current directory), falling back to the largest mounted volume.
pub fn detect_host_free_disk_bytes(reference_paths: &[PathBuf]) -> Option<u64> {
    let disks = Disks::new_with_refreshed_list();
    let list = disks.list();
    if list.is_empty() {
        return None;
    }

    let mut targets: Vec<PathBuf> = reference_paths
        .iter()
        .filter(|p| p.exists())
        .map(|p| std::fs::canonicalize(p).unwrap_or_else(|_| p.clone()))
        .collect();
    if targets.is_empty() {
        if let Ok(cwd) = std::env::current_dir() {
            targets.push(std::fs::canonicalize(&cwd).unwrap_or(cwd));
        }
    }

    for target in &targets {
        let target_norm = normalize_path_key(&target.to_string_lossy());
        // Strip Windows UNC verbatim prefix `//?/c:/...` -> `c:/...` for mount matching.
        let target_clean = target_norm.strip_prefix("//?/").unwrap_or(&target_norm);
        let mut best_match: Option<(usize, u64)> = None;
        for disk in list {
            let mount_norm = normalize_path_key(&disk.mount_point().to_string_lossy());
            let mount_clean = mount_norm.strip_prefix("//?/").unwrap_or(&mount_norm);
            let matches = if mount_clean.is_empty() {
                true
            } else {
                target_clean == mount_clean
                    || target_clean.starts_with(&format!("{}/", mount_clean))
                    || (mount_clean == "/" && target_clean.starts_with('/'))
            };
            if matches {
                let score = mount_clean.len();
                if best_match.is_none_or(|(best_len, _)| score > best_len) {
                    best_match = Some((score, disk.available_space()));
                }
            }
        }
        if let Some((_, avail)) = best_match {
            return Some(avail);
        }
    }

    list.iter()
        .max_by_key(|d| d.total_space())
        .map(|d| d.available_space())
}

fn detect_worktree_branch(wt_path: &str, fallback: Option<&str>) -> String {
    if let Ok(out) = git_cmd(wt_path)
        .args(["symbolic-ref", "--short", "--quiet", "HEAD"])
        .output()
    {
        if out.status.success() {
            let br = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !br.is_empty() {
                return br;
            }
        }
    }
    if let Some(fb) = fallback.map(str::trim).filter(|s| !s.is_empty()) {
        return fb.to_string();
    }
    Path::new(wt_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_string()
}

#[derive(Debug, Clone)]
struct ProjectScanInput {
    id: String,
    name: String,
    working_dir: String,
}

#[derive(Debug, Clone)]
struct SessionWorktreeRef {
    id: String,
    title: String,
    worktree_path: String,
    worktree_branch: Option<String>,
}

/// Scans all registered projects' `.helix-worktrees/` directories off the async runtime
/// and returns per-project & aggregate worktree storage metrics plus host free disk space.
pub async fn list_worktree_storage_summary(db: &Db) -> Result<WorktreeStorageSummary, String> {
    let settings = crate::ui_preferences::get_ui_settings(db).await;
    let low_disk_space_warning_gb = settings.low_disk_space_warning_gb;

    let project_rows: Vec<(String, String, String)> = query_as(
        "SELECT id, name, working_dir FROM projects ORDER BY name ASC, created_at ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let projects_input: Vec<ProjectScanInput> = project_rows
        .into_iter()
        .map(|(id, name, working_dir)| ProjectScanInput {
            id,
            name,
            working_dir,
        })
        .collect();

    let session_rows: Vec<(String, String, String, Option<String>)> = query_as(
        "SELECT id, title, worktree_path, worktree_branch \
         FROM sessions \
         WHERE worktree_path IS NOT NULL AND TRIM(worktree_path) != ''",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let sessions_input: Vec<SessionWorktreeRef> = session_rows
        .into_iter()
        .map(|(id, title, worktree_path, worktree_branch)| SessionWorktreeRef {
            id,
            title,
            worktree_path,
            worktree_branch,
        })
        .collect();

    tokio::task::spawn_blocking(move || {
        let mut session_by_path: HashMap<String, SessionWorktreeRef> = HashMap::new();
        for s in sessions_input {
            session_by_path.insert(normalize_path_key(&s.worktree_path), s);
        }

        let mut seen_repo_dirs: HashSet<String> = HashSet::new();
        let mut seen_wt_paths: HashSet<String> = HashSet::new();
        let mut project_summaries: Vec<ProjectWorktreeStorageSummary> = Vec::new();
        let mut worktrees: Vec<WorktreeStorageItem> = Vec::new();
        let mut reference_paths: Vec<PathBuf> = Vec::new();

        for proj in projects_input {
            let wd = proj.working_dir.trim();
            if wd.is_empty() {
                continue;
            }
            let wd_path = Path::new(wd);
            if !wd_path.exists() {
                continue;
            }
            reference_paths.push(wd_path.to_path_buf());

            let repo_key = normalize_path_key(wd);
            if !seen_repo_dirs.insert(repo_key) {
                continue;
            }

            let wt_root = wd_path.join(".helix-worktrees");
            if !wt_root.is_dir() {
                continue;
            }

            let mut proj_size_bytes: u64 = 0;
            let mut proj_wt_count: usize = 0;
            let mut proj_cleanable_count: usize = 0;
            let mut proj_cleanable_size_bytes: u64 = 0;

            let Ok(entries) = std::fs::read_dir(&wt_root) else {
                continue;
            };
            let mut entry_paths: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            entry_paths.sort();

            for wt_dir in entry_paths {
                let wt_path_str = wt_dir.to_string_lossy().to_string();
                let wt_key = normalize_path_key(&wt_path_str);
                if !seen_wt_paths.insert(wt_key.clone()) {
                    continue;
                }

                let linked_session = session_by_path.get(&wt_key);
                let repo_root = resolve_main_repo_root_from_worktree(&wt_path_str)
                    .unwrap_or_else(|| wd.to_string());
                let branch = detect_worktree_branch(
                    &wt_path_str,
                    linked_session.and_then(|s| s.worktree_branch.as_deref()),
                );
                let size_bytes = compute_dir_size_bytes(&wt_dir);
                let is_dirty = !is_worktree_clean(&wt_path_str);
                let is_merged =
                    !branch.is_empty() && is_branch_merged_into_target(&repo_root, &branch);
                let unpushed = !branch.is_empty() && has_unpushed_commits(&repo_root, &branch);
                let can_clean = !is_dirty && is_merged && !unpushed;

                proj_size_bytes = proj_size_bytes.saturating_add(size_bytes);
                proj_wt_count += 1;
                if can_clean {
                    proj_cleanable_count += 1;
                    proj_cleanable_size_bytes =
                        proj_cleanable_size_bytes.saturating_add(size_bytes);
                }

                worktrees.push(WorktreeStorageItem {
                    project_id: proj.id.clone(),
                    project_name: proj.name.clone(),
                    path: wt_path_str,
                    branch,
                    size_bytes,
                    is_dirty,
                    is_merged,
                    has_unpushed_commits: unpushed,
                    session_id: linked_session.map(|s| s.id.clone()),
                    session_title: linked_session.map(|s| s.title.clone()),
                    can_clean,
                });
            }

            if proj_wt_count > 0 {
                project_summaries.push(ProjectWorktreeStorageSummary {
                    project_id: proj.id,
                    project_name: proj.name,
                    working_dir: proj.working_dir,
                    size_bytes: proj_size_bytes,
                    worktree_count: proj_wt_count,
                    cleanable_count: proj_cleanable_count,
                    cleanable_size_bytes: proj_cleanable_size_bytes,
                });
            }
        }

        let total_size_bytes = worktrees
            .iter()
            .fold(0u64, |acc, w| acc.saturating_add(w.size_bytes));
        let worktree_count = worktrees.len();
        let cleanable_count = worktrees.iter().filter(|w| w.can_clean).count();
        let cleanable_size_bytes = worktrees
            .iter()
            .filter(|w| w.can_clean)
            .fold(0u64, |acc, w| acc.saturating_add(w.size_bytes));
        let host_free_opt = detect_host_free_disk_bytes(&reference_paths);
        let low_disk_warning = compute_low_disk_warning(host_free_opt, low_disk_space_warning_gb);

        WorktreeStorageSummary {
            total_size_bytes,
            worktree_count,
            cleanable_count,
            cleanable_size_bytes,
            host_free_disk_bytes: host_free_opt.unwrap_or(0),
            low_disk_space_warning_gb,
            low_disk_warning,
            projects: project_summaries,
            worktrees,
        }
    })
    .await
    .map_err(|e| format!("Worktree storage scan task failed: {}", e))
}

#[derive(Debug, Clone)]
struct CleanedWorktreeRecord {
    path: String,
    project_id: String,
    session_id: Option<String>,
}

/// Safely removes clean merged (or explicitly selected) worktrees via `git worktree remove`
/// and `git worktree prune`, updating associated SQLite session records while preserving
/// full conversation history.
pub async fn cleanup_merged_worktrees(
    db: &Db,
    acp_manager: Option<&AcpSessionManager>,
    sink: Option<&Arc<dyn EventSink>>,
    project_id: Option<String>,
    paths: Option<Vec<String>>,
    force: Option<bool>,
) -> Result<WorktreeCleanupReport, String> {
    let summary = list_worktree_storage_summary(db).await?;
    let filter_project_id = project_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let explicit_paths: Option<HashSet<String>> = paths.and_then(|list| {
        let set: HashSet<String> = list
            .into_iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .map(|p| normalize_path_key(&p))
            .collect();
        if set.is_empty() {
            None
        } else {
            Some(set)
        }
    });
    let force_remove = force.unwrap_or(false);

    let project_dirs: HashMap<String, String> = summary
        .projects
        .iter()
        .map(|p| (p.project_id.clone(), p.working_dir.clone()))
        .collect();

    let active_turn_sessions: HashSet<String> = acp_manager
        .and_then(|m| m.active_turns.lock().ok())
        .map(|g| g.keys().cloned().collect())
        .unwrap_or_default();

    let mut candidates: Vec<(WorktreeStorageItem, String)> = Vec::new();
    for item in summary.worktrees {
        if let Some(ref pid) = filter_project_id {
            if item.project_id != *pid {
                continue;
            }
        }
        if let Some(ref target_set) = explicit_paths {
            if !target_set.contains(&normalize_path_key(&item.path)) {
                continue;
            }
        }
        if let Some(ref sid) = item.session_id {
            if active_turn_sessions.contains(sid) {
                continue;
            }
        }
        let repo_dir = project_dirs
            .get(&item.project_id)
            .cloned()
            .unwrap_or_default();
        candidates.push((item, repo_dir));
    }

    // Close cached ACP sessions / PTYs for candidate sessions that are eligible for removal
    // before touching their directories on disk (important on Windows to release file locks).
    if let Some(mgr) = acp_manager {
        for (item, _) in &candidates {
            if force_remove || item.can_clean {
                if let Some(ref sid) = item.session_id {
                    if let Some(stale) = mgr.sessions.lock().await.remove(sid) {
                        let _ = stale.client.close().await;
                    }
                    mgr.pty_manager.close_for_session(sid);
                }
            }
        }
    }

    let has_explicit_paths = explicit_paths.is_some();
    let (report, cleaned_records) = tokio::task::spawn_blocking(move || {
        let mut report = WorktreeCleanupReport::default();
        let mut cleaned: Vec<CleanedWorktreeRecord> = Vec::new();

        for (item, repo_dir_hint) in candidates {
            let repo_dir = if !repo_dir_hint.trim().is_empty() {
                repo_dir_hint
            } else {
                resolve_main_repo_root_from_worktree(&item.path).unwrap_or_default()
            };
            if repo_dir.trim().is_empty() {
                report.errors.push(format!(
                    "Could not resolve main repository for worktree '{}'",
                    item.path
                ));
                continue;
            }

            let branch_opt = if item.branch.trim().is_empty() {
                None
            } else {
                Some(item.branch.as_str())
            };

            if force_remove {
                match remove_worktree_and_prune(
                    &repo_dir,
                    &item.path,
                    branch_opt,
                    true,
                    item.is_merged,
                ) {
                    Ok(_) => {
                        report.removed_count += 1;
                        report.reclaimed_bytes =
                            report.reclaimed_bytes.saturating_add(item.size_bytes);
                        cleaned.push(CleanedWorktreeRecord {
                            path: item.path,
                            project_id: item.project_id,
                            session_id: item.session_id,
                        });
                    }
                    Err(e) => {
                        report
                            .errors
                            .push(format!("Failed to remove '{}': {}", item.path, e));
                    }
                }
                continue;
            }

            if item.is_dirty || item.has_unpushed_commits {
                report.skipped_dirty_count += 1;
                continue;
            }

            if !item.is_merged {
                if has_explicit_paths {
                    report.errors.push(format!(
                        "Skipped unmerged worktree '{}' (branch '{}')",
                        item.path, item.branch
                    ));
                }
                continue;
            }

            match cleanup_worktree_if_safe(&repo_dir, &item.path, branch_opt, true, true) {
                Ok(SafeWorktreeCleanupOutcome::Removed { .. }) => {
                    report.removed_count += 1;
                    report.reclaimed_bytes =
                        report.reclaimed_bytes.saturating_add(item.size_bytes);
                    cleaned.push(CleanedWorktreeRecord {
                        path: item.path,
                        project_id: item.project_id,
                        session_id: item.session_id,
                    });
                }
                Ok(SafeWorktreeCleanupOutcome::NotFound { .. }) => {
                    cleaned.push(CleanedWorktreeRecord {
                        path: item.path,
                        project_id: item.project_id,
                        session_id: item.session_id,
                    });
                }
                Ok(
                    SafeWorktreeCleanupOutcome::SkippedDirty
                    | SafeWorktreeCleanupOutcome::SkippedUnpushed,
                ) => {
                    report.skipped_dirty_count += 1;
                }
                Ok(
                    SafeWorktreeCleanupOutcome::SkippedUnmerged
                    | SafeWorktreeCleanupOutcome::SkippedMainRepo,
                ) => {}
                Err(e) => {
                    report
                        .errors
                        .push(format!("Failed to remove '{}': {}", item.path, e));
                }
            }
        }

        (report, cleaned)
    })
    .await
    .map_err(|e| format!("Worktree cleanup task failed: {}", e))?;

    if !cleaned_records.is_empty() {
        let now = Utc::now();
        let mut affected_projects: HashSet<String> = HashSet::new();
        for rec in &cleaned_records {
            affected_projects.insert(rec.project_id.clone());
            if let Some(ref sid) = rec.session_id {
                let _ = query(
                    "UPDATE sessions \
                     SET worktree_path = NULL, acp_session_id = NULL, updated_at = ? \
                     WHERE id = ?",
                )
                .bind(&now)
                .bind(sid)
                .execute(db)
                .await;
            } else {
                let _ = query(
                    "UPDATE sessions \
                     SET worktree_path = NULL, acp_session_id = NULL, updated_at = ? \
                     WHERE worktree_path = ?",
                )
                .bind(&now)
                .bind(&rec.path)
                .execute(db)
                .await;
            }
        }
        if let Some(mgr) = acp_manager {
            for pid in affected_projects {
                crate::activity::emit_project_activity_updated(db, mgr, sink, &pid).await;
            }
        }
        crate::app_control::workspace::emit_app_control_changed(sink, "sessions");
    }

    Ok(report)
}
