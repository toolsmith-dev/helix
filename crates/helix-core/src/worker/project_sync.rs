use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{query, query_as, query_scalar};
use uuid::Uuid;

use crate::attachments::{AttachmentRecord, AttachmentStore};
use crate::db::Db;
use crate::events::EventSink;
use crate::filesystem::{list_filesystem_entries, FilesystemListResponse};
use crate::models::{AgentConnection, Message, PermissionRule, Project, Session, Skill};
use crate::secrets::SecretStore;
use crate::worker::SshTunnelManager;
use crate::worker_nodes::{
    get_worker_node, get_worker_node_token, upsert_project_node_mapping,
    UpsertProjectNodeMappingInput, WorkerNode, SYNC_STRATEGY_NONE, WORKER_KIND_REMOTE_HELIX,
    WORKER_KIND_SSH_REMOTE,
};

pub const PROJECT_SYNC_SCHEMA_VERSION: u32 = 1;
pub const PROJECT_SYNC_PROGRESS_EVENT: &str = "project-sync:progress";
pub const DEFAULT_MAX_FILE_SIZE_BYTES: u64 = 100 * 1024 * 1024; // 100 MB
const FILE_BATCH_MAX_BYTES: u64 = 8 * 1024 * 1024; // 8 MB raw per batch
const FILE_BATCH_MAX_COUNT: usize = 64;

pub const DEFAULT_EXCLUDE_PATTERNS: &[&str] = &[
    "node_modules",
    "target",
    ".git",
    ".venv",
    "venv",
    "__pycache__",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".cache",
    ".DS_Store",
    "Thumbs.db",
];

fn default_true() -> bool {
    true
}

fn default_max_file_size_bytes() -> u64 {
    DEFAULT_MAX_FILE_SIZE_BYTES
}

fn default_schema_version() -> u32 {
    PROJECT_SYNC_SCHEMA_VERSION
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectSyncDirection {
    Push,
    Pull,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectSyncOptions {
    #[serde(default)]
    pub delete_removed_files: bool,
    #[serde(default = "default_true")]
    pub use_default_excludes: bool,
    #[serde(default = "default_true")]
    pub respect_gitignore: bool,
    #[serde(default)]
    pub custom_excludes: Vec<String>,
    #[serde(default = "default_max_file_size_bytes")]
    pub max_file_size_bytes: u64,
}

impl Default for ProjectSyncOptions {
    fn default() -> Self {
        Self {
            delete_removed_files: false,
            use_default_excludes: true,
            respect_gitignore: true,
            custom_excludes: Vec::new(),
            max_file_size_bytes: DEFAULT_MAX_FILE_SIZE_BYTES,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileManifestEntry {
    pub rel_path: String,
    pub size: u64,
    pub sha256: String,
    pub mtime_ms: i64,
    #[serde(default)]
    pub is_executable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkippedFileEntry {
    pub rel_path: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFileManifest {
    pub root_dir: String,
    pub files: Vec<FileManifestEntry>,
    #[serde(default)]
    pub skipped: Vec<SkippedFileEntry>,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDiff {
    pub to_add: Vec<FileManifestEntry>,
    pub to_update: Vec<FileManifestEntry>,
    pub to_delete: Vec<String>,
    pub unchanged_count: usize,
    pub transfer_bytes: u64,
    pub skipped: Vec<SkippedFileEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSyncDbSummary {
    pub project_name: String,
    pub project_exists_on_target: bool,
    pub session_count: usize,
    pub message_count: usize,
    pub attachment_count: usize,
    pub skill_count: usize,
    pub tag_count: usize,
    pub permission_rule_count: usize,
    pub memory_count: usize,
    pub queued_task_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSyncPreview {
    pub direction: ProjectSyncDirection,
    pub node_id: String,
    pub node_name: String,
    pub project_id: String,
    pub local_working_dir: String,
    pub remote_working_dir: String,
    pub files_to_add: Vec<FileManifestEntry>,
    pub files_to_update: Vec<FileManifestEntry>,
    pub files_to_delete: Vec<String>,
    pub unchanged_file_count: usize,
    pub transfer_bytes: u64,
    pub skipped_files: Vec<SkippedFileEntry>,
    pub db_summary: ProjectSyncDbSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSyncDbApplyStats {
    pub project_created: bool,
    pub sessions_inserted: usize,
    pub sessions_updated: usize,
    pub messages_inserted: usize,
    pub attachments_imported: usize,
    pub skills_upserted: usize,
    pub tags_upserted: usize,
    pub permission_rules_upserted: usize,
    pub memories_upserted: usize,
    pub queued_tasks_upserted: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSyncResult {
    pub ok: bool,
    pub direction: ProjectSyncDirection,
    pub node_id: String,
    pub node_name: String,
    pub project_id: String,
    pub local_working_dir: String,
    pub remote_working_dir: String,
    pub files_transferred: usize,
    pub bytes_transferred: u64,
    pub files_deleted: usize,
    #[serde(default)]
    pub skipped_files: Vec<SkippedFileEntry>,
    pub db_applied: ProjectSyncDbApplyStats,
    #[serde(default)]
    pub warnings: Vec<String>,
    pub synced_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProjectSummary {
    pub id: String,
    pub name: String,
    pub description: String,
    pub working_dir: String,
    pub session_count: i64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableTag {
    pub id: String,
    pub name: String,
    pub color: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableSessionTag {
    pub session_id: String,
    pub tag_id: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableMemory {
    pub id: String,
    pub scope: String,
    pub project_id: Option<String>,
    pub content: String,
    pub tags: String,
    pub source: String,
    pub pinned: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableAttachment {
    pub record: AttachmentRecord,
    pub content_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableTaskQueueConfig {
    pub project_id: String,
    pub max_concurrency: i64,
    pub auto_start: bool,
    pub default_agent_name: Option<String>,
    pub default_use_worktree: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableQueuedTask {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub description: String,
    pub prompt: String,
    pub status: String,
    pub priority: i64,
    pub position: i64,
    pub execution_mode: String,
    pub agent_name: Option<String>,
    pub config_options_json: String,
    pub use_worktree: bool,
    pub session_id: Option<String>,
    pub source_provider: Option<String>,
    pub source_issue_key: Option<String>,
    pub source_issue_url: Option<String>,
    pub source_issue_title: Option<String>,
    pub attempt_count: i64,
    pub max_retries: i64,
    pub result_summary: Option<String>,
    pub error: Option<String>,
    pub diff_summary_json: Option<String>,
    pub pr_url: Option<String>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDbBundle {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub project: Project,
    /// Map of `agent_connection_id -> agent_name` from the source machine for name-based remapping.
    #[serde(default)]
    pub agent_names: HashMap<String, String>,
    #[serde(default)]
    pub sessions: Vec<Session>,
    #[serde(default)]
    pub messages: Vec<Message>,
    #[serde(default)]
    pub attachments: Vec<PortableAttachment>,
    #[serde(default)]
    pub skills: Vec<Skill>,
    #[serde(default)]
    pub tags: Vec<PortableTag>,
    #[serde(default)]
    pub session_tags: Vec<PortableSessionTag>,
    #[serde(default)]
    pub permission_rules: Vec<PermissionRule>,
    #[serde(default)]
    pub memories: Vec<PortableMemory>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_queue_config: Option<PortableTaskQueueConfig>,
    #[serde(default)]
    pub queued_tasks: Vec<PortableQueuedTask>,
    pub exported_at: String,
}

// Wire structs for HTTP endpoints on `helix-server`
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestRequest {
    pub working_dir: String,
    #[serde(default)]
    pub options: ProjectSyncOptions,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBatchItem {
    pub rel_path: String,
    pub content_base64: String,
    #[serde(default)]
    pub is_executable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBatchUploadRequest {
    pub working_dir: String,
    pub files: Vec<FileBatchItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBatchUploadResponse {
    pub written: usize,
    pub bytes_written: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBatchDownloadRequest {
    pub working_dir: String,
    pub rel_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileBatchDownloadResponse {
    pub files: Vec<FileBatchItem>,
    #[serde(default)]
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDeleteRequest {
    pub working_dir: String,
    pub rel_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDeleteResponse {
    pub deleted: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseDirRequest {
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleExportRequest {
    pub project_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportRequest {
    pub bundle: ProjectDbBundle,
    pub target_working_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleImportResponse {
    pub stats: ProjectSyncDbApplyStats,
    #[serde(default)]
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DbSummaryRequest {
    pub project_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSyncRequest {
    pub project_id: String,
    pub node_id: String,
    pub direction: ProjectSyncDirection,
    #[serde(default)]
    pub remote_working_dir: Option<String>,
    #[serde(default)]
    pub local_working_dir: Option<String>,
    #[serde(default)]
    pub options: ProjectSyncOptions,
}

// ---------------------------------------------------------------------------
// Path & Ignore Utilities
// ---------------------------------------------------------------------------

pub fn expand_tilde_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" || trimmed.starts_with("~/") || trimmed.starts_with("~\\") {
        let home = std::env::var("HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| std::env::var("USERPROFILE").ok().filter(|s| !s.is_empty()));
        if let Some(h) = home {
            if trimmed == "~" {
                return PathBuf::from(h);
            }
            let rest = &trimmed[2..];
            return PathBuf::from(h).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

pub fn suggest_remote_working_dir(project_name: &str) -> String {
    let slug: String = project_name
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let final_slug = if slug.is_empty() {
        "project".to_string()
    } else {
        slug
    };
    format!("~/helix-projects/{}", final_slug)
}

pub fn validate_relative_path(rel_path: &str) -> Result<PathBuf, String> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty() {
        return Err("Relative path must not be empty".to_string());
    }
    if trimmed.contains('\0') {
        return Err("Relative path contains NUL byte".to_string());
    }
    let normalized = trimmed.replace('\\', "/");
    if normalized.starts_with('/') {
        return Err(format!("Path '{}' must be relative", rel_path));
    }
    let mut out = PathBuf::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(format!("Path traversal not allowed in '{}'", rel_path));
        }
        if seg.contains(':') {
            return Err(format!("Drive prefix not allowed in '{}'", rel_path));
        }
        out.push(seg);
    }
    if out.as_os_str().is_empty() {
        return Err(format!("Invalid relative path '{}'", rel_path));
    }
    for comp in out.components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err(format!("Unsafe path component in '{}'", rel_path));
        }
    }
    Ok(out)
}

fn normalize_rel_path_str(rel: &Path) -> String {
    rel.components()
        .filter_map(|c| match c {
            Component::Normal(os) => Some(os.to_string_lossy().to_string()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

#[derive(Debug, Clone)]
struct IgnorePattern {
    raw: String,
    anchored: bool,
    dir_only: bool,
    has_slash: bool,
}

fn parse_ignore_pattern(line: &str) -> Option<IgnorePattern> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('!') {
        return None;
    }
    let dir_only = trimmed.ends_with('/');
    let without_trailing = trimmed.trim_end_matches('/');
    let anchored = without_trailing.starts_with('/');
    let clean = without_trailing.trim_start_matches('/').to_string();
    if clean.is_empty() {
        return None;
    }
    let has_slash = clean.contains('/');
    Some(IgnorePattern {
        raw: clean,
        anchored,
        dir_only,
        has_slash,
    })
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_p, mut star_t) = (None::<usize>, 0usize);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_p = Some(pi);
            pi += 1;
            star_t = ti;
        } else if let Some(sp) = star_p {
            pi = sp + 1;
            star_t += 1;
            ti = star_t;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn matches_ignore_patterns(patterns: &[IgnorePattern], rel_path: &str, is_dir: bool) -> bool {
    let segments: Vec<&str> = rel_path.split('/').collect();
    let file_name = segments.last().copied().unwrap_or(rel_path);

    for pat in patterns {
        if pat.dir_only && !is_dir {
            // If a parent directory matched, traversal already skipped it.
            continue;
        }
        if pat.anchored || pat.has_slash {
            if glob_match(&pat.raw, rel_path) {
                return true;
            }
            if is_dir && rel_path.starts_with(&format!("{}/", pat.raw)) {
                return true;
            }
        } else if glob_match(&pat.raw, file_name) {
            return true;
        }
    }
    false
}

fn build_ignore_patterns(root: &Path, options: &ProjectSyncOptions) -> Vec<IgnorePattern> {
    let mut patterns = Vec::new();
    if options.use_default_excludes {
        for pat in DEFAULT_EXCLUDE_PATTERNS {
            if let Some(parsed) = parse_ignore_pattern(pat) {
                patterns.push(parsed);
            }
        }
    }
    if options.respect_gitignore {
        let gitignore_path = root.join(".gitignore");
        if let Ok(content) = std::fs::read_to_string(&gitignore_path) {
            for line in content.lines() {
                if let Some(parsed) = parse_ignore_pattern(line) {
                    patterns.push(parsed);
                }
            }
        }
    }
    for custom in &options.custom_excludes {
        if let Some(parsed) = parse_ignore_pattern(custom) {
            patterns.push(parsed);
        }
    }
    patterns
}

// ---------------------------------------------------------------------------
// File Manifest Scanning & Diffing
// ---------------------------------------------------------------------------

pub fn scan_project_file_manifest(
    root_dir: &str,
    options: &ProjectSyncOptions,
) -> Result<ProjectFileManifest, String> {
    let root = expand_tilde_path(root_dir);
    let root_str = root.to_string_lossy().to_string();
    if !root.exists() {
        return Ok(ProjectFileManifest {
            root_dir: root_str,
            files: Vec::new(),
            skipped: Vec::new(),
            total_bytes: 0,
        });
    }
    if !root.is_dir() {
        return Err(format!("Path '{}' is not a directory", root_str));
    }

    let patterns = build_ignore_patterns(&root, options);
    let mut files = Vec::new();
    let mut skipped = Vec::new();
    let mut total_bytes: u64 = 0;

    fn walk(
        root: &Path,
        dir: &Path,
        patterns: &[IgnorePattern],
        max_file_size: u64,
        files: &mut Vec<FileManifestEntry>,
        skipped: &mut Vec<SkippedFileEntry>,
        total_bytes: &mut u64,
    ) -> Result<(), String> {
        let entries = std::fs::read_dir(dir)
            .map_err(|e| format!("Failed to read directory '{}': {}", dir.display(), e))?;
        for entry_res in entries {
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => continue,
            };
            let path = entry.path();
            let rel = match path.strip_prefix(root) {
                Ok(r) => r,
                Err(_) => continue,
            };
            let rel_str = normalize_rel_path_str(rel);
            if rel_str.is_empty() {
                continue;
            }
            let meta = match std::fs::symlink_metadata(&path) {
                Ok(m) => m,
                Err(e) => {
                    skipped.push(SkippedFileEntry {
                        rel_path: rel_str,
                        reason: format!("Unreadable metadata: {}", e),
                        size: None,
                    });
                    continue;
                }
            };
            if meta.file_type().is_symlink() {
                skipped.push(SkippedFileEntry {
                    rel_path: rel_str,
                    reason: "Symlink skipped for safety".to_string(),
                    size: None,
                });
                continue;
            }
            if meta.is_dir() {
                if matches_ignore_patterns(patterns, &rel_str, true) {
                    continue;
                }
                walk(
                    root,
                    &path,
                    patterns,
                    max_file_size,
                    files,
                    skipped,
                    total_bytes,
                )?;
            } else if meta.is_file() {
                if matches_ignore_patterns(patterns, &rel_str, false) {
                    continue;
                }
                let size = meta.len();
                if max_file_size > 0 && size > max_file_size {
                    skipped.push(SkippedFileEntry {
                        rel_path: rel_str,
                        reason: format!(
                            "Exceeds max file size limit ({} MB)",
                            max_file_size / (1024 * 1024)
                        ),
                        size: Some(size),
                    });
                    continue;
                }
                let bytes = match std::fs::read(&path) {
                    Ok(b) => b,
                    Err(e) => {
                        skipped.push(SkippedFileEntry {
                            rel_path: rel_str,
                            reason: format!("Failed to read file: {}", e),
                            size: Some(size),
                        });
                        continue;
                    }
                };
                let sha256 = hex::encode(Sha256::digest(&bytes));
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                #[cfg(unix)]
                let is_executable = {
                    use std::os::unix::fs::PermissionsExt;
                    meta.permissions().mode() & 0o111 != 0
                };
                #[cfg(not(unix))]
                let is_executable = false;

                *total_bytes = total_bytes.saturating_add(size);
                files.push(FileManifestEntry {
                    rel_path: rel_str,
                    size,
                    sha256,
                    mtime_ms,
                    is_executable,
                });
            }
        }
        Ok(())
    }

    walk(
        &root,
        &root,
        &patterns,
        options.max_file_size_bytes,
        &mut files,
        &mut skipped,
        &mut total_bytes,
    )?;

    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    skipped.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    Ok(ProjectFileManifest {
        root_dir: root_str,
        files,
        skipped,
        total_bytes,
    })
}

pub fn compute_manifest_diff(
    source: &ProjectFileManifest,
    dest: &ProjectFileManifest,
    delete_removed_files: bool,
) -> ManifestDiff {
    let dest_map: HashMap<&str, &FileManifestEntry> = dest
        .files
        .iter()
        .map(|f| (f.rel_path.as_str(), f))
        .collect();
    let source_set: HashSet<&str> = source.files.iter().map(|f| f.rel_path.as_str()).collect();

    let mut to_add = Vec::new();
    let mut to_update = Vec::new();
    let mut unchanged_count = 0usize;
    let mut transfer_bytes = 0u64;

    for entry in &source.files {
        match dest_map.get(entry.rel_path.as_str()) {
            None => {
                transfer_bytes = transfer_bytes.saturating_add(entry.size);
                to_add.push(entry.clone());
            }
            Some(existing) => {
                if existing.sha256 != entry.sha256 || existing.is_executable != entry.is_executable
                {
                    transfer_bytes = transfer_bytes.saturating_add(entry.size);
                    to_update.push(entry.clone());
                } else {
                    unchanged_count += 1;
                }
            }
        }
    }

    let mut to_delete = Vec::new();
    if delete_removed_files {
        for entry in &dest.files {
            if !source_set.contains(entry.rel_path.as_str()) {
                to_delete.push(entry.rel_path.clone());
            }
        }
        to_delete.sort();
    }

    ManifestDiff {
        to_add,
        to_update,
        to_delete,
        unchanged_count,
        transfer_bytes,
        skipped: source.skipped.clone(),
    }
}

pub fn write_file_batch_to_dir(
    working_dir: &str,
    files: &[FileBatchItem],
) -> Result<FileBatchUploadResponse, String> {
    let root = expand_tilde_path(working_dir);
    std::fs::create_dir_all(&root)
        .map_err(|e| format!("Failed to create target directory '{}': {}", root.display(), e))?;

    let mut written = 0usize;
    let mut bytes_written = 0u64;

    for item in files {
        let rel = validate_relative_path(&item.rel_path)?;
        let dest = root.join(&rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "Failed to create parent directory for '{}': {}",
                    item.rel_path, e
                )
            })?;
        }
        // Refuse to overwrite an existing symlink
        if let Ok(meta) = std::fs::symlink_metadata(&dest) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to overwrite symlink at '{}'",
                    item.rel_path
                ));
            }
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&item.content_base64)
            .map_err(|e| format!("Invalid base64 for '{}': {}", item.rel_path, e))?;
        std::fs::write(&dest, &decoded)
            .map_err(|e| format!("Failed to write '{}': {}", item.rel_path, e))?;

        #[cfg(unix)]
        if item.is_executable {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = std::fs::metadata(&dest) {
                let mut perms = meta.permissions();
                perms.set_mode(perms.mode() | 0o755);
                let _ = std::fs::set_permissions(&dest, perms);
            }
        }

        written += 1;
        bytes_written = bytes_written.saturating_add(decoded.len() as u64);
    }

    Ok(FileBatchUploadResponse {
        written,
        bytes_written,
    })
}

pub fn read_file_batch_from_dir(
    working_dir: &str,
    rel_paths: &[String],
) -> Result<FileBatchDownloadResponse, String> {
    let root = expand_tilde_path(working_dir);
    let mut files = Vec::new();
    let mut missing = Vec::new();

    for rel_str in rel_paths {
        let rel = validate_relative_path(rel_str)?;
        let full = root.join(&rel);
        let meta = match std::fs::symlink_metadata(&full) {
            Ok(m) if m.is_file() => m,
            _ => {
                missing.push(rel_str.clone());
                continue;
            }
        };
        let bytes = std::fs::read(&full)
            .map_err(|e| format!("Failed to read '{}': {}", rel_str, e))?;
        #[cfg(unix)]
        let is_executable = {
            use std::os::unix::fs::PermissionsExt;
            meta.permissions().mode() & 0o111 != 0
        };
        #[cfg(not(unix))]
        let is_executable = {
            let _ = meta;
            false
        };
        files.push(FileBatchItem {
            rel_path: rel_str.clone(),
            content_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            is_executable,
        });
    }

    Ok(FileBatchDownloadResponse { files, missing })
}

pub fn delete_files_from_dir(
    working_dir: &str,
    rel_paths: &[String],
) -> Result<FileDeleteResponse, String> {
    let root = expand_tilde_path(working_dir);
    let mut deleted = 0usize;

    for rel_str in rel_paths {
        let rel = validate_relative_path(rel_str)?;
        let full = root.join(&rel);
        if let Ok(meta) = std::fs::symlink_metadata(&full) {
            if meta.is_file() && std::fs::remove_file(&full).is_ok() {
                deleted += 1;
            }
        }
    }

    Ok(FileDeleteResponse { deleted })
}

// ---------------------------------------------------------------------------
// Database Export & Non-Destructive Merge
// ---------------------------------------------------------------------------

pub async fn list_local_projects_summary(db: &Db) -> Result<Vec<RemoteProjectSummary>, String> {
    let projects = query_as::<_, Project>("SELECT * FROM projects ORDER BY updated_at DESC")
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;

    let mut out = Vec::with_capacity(projects.len());
    for p in projects {
        let session_count: i64 =
            query_scalar("SELECT COUNT(*) FROM sessions WHERE project_id = ?")
                .bind(&p.id)
                .fetch_one(db)
                .await
                .unwrap_or(0);
        out.push(RemoteProjectSummary {
            id: p.id,
            name: p.name,
            description: p.description,
            working_dir: p.working_dir,
            session_count,
            updated_at: p.updated_at.to_rfc3339(),
        });
    }
    Ok(out)
}

pub async fn get_project_db_summary(
    db: &Db,
    project_id: &str,
) -> Result<Option<ProjectSyncDbSummary>, String> {
    let project = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?;

    let Some(project) = project else {
        return Ok(None);
    };

    let session_count: i64 = query_scalar("SELECT COUNT(*) FROM sessions WHERE project_id = ?")
        .bind(project_id)
        .fetch_one(db)
        .await
        .unwrap_or(0);
    let message_count: i64 = query_scalar(
        "SELECT COUNT(*) FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)",
    )
    .bind(project_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    let attachment_count: i64 = query_scalar(
        "SELECT COUNT(*) FROM attachments WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)",
    )
    .bind(project_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    let skill_count: i64 = query_scalar("SELECT COUNT(*) FROM skills WHERE project_id = ?")
        .bind(project_id)
        .fetch_one(db)
        .await
        .unwrap_or(0);
    let tag_count: i64 = query_scalar(
        "SELECT COUNT(DISTINCT tag_id) FROM session_tags WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)",
    )
    .bind(project_id)
    .fetch_one(db)
    .await
    .unwrap_or(0);
    let permission_rule_count: i64 =
        query_scalar("SELECT COUNT(*) FROM permission_rules WHERE project_id = ?")
            .bind(project_id)
            .fetch_one(db)
            .await
            .unwrap_or(0);
    let memory_count: i64 = query_scalar("SELECT COUNT(*) FROM memories WHERE project_id = ?")
        .bind(project_id)
        .fetch_one(db)
        .await
        .unwrap_or(0);
    let queued_task_count: i64 =
        query_scalar("SELECT COUNT(*) FROM queued_tasks WHERE project_id = ?")
            .bind(project_id)
            .fetch_one(db)
            .await
            .unwrap_or(0);

    Ok(Some(ProjectSyncDbSummary {
        project_name: project.name,
        project_exists_on_target: true,
        session_count: session_count.max(0) as usize,
        message_count: message_count.max(0) as usize,
        attachment_count: attachment_count.max(0) as usize,
        skill_count: skill_count.max(0) as usize,
        tag_count: tag_count.max(0) as usize,
        permission_rule_count: permission_rule_count.max(0) as usize,
        memory_count: memory_count.max(0) as usize,
        queued_task_count: queued_task_count.max(0) as usize,
    }))
}

#[derive(sqlx::FromRow)]
struct TagRow {
    id: String,
    name: String,
    color: String,
    created_at: String,
    updated_at: String,
}

#[derive(sqlx::FromRow)]
struct SessionTagRow {
    session_id: String,
    tag_id: String,
    created_at: String,
}

#[derive(sqlx::FromRow)]
struct MemoryRow {
    id: String,
    scope: String,
    project_id: Option<String>,
    content: String,
    tags: String,
    source: String,
    pinned: i64,
    created_at: String,
    updated_at: String,
}

#[derive(sqlx::FromRow)]
struct TaskQueueConfigRow {
    project_id: String,
    max_concurrency: i64,
    auto_start: bool,
    default_agent_connection_id: Option<String>,
    default_use_worktree: bool,
    updated_at: String,
}

#[derive(sqlx::FromRow)]
struct QueuedTaskRow {
    id: String,
    project_id: String,
    title: String,
    description: String,
    prompt: String,
    status: String,
    priority: i64,
    position: i64,
    execution_mode: String,
    agent_connection_id: Option<String>,
    config_options_json: String,
    use_worktree: bool,
    session_id: Option<String>,
    source_provider: Option<String>,
    source_issue_key: Option<String>,
    source_issue_url: Option<String>,
    source_issue_title: Option<String>,
    attempt_count: i64,
    max_retries: i64,
    result_summary: Option<String>,
    error: Option<String>,
    diff_summary_json: Option<String>,
    pr_url: Option<String>,
    started_at: Option<String>,
    completed_at: Option<String>,
    created_at: String,
    updated_at: String,
}

pub async fn export_project_db_bundle(
    db: &Db,
    attachment_store: &AttachmentStore,
    project_id: &str,
) -> Result<ProjectDbBundle, String> {
    let project = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("Project '{}' not found", project_id))?;

    let agents = query_as::<_, AgentConnection>("SELECT * FROM agent_connections")
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;
    let agent_names: HashMap<String, String> = agents
        .into_iter()
        .map(|a| (a.id, a.name))
        .collect();

    let sessions = query_as::<_, Session>(
        "SELECT * FROM sessions WHERE project_id = ? ORDER BY created_at ASC",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let messages = query_as::<_, Message>(
        "SELECT * FROM messages WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?) ORDER BY created_at ASC",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let attachment_rows = query_as::<_, AttachmentRecord>(
        "SELECT id, session_id, message_id, sha256, kind, mime_type, name, size, blob_rel_path, thumb_rel_path, width, height, created_at \
         FROM attachments WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut attachments = Vec::new();
    for rec in attachment_rows {
        if let Ok(bytes) = attachment_store.read_blob(&rec.blob_rel_path) {
            attachments.push(PortableAttachment {
                record: rec,
                content_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
            });
        }
    }

    let skills = query_as::<_, Skill>(
        "SELECT * FROM skills WHERE project_id = ? ORDER BY created_at ASC",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let session_tag_rows = query_as::<_, SessionTagRow>(
        "SELECT session_id, tag_id, CAST(created_at AS TEXT) AS created_at \
         FROM session_tags WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?)",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let tag_rows = query_as::<_, TagRow>(
        "SELECT id, name, color, CAST(created_at AS TEXT) AS created_at, CAST(updated_at AS TEXT) AS updated_at \
         FROM tags WHERE id IN (SELECT DISTINCT tag_id FROM session_tags WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ?))",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let permission_rules = query_as::<_, PermissionRule>(
        "SELECT * FROM permission_rules WHERE project_id = ? ORDER BY created_at ASC",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let memory_rows = query_as::<_, MemoryRow>(
        "SELECT id, scope, project_id, content, tags, source, pinned, created_at, updated_at \
         FROM memories WHERE project_id = ? ORDER BY created_at ASC",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let tq_cfg_row = query_as::<_, TaskQueueConfigRow>(
        "SELECT project_id, max_concurrency, auto_start, default_agent_connection_id, default_use_worktree, CAST(updated_at AS TEXT) AS updated_at \
         FROM project_task_queue_configs WHERE project_id = ?",
    )
    .bind(project_id)
    .fetch_optional(db)
    .await
    .unwrap_or(None);

    let task_queue_config = tq_cfg_row.map(|r| PortableTaskQueueConfig {
        project_id: r.project_id,
        max_concurrency: r.max_concurrency,
        auto_start: r.auto_start,
        default_agent_name: r
            .default_agent_connection_id
            .as_ref()
            .and_then(|id| agent_names.get(id).cloned()),
        default_use_worktree: r.default_use_worktree,
        updated_at: r.updated_at,
    });

    let queued_task_rows = query_as::<_, QueuedTaskRow>(
        "SELECT id, project_id, title, description, prompt, status, priority, position, execution_mode, \
                agent_connection_id, config_options_json, use_worktree, session_id, source_provider, \
                source_issue_key, source_issue_url, source_issue_title, attempt_count, max_retries, \
                result_summary, error, diff_summary_json, pr_url, \
                CAST(started_at AS TEXT) AS started_at, CAST(completed_at AS TEXT) AS completed_at, \
                CAST(created_at AS TEXT) AS created_at, CAST(updated_at AS TEXT) AS updated_at \
         FROM queued_tasks WHERE project_id = ? ORDER BY position ASC, created_at ASC",
    )
    .bind(project_id)
    .fetch_all(db)
    .await
    .unwrap_or_default();

    let queued_tasks = queued_task_rows
        .into_iter()
        .map(|r| PortableQueuedTask {
            id: r.id,
            project_id: r.project_id,
            title: r.title,
            description: r.description,
            prompt: r.prompt,
            status: r.status,
            priority: r.priority,
            position: r.position,
            execution_mode: r.execution_mode,
            agent_name: r
                .agent_connection_id
                .as_ref()
                .and_then(|id| agent_names.get(id).cloned()),
            config_options_json: r.config_options_json,
            use_worktree: r.use_worktree,
            session_id: r.session_id,
            source_provider: r.source_provider,
            source_issue_key: r.source_issue_key,
            source_issue_url: r.source_issue_url,
            source_issue_title: r.source_issue_title,
            attempt_count: r.attempt_count,
            max_retries: r.max_retries,
            result_summary: r.result_summary,
            error: r.error,
            diff_summary_json: r.diff_summary_json,
            pr_url: r.pr_url,
            started_at: r.started_at,
            completed_at: r.completed_at,
            created_at: r.created_at,
            updated_at: r.updated_at,
        })
        .collect();

    Ok(ProjectDbBundle {
        schema_version: PROJECT_SYNC_SCHEMA_VERSION,
        project,
        agent_names,
        sessions,
        messages,
        attachments,
        skills,
        tags: tag_rows
            .into_iter()
            .map(|r| PortableTag {
                id: r.id,
                name: r.name,
                color: r.color,
                created_at: r.created_at,
                updated_at: r.updated_at,
            })
            .collect(),
        session_tags: session_tag_rows
            .into_iter()
            .map(|r| PortableSessionTag {
                session_id: r.session_id,
                tag_id: r.tag_id,
                created_at: r.created_at,
            })
            .collect(),
        permission_rules,
        memories: memory_rows
            .into_iter()
            .map(|r| PortableMemory {
                id: r.id,
                scope: r.scope,
                project_id: r.project_id,
                content: r.content,
                tags: r.tags,
                source: r.source,
                pinned: r.pinned,
                created_at: r.created_at,
                updated_at: r.updated_at,
            })
            .collect(),
        task_queue_config,
        queued_tasks,
        exported_at: Utc::now().to_rfc3339(),
    })
}

fn remap_agent_id(
    source_agent_id: Option<&str>,
    source_agent_names: &HashMap<String, String>,
    local_agents: &[AgentConnection],
) -> Option<String> {
    let src_name = source_agent_id.and_then(|id| source_agent_names.get(id));
    if let Some(name) = src_name {
        if let Some(matched) = local_agents
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case(name))
        {
            return Some(matched.id.clone());
        }
    }
    local_agents
        .iter()
        .find(|a| a.is_default)
        .or_else(|| local_agents.first())
        .map(|a| a.id.clone())
}

fn remap_agent_by_name(
    name: Option<&str>,
    local_agents: &[AgentConnection],
) -> Option<String> {
    if let Some(n) = name {
        if let Some(matched) = local_agents
            .iter()
            .find(|a| a.name.eq_ignore_ascii_case(n))
        {
            return Some(matched.id.clone());
        }
    }
    local_agents
        .iter()
        .find(|a| a.is_default)
        .or_else(|| local_agents.first())
        .map(|a| a.id.clone())
}

/// Non-destructively merge a `ProjectDbBundle` into `db` + `attachment_store`.
/// Preserves destination-only sessions, updates existing records when source is newer,
/// remaps agent connections by name, clears machine-local `acp_session_id` and `worktree_path`,
/// and sets `pending_context_mode = "recent"` on newly synced sessions that have messages.
pub async fn apply_project_db_bundle(
    db: &Db,
    attachment_store: &AttachmentStore,
    bundle: ProjectDbBundle,
    target_working_dir: &str,
) -> Result<BundleImportResponse, String> {
    if bundle.schema_version == 0 || bundle.schema_version > PROJECT_SYNC_SCHEMA_VERSION {
        return Err(format!(
            "Unsupported project sync bundle schemaVersion '{}' (supported: 1..={})",
            bundle.schema_version, PROJECT_SYNC_SCHEMA_VERSION
        ));
    }

    let mut stats = ProjectSyncDbApplyStats::default();
    let mut warnings = Vec::new();
    let resolved_working_dir = expand_tilde_path(target_working_dir)
        .to_string_lossy()
        .to_string();

    let local_agents = query_as::<_, AgentConnection>(
        "SELECT * FROM agent_connections ORDER BY is_default DESC, created_at ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let proj = &bundle.project;
    let mapped_project_agent = remap_agent_id(
        proj.default_agent_connection_id.as_deref(),
        &bundle.agent_names,
        &local_agents,
    );

    let existing_project = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(&proj.id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?;

    if let Some(existing) = existing_project {
        if proj.updated_at >= existing.updated_at {
            query(
                "UPDATE projects SET name = ?, description = ?, instructions = ?, working_dir = ?, \
                 default_agent_connection_id = ?, default_config_options = ?, permission_policy = ?, \
                 secrets_access_mode = ?, memory_provider = ?, memory_bank_id = ?, \
                 default_use_worktree = ?, worktree_base_branch = ?, updated_at = ? WHERE id = ?",
            )
            .bind(&proj.name)
            .bind(&proj.description)
            .bind(&proj.instructions)
            .bind(&resolved_working_dir)
            .bind(&mapped_project_agent)
            .bind(&proj.default_config_options)
            .bind(&proj.permission_policy)
            .bind(&proj.secrets_access_mode)
            .bind(&proj.memory_provider)
            .bind(&proj.memory_bank_id)
            .bind(proj.default_use_worktree)
            .bind(&proj.worktree_base_branch)
            .bind(proj.updated_at)
            .bind(&proj.id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        }
    } else {
        query(
            "INSERT INTO projects (id, name, description, instructions, working_dir, \
             default_agent_connection_id, default_config_options, permission_policy, \
             secrets_access_mode, memory_provider, memory_bank_id, enabled_mcp_server_ids, \
             default_use_worktree, worktree_base_branch, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)",
        )
        .bind(&proj.id)
        .bind(&proj.name)
        .bind(&proj.description)
        .bind(&proj.instructions)
        .bind(&resolved_working_dir)
        .bind(&mapped_project_agent)
        .bind(&proj.default_config_options)
        .bind(&proj.permission_policy)
        .bind(&proj.secrets_access_mode)
        .bind(&proj.memory_provider)
        .bind(&proj.memory_bank_id)
        .bind(proj.default_use_worktree)
        .bind(&proj.worktree_base_branch)
        .bind(proj.created_at)
        .bind(proj.updated_at)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
        stats.project_created = true;
    }

    // Track which sessions in the bundle have messages so we can set pending_context_mode = "recent"
    let sessions_with_messages: HashSet<&str> = bundle
        .messages
        .iter()
        .map(|m| m.session_id.as_str())
        .collect();

    // Upsert sessions non-destructively (preserving destination-only sessions)
    for s in &bundle.sessions {
        let mapped_agent = remap_agent_id(
            s.agent_connection_id.as_deref(),
            &bundle.agent_names,
            &local_agents,
        );
        let existing = query_as::<_, Session>("SELECT * FROM sessions WHERE id = ?")
            .bind(&s.id)
            .fetch_optional(db)
            .await
            .map_err(|e| e.to_string())?;

        if let Some(ex) = existing {
            if s.updated_at > ex.updated_at {
                // Keep existing acp_session_id if present on destination; only update title/timestamps
                query("UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?")
                    .bind(&s.title)
                    .bind(s.updated_at)
                    .bind(&s.id)
                    .execute(db)
                    .await
                    .map_err(|e| e.to_string())?;
                stats.sessions_updated += 1;
            }
        } else {
            let pending_mode: Option<&str> = if sessions_with_messages.contains(s.id.as_str()) {
                Some("recent")
            } else {
                None
            };
            query(
                "INSERT INTO sessions (id, project_id, title, agent_connection_id, acp_session_id, \
                 worktree_path, worktree_branch, parent_session_id, enabled_mcp_server_ids, \
                 pending_context_mode, pending_context_payload, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?, NULL, ?, ?)",
            )
            .bind(&s.id)
            .bind(&proj.id)
            .bind(&s.title)
            .bind(&mapped_agent)
            .bind(&s.parent_session_id)
            .bind(pending_mode)
            .bind(s.created_at)
            .bind(s.updated_at)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
            stats.sessions_inserted += 1;
        }
    }

    // Insert missing messages by ID
    for m in &bundle.messages {
        let res = query(
            "INSERT OR IGNORE INTO messages (id, session_id, role, content, attachments, created_at) \
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(&m.id)
        .bind(&m.session_id)
        .bind(&m.role)
        .bind(&m.content)
        .bind(&m.attachments)
        .bind(m.created_at)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
        if res.rows_affected() > 0 {
            stats.messages_inserted += 1;
        }
    }

    // Import attachment blobs & rows
    for att in &bundle.attachments {
        let bytes = match base64::engine::general_purpose::STANDARD.decode(&att.content_base64) {
            Ok(b) => b,
            Err(e) => {
                warnings.push(format!("Skipped attachment '{}': {}", att.record.id, e));
                continue;
            }
        };
        let stored = match attachment_store.store_bytes(
            &bytes,
            &att.record.mime_type,
            att.record.name.as_deref(),
            Some(att.record.kind.as_str()),
        ) {
            Ok(s) => s,
            Err(e) => {
                warnings.push(format!(
                    "Failed to store attachment '{}': {}",
                    att.record.id, e
                ));
                continue;
            }
        };
        let res = query(
            "INSERT OR IGNORE INTO attachments \
             (id, session_id, message_id, sha256, kind, mime_type, name, size, blob_rel_path, thumb_rel_path, width, height, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&att.record.id)
        .bind(&att.record.session_id)
        .bind(&att.record.message_id)
        .bind(&stored.sha256)
        .bind(&stored.kind)
        .bind(&stored.mime_type)
        .bind(&att.record.name)
        .bind(stored.size as i64)
        .bind(&stored.blob_rel_path)
        .bind(&stored.thumb_rel_path)
        .bind(stored.width.map(|w| w as i64))
        .bind(stored.height.map(|h| h as i64))
        .bind(&att.record.created_at)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
        if res.rows_affected() > 0 {
            stats.attachments_imported += 1;
        }
    }

    // Upsert project skills
    for sk in &bundle.skills {
        query(
            "INSERT INTO skills (id, project_id, name, content, created_at) \
             VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, content = excluded.content",
        )
        .bind(&sk.id)
        .bind(&proj.id)
        .bind(&sk.name)
        .bind(&sk.content)
        .bind(sk.created_at)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
        stats.skills_upserted += 1;
    }

    // Upsert tags (handling UNIQUE name COLLATE NOCASE cleanly by remapping tag_id if a tag with that name exists)
    let mut tag_id_map: HashMap<String, String> = HashMap::new();
    for tag in &bundle.tags {
        let existing_by_name: Option<String> =
            query_scalar("SELECT id FROM tags WHERE name = ? COLLATE NOCASE")
                .bind(&tag.name)
                .fetch_optional(db)
                .await
                .unwrap_or(None);

        let effective_id = if let Some(ex_id) = existing_by_name {
            ex_id
        } else {
            let _ = query(
                "INSERT OR IGNORE INTO tags (id, name, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(&tag.id)
            .bind(&tag.name)
            .bind(&tag.color)
            .bind(&tag.created_at)
            .bind(&tag.updated_at)
            .execute(db)
            .await;
            stats.tags_upserted += 1;
            tag.id.clone()
        };
        tag_id_map.insert(tag.id.clone(), effective_id);
    }

    for st in &bundle.session_tags {
        let mapped_tag_id = tag_id_map
            .get(&st.tag_id)
            .map(String::as_str)
            .unwrap_or(st.tag_id.as_str());
        let _ = query(
            "INSERT OR IGNORE INTO session_tags (session_id, tag_id, created_at) VALUES (?, ?, ?)",
        )
        .bind(&st.session_id)
        .bind(mapped_tag_id)
        .bind(&st.created_at)
        .execute(db)
        .await;
    }

    // Upsert project permission rules
    for rule in &bundle.permission_rules {
        let _ = query(
            "INSERT OR IGNORE INTO permission_rules (id, scope, project_id, tool_name, created_at) \
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&rule.id)
        .bind(&rule.scope)
        .bind(&proj.id)
        .bind(&rule.tool_name)
        .bind(rule.created_at)
        .execute(db)
        .await;
        stats.permission_rules_upserted += 1;
    }

    // Upsert project memories
    for mem in &bundle.memories {
        let _ = query(
            "INSERT INTO memories (id, scope, project_id, content, tags, source, pinned, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(id) DO UPDATE SET \
               content = CASE WHEN excluded.updated_at >= memories.updated_at THEN excluded.content ELSE memories.content END, \
               tags = CASE WHEN excluded.updated_at >= memories.updated_at THEN excluded.tags ELSE memories.tags END, \
               pinned = CASE WHEN excluded.updated_at >= memories.updated_at THEN excluded.pinned ELSE memories.pinned END, \
               updated_at = CASE WHEN excluded.updated_at >= memories.updated_at THEN excluded.updated_at ELSE memories.updated_at END",
        )
        .bind(&mem.id)
        .bind(&mem.scope)
        .bind(&proj.id)
        .bind(&mem.content)
        .bind(&mem.tags)
        .bind(&mem.source)
        .bind(mem.pinned)
        .bind(&mem.created_at)
        .bind(&mem.updated_at)
        .execute(db)
        .await;
        stats.memories_upserted += 1;
    }

    // Upsert task queue config
    if let Some(cfg) = &bundle.task_queue_config {
        let mapped_agent = remap_agent_by_name(cfg.default_agent_name.as_deref(), &local_agents);
        let _ = query(
            "INSERT INTO project_task_queue_configs \
             (project_id, max_concurrency, auto_start, default_agent_connection_id, default_team_preset_id, default_target_node_id, default_use_worktree, updated_at) \
             VALUES (?, ?, ?, ?, NULL, NULL, ?, ?) \
             ON CONFLICT(project_id) DO UPDATE SET \
               max_concurrency = excluded.max_concurrency, \
               auto_start = excluded.auto_start, \
               default_agent_connection_id = excluded.default_agent_connection_id, \
               default_use_worktree = excluded.default_use_worktree, \
               updated_at = excluded.updated_at",
        )
        .bind(&proj.id)
        .bind(cfg.max_concurrency)
        .bind(cfg.auto_start)
        .bind(&mapped_agent)
        .bind(cfg.default_use_worktree)
        .bind(&cfg.updated_at)
        .execute(db)
        .await;
    }

    // Upsert queued tasks
    for qt in &bundle.queued_tasks {
        let mapped_agent = remap_agent_by_name(qt.agent_name.as_deref(), &local_agents);
        let _ = query(
            "INSERT INTO queued_tasks \
             (id, project_id, title, description, prompt, status, priority, position, execution_mode, \
              agent_connection_id, config_options_json, use_worktree, session_id, source_provider, \
              source_issue_key, source_issue_url, source_issue_title, attempt_count, max_retries, \
              result_summary, error, diff_summary_json, pr_url, started_at, completed_at, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT(id) DO UPDATE SET \
               title = CASE WHEN excluded.updated_at >= queued_tasks.updated_at THEN excluded.title ELSE queued_tasks.title END, \
               description = CASE WHEN excluded.updated_at >= queued_tasks.updated_at THEN excluded.description ELSE queued_tasks.description END, \
               prompt = CASE WHEN excluded.updated_at >= queued_tasks.updated_at THEN excluded.prompt ELSE queued_tasks.prompt END, \
               status = CASE WHEN excluded.updated_at >= queued_tasks.updated_at THEN excluded.status ELSE queued_tasks.status END, \
               priority = CASE WHEN excluded.updated_at >= queued_tasks.updated_at THEN excluded.priority ELSE queued_tasks.priority END, \
               position = CASE WHEN excluded.updated_at >= queued_tasks.updated_at THEN excluded.position ELSE queued_tasks.position END, \
               result_summary = CASE WHEN excluded.updated_at >= queued_tasks.updated_at THEN excluded.result_summary ELSE queued_tasks.result_summary END, \
               updated_at = CASE WHEN excluded.updated_at >= queued_tasks.updated_at THEN excluded.updated_at ELSE queued_tasks.updated_at END",
        )
        .bind(&qt.id)
        .bind(&proj.id)
        .bind(&qt.title)
        .bind(&qt.description)
        .bind(&qt.prompt)
        .bind(&qt.status)
        .bind(qt.priority)
        .bind(qt.position)
        .bind(&qt.execution_mode)
        .bind(&mapped_agent)
        .bind(&qt.config_options_json)
        .bind(qt.use_worktree)
        .bind(&qt.session_id)
        .bind(&qt.source_provider)
        .bind(&qt.source_issue_key)
        .bind(&qt.source_issue_url)
        .bind(&qt.source_issue_title)
        .bind(qt.attempt_count)
        .bind(qt.max_retries)
        .bind(&qt.result_summary)
        .bind(&qt.error)
        .bind(&qt.diff_summary_json)
        .bind(&qt.pr_url)
        .bind(&qt.started_at)
        .bind(&qt.completed_at)
        .bind(&qt.created_at)
        .bind(&qt.updated_at)
        .execute(db)
        .await;
        stats.queued_tasks_upserted += 1;
    }

    Ok(BundleImportResponse { stats, warnings })
}

// ---------------------------------------------------------------------------
// Remote Worker HTTP / SSH Tunnel Transport Helpers
// ---------------------------------------------------------------------------

struct WorkerEndpoint {
    node: WorkerNode,
    base_url: String,
    token: Option<String>,
    device_id: Option<String>,
    tunnel_key: Option<String>,
}

async fn open_worker_endpoint(
    db: &Db,
    secret_store: &SecretStore,
    ssh_manager: &SshTunnelManager,
    node_id: &str,
) -> Result<WorkerEndpoint, String> {
    let node = get_worker_node(db, node_id).await?;
    if node.kind == WORKER_KIND_SSH_REMOTE {
        let cfg = crate::worker::SshWorkerConfig::from_json(&node.config_json)?;
        let stored_token = get_worker_node_token(db, secret_store, node_id).await?;
        let tunnel_key = format!("project-sync-{}-{}", node.id, Uuid::new_v4());
        let handle = ssh_manager
            .ensure_tunnel(&tunnel_key, &cfg, stored_token, node.device_id.clone())
            .await?;
        return Ok(WorkerEndpoint {
            node,
            base_url: handle.base_url.trim().trim_end_matches('/').to_string(),
            token: Some(handle.token),
            device_id: Some(handle.device_id),
            tunnel_key: Some(tunnel_key),
        });
    }

    if node.kind != WORKER_KIND_REMOTE_HELIX {
        return Err(format!(
            "Project sync is only supported for '{}' and '{}' worker nodes (node '{}' has kind '{}')",
            WORKER_KIND_REMOTE_HELIX, WORKER_KIND_SSH_REMOTE, node.name, node.kind
        ));
    }

    let token = get_worker_node_token(db, secret_store, node_id).await?;
    if token.as_deref().map(str::trim).unwrap_or("").is_empty() {
        return Err(format!(
            "Worker node '{}' has no auth token configured — pair it first before syncing projects.",
            node.name
        ));
    }
    let clean_base = node.url.trim().trim_end_matches('/').to_string();
    if clean_base.is_empty() {
        return Err(format!("Worker node '{}' has an empty URL", node.name));
    }

    Ok(WorkerEndpoint {
        device_id: node.device_id.clone(),
        node,
        base_url: clean_base,
        token,
        tunnel_key: None,
    })
}

async fn close_worker_endpoint(ssh_manager: &SshTunnelManager, ep: &WorkerEndpoint) {
    if let Some(ref key) = ep.tunnel_key {
        let _ = ssh_manager.close_tunnel(key).await;
    }
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))
}

async fn worker_get_json<R: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    ep: &WorkerEndpoint,
    path: &str,
) -> Result<R, String> {
    let url = format!("{}{}", ep.base_url, path);
    let mut req = client.get(&url);
    if let Some(tok) = ep.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("Authorization", format!("Bearer {}", tok));
    }
    if let Some(dev) = ep
        .device_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        req = req.header("X-Helix-Device-Id", dev);
    }
    let resp = req.send().await.map_err(|e| {
        format!(
            "Failed to connect to worker node '{}' at {}: {}",
            ep.node.name, url, e
        )
    })?;
    parse_worker_response(&ep.node.name, resp).await
}

async fn worker_post_json<T: Serialize, R: serde::de::DeserializeOwned>(
    client: &reqwest::Client,
    ep: &WorkerEndpoint,
    path: &str,
    payload: &T,
) -> Result<R, String> {
    let url = format!("{}{}", ep.base_url, path);
    let mut req = client.post(&url).json(payload);
    if let Some(tok) = ep.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        req = req.header("Authorization", format!("Bearer {}", tok));
    }
    if let Some(dev) = ep
        .device_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        req = req.header("X-Helix-Device-Id", dev);
    }
    let resp = req.send().await.map_err(|e| {
        format!(
            "Failed to connect to worker node '{}' at {}: {}",
            ep.node.name, url, e
        )
    })?;
    parse_worker_response(&ep.node.name, resp).await
}

async fn parse_worker_response<R: serde::de::DeserializeOwned>(
    node_name: &str,
    resp: reqwest::Response,
) -> Result<R, String> {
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
            "Worker node '{}' returned HTTP {}: {}",
            node_name, status, detail
        ));
    }
    resp.json::<R>()
        .await
        .map_err(|e| format!("Invalid response from worker '{}': {}", node_name, e))
}

fn emit_progress(
    sink: Option<&Arc<dyn EventSink>>,
    project_id: &str,
    node_id: &str,
    direction: ProjectSyncDirection,
    stage: &str,
    message: &str,
    files_completed: usize,
    files_total: usize,
    bytes_completed: u64,
    bytes_total: u64,
) {
    if let Some(s) = sink {
        s.emit(
            PROJECT_SYNC_PROGRESS_EVENT,
            json!({
                "projectId": project_id,
                "nodeId": node_id,
                "direction": direction,
                "stage": stage,
                "message": message,
                "filesCompleted": files_completed,
                "filesTotal": files_total,
                "bytesCompleted": bytes_completed,
                "bytesTotal": bytes_total,
            }),
        );
    }
}

async fn resolve_sync_paths(
    db: &Db,
    req: &ProjectSyncRequest,
) -> Result<(String, String), String> {
    let local_project = query_as::<_, Project>("SELECT * FROM projects WHERE id = ?")
        .bind(&req.project_id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?;

    let existing_mapping: Option<String> = query_scalar(
        "SELECT remote_working_dir FROM project_node_mappings WHERE project_id = ? AND node_id = ?",
    )
    .bind(&req.project_id)
    .bind(&req.node_id)
    .fetch_optional(db)
    .await
    .unwrap_or(None);

    let local_dir = req
        .local_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| local_project.as_ref().map(|p| p.working_dir.clone()))
        .ok_or_else(|| {
            "Local working directory is required when pulling a project that does not exist locally."
                .to_string()
        })?;

    let remote_dir = req
        .remote_working_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .or(existing_mapping)
        .or_else(|| {
            local_project
                .as_ref()
                .map(|p| suggest_remote_working_dir(&p.name))
        })
        .ok_or_else(|| "Remote working directory is required.".to_string())?;

    Ok((local_dir, remote_dir))
}

// ---------------------------------------------------------------------------
// Public Coordinator Operations
// ---------------------------------------------------------------------------

pub async fn list_remote_worker_projects(
    db: &Db,
    secret_store: &SecretStore,
    ssh_manager: &SshTunnelManager,
    node_id: &str,
) -> Result<Vec<RemoteProjectSummary>, String> {
    let ep = open_worker_endpoint(db, secret_store, ssh_manager, node_id).await?;
    let client = build_http_client()?;
    let res = worker_get_json(&client, &ep, "/api/worker/projects").await;
    close_worker_endpoint(ssh_manager, &ep).await;
    res
}

pub async fn browse_remote_worker_directory(
    db: &Db,
    secret_store: &SecretStore,
    ssh_manager: &SshTunnelManager,
    node_id: &str,
    path: Option<String>,
) -> Result<FilesystemListResponse, String> {
    let ep = open_worker_endpoint(db, secret_store, ssh_manager, node_id).await?;
    let client = build_http_client()?;
    let res = worker_post_json(
        &client,
        &ep,
        "/api/worker/projects/browse-dir",
        &BrowseDirRequest { path },
    )
    .await;
    close_worker_endpoint(ssh_manager, &ep).await;
    res
}

pub fn list_local_directories_for_worker(
    path: Option<&str>,
) -> Result<FilesystemListResponse, String> {
    list_filesystem_entries(path.map(ToOwned::to_owned), false, false)
}

pub async fn preview_project_sync(
    db: &Db,
    secret_store: &SecretStore,
    ssh_manager: &SshTunnelManager,
    req: ProjectSyncRequest,
) -> Result<ProjectSyncPreview, String> {
    let (local_dir, remote_dir) = resolve_sync_paths(db, &req).await?;
    let ep = open_worker_endpoint(db, secret_store, ssh_manager, &req.node_id).await?;
    let client = build_http_client()?;

    let res = async {
        let local_manifest = scan_project_file_manifest(&local_dir, &req.options)?;
        let remote_manifest: ProjectFileManifest = worker_post_json(
            &client,
            &ep,
            "/api/worker/projects/manifest",
            &ManifestRequest {
                working_dir: remote_dir.clone(),
                options: req.options.clone(),
            },
        )
        .await?;

        let (diff, db_summary) = match req.direction {
            ProjectSyncDirection::Push => {
                let d = compute_manifest_diff(
                    &local_manifest,
                    &remote_manifest,
                    req.options.delete_removed_files,
                );
                let mut summary = get_project_db_summary(db, &req.project_id)
                    .await?
                    .ok_or_else(|| format!("Local project '{}' not found", req.project_id))?;
                let remote_summary: Option<ProjectSyncDbSummary> = worker_post_json(
                    &client,
                    &ep,
                    "/api/worker/projects/db-summary",
                    &DbSummaryRequest {
                        project_id: req.project_id.clone(),
                    },
                )
                .await?;
                summary.project_exists_on_target = remote_summary.is_some();
                (d, summary)
            }
            ProjectSyncDirection::Pull => {
                let d = compute_manifest_diff(
                    &remote_manifest,
                    &local_manifest,
                    req.options.delete_removed_files,
                );
                let mut summary = worker_post_json::<_, Option<ProjectSyncDbSummary>>(
                    &client,
                    &ep,
                    "/api/worker/projects/db-summary",
                    &DbSummaryRequest {
                        project_id: req.project_id.clone(),
                    },
                )
                .await?
                .ok_or_else(|| {
                    format!(
                        "Project '{}' was not found on worker '{}'",
                        req.project_id, ep.node.name
                    )
                })?;
                let local_exists = get_project_db_summary(db, &req.project_id)
                    .await?
                    .is_some();
                summary.project_exists_on_target = local_exists;
                (d, summary)
            }
        };

        Ok(ProjectSyncPreview {
            direction: req.direction,
            node_id: ep.node.id.clone(),
            node_name: ep.node.name.clone(),
            project_id: req.project_id.clone(),
            local_working_dir: local_manifest.root_dir,
            remote_working_dir: remote_manifest.root_dir,
            files_to_add: diff.to_add,
            files_to_update: diff.to_update,
            files_to_delete: diff.to_delete,
            unchanged_file_count: diff.unchanged_count,
            transfer_bytes: diff.transfer_bytes,
            skipped_files: diff.skipped,
            db_summary,
        })
    }
    .await;

    close_worker_endpoint(ssh_manager, &ep).await;
    res
}

pub async fn push_project_to_worker(
    db: &Db,
    secret_store: &SecretStore,
    ssh_manager: &SshTunnelManager,
    attachment_store: &AttachmentStore,
    event_sink: Option<&Arc<dyn EventSink>>,
    mut req: ProjectSyncRequest,
) -> Result<ProjectSyncResult, String> {
    req.direction = ProjectSyncDirection::Push;
    let (local_dir, remote_dir) = resolve_sync_paths(db, &req).await?;
    let ep = open_worker_endpoint(db, secret_store, ssh_manager, &req.node_id).await?;
    let client = build_http_client()?;

    let res = async {
        emit_progress(
            event_sink,
            &req.project_id,
            &req.node_id,
            ProjectSyncDirection::Push,
            "scanning",
            "Scanning local and remote files...",
            0,
            0,
            0,
            0,
        );

        let local_manifest = scan_project_file_manifest(&local_dir, &req.options)?;
        let remote_manifest: ProjectFileManifest = worker_post_json(
            &client,
            &ep,
            "/api/worker/projects/manifest",
            &ManifestRequest {
                working_dir: remote_dir.clone(),
                options: req.options.clone(),
            },
        )
        .await?;

        let diff = compute_manifest_diff(
            &local_manifest,
            &remote_manifest,
            req.options.delete_removed_files,
        );
        let to_transfer: Vec<FileManifestEntry> = diff
            .to_add
            .into_iter()
            .chain(diff.to_update.into_iter())
            .collect();
        let files_total = to_transfer.len();
        let bytes_total = diff.transfer_bytes;
        let mut files_completed = 0usize;
        let mut bytes_completed = 0u64;

        let local_root = expand_tilde_path(&local_dir);
        let mut batch: Vec<FileBatchItem> = Vec::new();
        let mut batch_bytes = 0u64;

        for entry in &to_transfer {
            let rel = validate_relative_path(&entry.rel_path)?;
            let full = local_root.join(&rel);
            let bytes = std::fs::read(&full)
                .map_err(|e| format!("Failed to read local file '{}': {}", entry.rel_path, e))?;
            let size = bytes.len() as u64;

            if !batch.is_empty()
                && (batch.len() >= FILE_BATCH_MAX_COUNT
                    || batch_bytes.saturating_add(size) > FILE_BATCH_MAX_BYTES)
            {
                let resp: FileBatchUploadResponse = worker_post_json(
                    &client,
                    &ep,
                    "/api/worker/projects/files/upload",
                    &FileBatchUploadRequest {
                        working_dir: remote_dir.clone(),
                        files: std::mem::take(&mut batch),
                    },
                )
                .await?;
                files_completed += resp.written;
                bytes_completed = bytes_completed.saturating_add(resp.bytes_written);
                batch_bytes = 0;
                emit_progress(
                    event_sink,
                    &req.project_id,
                    &req.node_id,
                    ProjectSyncDirection::Push,
                    "transferring_files",
                    &format!("Uploaded {}/{} files...", files_completed, files_total),
                    files_completed,
                    files_total,
                    bytes_completed,
                    bytes_total,
                );
            }

            batch.push(FileBatchItem {
                rel_path: entry.rel_path.clone(),
                content_base64: base64::engine::general_purpose::STANDARD.encode(&bytes),
                is_executable: entry.is_executable,
            });
            batch_bytes = batch_bytes.saturating_add(size);
        }

        if !batch.is_empty() {
            let resp: FileBatchUploadResponse = worker_post_json(
                &client,
                &ep,
                "/api/worker/projects/files/upload",
                &FileBatchUploadRequest {
                    working_dir: remote_dir.clone(),
                    files: batch,
                },
            )
            .await?;
            files_completed += resp.written;
            bytes_completed = bytes_completed.saturating_add(resp.bytes_written);
            emit_progress(
                event_sink,
                &req.project_id,
                &req.node_id,
                ProjectSyncDirection::Push,
                "transferring_files",
                &format!("Uploaded {}/{} files...", files_completed, files_total),
                files_completed,
                files_total,
                bytes_completed,
                bytes_total,
            );
        }

        let mut files_deleted = 0usize;
        if req.options.delete_removed_files && !diff.to_delete.is_empty() {
            emit_progress(
                event_sink,
                &req.project_id,
                &req.node_id,
                ProjectSyncDirection::Push,
                "deleting_files",
                &format!("Removing {} extra remote files...", diff.to_delete.len()),
                files_completed,
                files_total,
                bytes_completed,
                bytes_total,
            );
            let del_resp: FileDeleteResponse = worker_post_json(
                &client,
                &ep,
                "/api/worker/projects/files/delete",
                &FileDeleteRequest {
                    working_dir: remote_dir.clone(),
                    rel_paths: diff.to_delete,
                },
            )
            .await?;
            files_deleted = del_resp.deleted;
        }

        emit_progress(
            event_sink,
            &req.project_id,
            &req.node_id,
            ProjectSyncDirection::Push,
            "syncing_db",
            "Syncing sessions, messages, and project metadata...",
            files_completed,
            files_total,
            bytes_completed,
            bytes_total,
        );

        let bundle = export_project_db_bundle(db, attachment_store, &req.project_id).await?;
        let import_resp: BundleImportResponse = worker_post_json(
            &client,
            &ep,
            "/api/worker/projects/bundle/import",
            &BundleImportRequest {
                bundle,
                target_working_dir: remote_dir.clone(),
            },
        )
        .await?;

        // Save/update ProjectNodeMapping for future Push/Pull syncs
        let _ = upsert_project_node_mapping(
            db,
            UpsertProjectNodeMappingInput {
                project_id: req.project_id.clone(),
                node_id: req.node_id.clone(),
                remote_working_dir: remote_dir.clone(),
                sync_strategy: SYNC_STRATEGY_NONE.to_string(),
                remote_agent_connection_id: None,
            },
        )
        .await;

        emit_progress(
            event_sink,
            &req.project_id,
            &req.node_id,
            ProjectSyncDirection::Push,
            "completed",
            "Push completed",
            files_completed,
            files_total,
            bytes_completed,
            bytes_total,
        );

        Ok(ProjectSyncResult {
            ok: true,
            direction: ProjectSyncDirection::Push,
            node_id: ep.node.id.clone(),
            node_name: ep.node.name.clone(),
            project_id: req.project_id.clone(),
            local_working_dir: local_manifest.root_dir,
            remote_working_dir: remote_manifest.root_dir,
            files_transferred: files_completed,
            bytes_transferred: bytes_completed,
            files_deleted,
            skipped_files: diff.skipped,
            db_applied: import_resp.stats,
            warnings: import_resp.warnings,
            synced_at: Utc::now().to_rfc3339(),
        })
    }
    .await;

    close_worker_endpoint(ssh_manager, &ep).await;
    res
}

pub async fn pull_project_from_worker(
    db: &Db,
    secret_store: &SecretStore,
    ssh_manager: &SshTunnelManager,
    attachment_store: &AttachmentStore,
    event_sink: Option<&Arc<dyn EventSink>>,
    mut req: ProjectSyncRequest,
) -> Result<ProjectSyncResult, String> {
    req.direction = ProjectSyncDirection::Pull;
    let (local_dir, remote_dir) = resolve_sync_paths(db, &req).await?;
    let ep = open_worker_endpoint(db, secret_store, ssh_manager, &req.node_id).await?;
    let client = build_http_client()?;

    let res = async {
        emit_progress(
            event_sink,
            &req.project_id,
            &req.node_id,
            ProjectSyncDirection::Pull,
            "scanning",
            "Scanning remote and local files...",
            0,
            0,
            0,
            0,
        );

        let local_manifest = scan_project_file_manifest(&local_dir, &req.options)?;
        let remote_manifest: ProjectFileManifest = worker_post_json(
            &client,
            &ep,
            "/api/worker/projects/manifest",
            &ManifestRequest {
                working_dir: remote_dir.clone(),
                options: req.options.clone(),
            },
        )
        .await?;

        let diff = compute_manifest_diff(
            &remote_manifest,
            &local_manifest,
            req.options.delete_removed_files,
        );
        let to_transfer: Vec<FileManifestEntry> = diff
            .to_add
            .into_iter()
            .chain(diff.to_update.into_iter())
            .collect();
        let files_total = to_transfer.len();
        let bytes_total = diff.transfer_bytes;
        let mut files_completed = 0usize;
        let mut bytes_completed = 0u64;

        let mut req_paths: Vec<String> = Vec::new();
        let mut batch_est_bytes = 0u64;

        for entry in &to_transfer {
            if !req_paths.is_empty()
                && (req_paths.len() >= FILE_BATCH_MAX_COUNT
                    || batch_est_bytes.saturating_add(entry.size) > FILE_BATCH_MAX_BYTES)
            {
                let dl: FileBatchDownloadResponse = worker_post_json(
                    &client,
                    &ep,
                    "/api/worker/projects/files/download",
                    &FileBatchDownloadRequest {
                        working_dir: remote_dir.clone(),
                        rel_paths: std::mem::take(&mut req_paths),
                    },
                )
                .await?;
                let written = write_file_batch_to_dir(&local_dir, &dl.files)?;
                files_completed += written.written;
                bytes_completed = bytes_completed.saturating_add(written.bytes_written);
                batch_est_bytes = 0;
                emit_progress(
                    event_sink,
                    &req.project_id,
                    &req.node_id,
                    ProjectSyncDirection::Pull,
                    "transferring_files",
                    &format!("Downloaded {}/{} files...", files_completed, files_total),
                    files_completed,
                    files_total,
                    bytes_completed,
                    bytes_total,
                );
            }
            req_paths.push(entry.rel_path.clone());
            batch_est_bytes = batch_est_bytes.saturating_add(entry.size);
        }

        if !req_paths.is_empty() {
            let dl: FileBatchDownloadResponse = worker_post_json(
                &client,
                &ep,
                "/api/worker/projects/files/download",
                &FileBatchDownloadRequest {
                    working_dir: remote_dir.clone(),
                    rel_paths: req_paths,
                },
            )
            .await?;
            let written = write_file_batch_to_dir(&local_dir, &dl.files)?;
            files_completed += written.written;
            bytes_completed = bytes_completed.saturating_add(written.bytes_written);
            emit_progress(
                event_sink,
                &req.project_id,
                &req.node_id,
                ProjectSyncDirection::Pull,
                "transferring_files",
                &format!("Downloaded {}/{} files...", files_completed, files_total),
                files_completed,
                files_total,
                bytes_completed,
                bytes_total,
            );
        }

        let mut files_deleted = 0usize;
        if req.options.delete_removed_files && !diff.to_delete.is_empty() {
            emit_progress(
                event_sink,
                &req.project_id,
                &req.node_id,
                ProjectSyncDirection::Pull,
                "deleting_files",
                &format!("Removing {} extra local files...", diff.to_delete.len()),
                files_completed,
                files_total,
                bytes_completed,
                bytes_total,
            );
            let del_resp = delete_files_from_dir(&local_dir, &diff.to_delete)?;
            files_deleted = del_resp.deleted;
        }

        emit_progress(
            event_sink,
            &req.project_id,
            &req.node_id,
            ProjectSyncDirection::Pull,
            "syncing_db",
            "Importing sessions, messages, and project metadata...",
            files_completed,
            files_total,
            bytes_completed,
            bytes_total,
        );

        let bundle: ProjectDbBundle = worker_post_json(
            &client,
            &ep,
            "/api/worker/projects/bundle/export",
            &BundleExportRequest {
                project_id: req.project_id.clone(),
            },
        )
        .await?;

        let import_resp = apply_project_db_bundle(db, attachment_store, bundle, &local_dir).await?;

        // Save/update ProjectNodeMapping for future Push/Pull syncs
        let _ = upsert_project_node_mapping(
            db,
            UpsertProjectNodeMappingInput {
                project_id: req.project_id.clone(),
                node_id: req.node_id.clone(),
                remote_working_dir: remote_dir.clone(),
                sync_strategy: SYNC_STRATEGY_NONE.to_string(),
                remote_agent_connection_id: None,
            },
        )
        .await;

        emit_progress(
            event_sink,
            &req.project_id,
            &req.node_id,
            ProjectSyncDirection::Pull,
            "completed",
            "Pull completed",
            files_completed,
            files_total,
            bytes_completed,
            bytes_total,
        );

        Ok(ProjectSyncResult {
            ok: true,
            direction: ProjectSyncDirection::Pull,
            node_id: ep.node.id.clone(),
            node_name: ep.node.name.clone(),
            project_id: req.project_id.clone(),
            local_working_dir: expand_tilde_path(&local_dir).to_string_lossy().to_string(),
            remote_working_dir: remote_manifest.root_dir,
            files_transferred: files_completed,
            bytes_transferred: bytes_completed,
            files_deleted,
            skipped_files: diff.skipped,
            db_applied: import_resp.stats,
            warnings: import_resp.warnings,
            synced_at: Utc::now().to_rfc3339(),
        })
    }
    .await;

    close_worker_endpoint(ssh_manager, &ep).await;
    res
}
