use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration as StdDuration;

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{query, query_as, query_scalar};

use crate::attachments::{
    cleanup_attachments_protected_with_grace, delete_attachments_for_sessions,
    get_storage_stats as get_attachment_storage_stats, preview_cleanup_attachments_with_grace,
    AttachmentStorageStats, SWEEP_GRACE_SECONDS,
};
use crate::db::{
    main_db_file_path, sqlite_page_stats, wal_checkpoint_and_vacuum, Db,
};
use crate::service::{
    get_app_setting, set_app_setting, AcpSessionManager, FileChangeEntry, PersistedToolCall,
};

/// Maximum UTF-8 byte length for a single file's raw diff in a persisted `changes` message (64 KB).
pub const MAX_SINGLE_FILE_DIFF_BYTES: usize = 64 * 1024;

/// Maximum serialized JSON byte length for a persisted `changes` snapshot message (256 KB).
pub const MAX_CHANGES_SNAPSHOT_BYTES: usize = 256 * 1024;

/// Maximum serialized JSON byte length for a persisted `tool` call message (32 KB).
pub const MAX_PERSISTED_TOOL_PAYLOAD_BYTES: usize = 32 * 1024;

/// Default retention window (in days) for background auto-retention.
pub const DEFAULT_RETENTION_DAYS: u32 = 30;

/// Minimum interval between automatic background retention runs (24 hours).
pub const AUTO_RETENTION_THROTTLE_HOURS: i64 = 24;

/// Freelist threshold (10 MB) above which background auto-retention runs `VACUUM`.
pub const AUTO_RETENTION_VACUUM_FREELIST_THRESHOLD_BYTES: u64 = 10 * 1024 * 1024;

pub const APP_SETTING_STORAGE_RETENTION_CONFIG: &str = "storage_auto_retention_config";
pub const APP_SETTING_STORAGE_LAST_RETENTION_RUN: &str = "storage_auto_retention_last_run";

const DIFF_TRUNCATED_SUFFIX: &str = "\n... [diff truncated]";
const TOOL_TRUNCATED_SUFFIX: &str = "\n... [truncated]";

const LOCKFILE_NAMES: &[&str] = &[
    "cargo.lock",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "poetry.lock",
    "pipfile.lock",
    "composer.lock",
    "gemfile.lock",
    "flake.lock",
    "go.sum",
    "uv.lock",
    "pdm.lock",
    "npm-shrinkwrap.json",
    "shrinkwrap.json",
    "podfile.lock",
    "packages.lock.json",
    "mix.lock",
    "pubspec.lock",
    "gradle.lockfile",
];

const GENERATED_FILE_SUFFIXES: &[&str] = &[".min.js", ".min.css", ".js.map", ".css.map"];

// ---------------------------------------------------------------------------
// Public Models
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MessageCategoryStat {
    pub row_count: u64,
    pub total_bytes: u64,
    pub pruned_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StorageBreakdown {
    pub tool: MessageCategoryStat,
    pub changes: MessageCategoryStat,
    pub chat: MessageCategoryStat,
    pub inline_attachments: u64,
    pub inline_attachment_rows: u64,
    pub other: MessageCategoryStat,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StorageStats {
    pub db_path: String,
    pub db_bytes: u64,
    pub wal_bytes: u64,
    pub shm_bytes: u64,
    pub total_db_bytes: u64,
    pub page_size: u64,
    pub page_count: u64,
    pub freelist_count: u64,
    pub freelist_reclaimable_bytes: u64,
    pub total_sessions: u64,
    pub total_messages: u64,
    pub breakdown: StorageBreakdown,
    pub attachments: AttachmentStorageStats,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum StorageCleanupOperation {
    PruneToolPayloads,
    PruneDiffPayloads,
    CleanAttachments,
    DeleteOldSessions,
    CompactDatabase,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCleanupRequest {
    pub operation: StorageCleanupOperation,
    #[serde(default)]
    pub older_than_days: Option<u32>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCleanupPreview {
    pub operation: StorageCleanupOperation,
    pub affected_sessions: u64,
    pub affected_messages: u64,
    pub affected_attachment_rows: u64,
    pub affected_attachment_files: u64,
    pub skipped_active_sessions: u64,
    pub estimated_reclaimable_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCleanupResult {
    pub operation: StorageCleanupOperation,
    pub affected_sessions: u64,
    pub affected_messages: u64,
    pub affected_attachment_rows: u64,
    pub affected_attachment_files: u64,
    pub skipped_active_sessions: u64,
    pub reclaimed_bytes: u64,
    pub compacted: bool,
    pub db_bytes_before: u64,
    pub db_bytes_after: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AutoRetentionConfig {
    pub enabled: bool,
    pub retention_days: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<String>,
}

impl Default for AutoRetentionConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            retention_days: DEFAULT_RETENTION_DAYS,
            last_run_at: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AutoRetentionRunResult {
    pub ran: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<String>,
    pub pruned_tool_messages: u64,
    pub pruned_diff_messages: u64,
    pub cleaned_attachment_rows: u64,
    pub cleaned_attachment_files: u64,
    pub reclaimed_bytes: u64,
    pub vacuumed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ran_at: Option<String>,
}

// ---------------------------------------------------------------------------
// UTF-8 Safe Truncation & Preventive Size Caps
// ---------------------------------------------------------------------------

/// Truncates `s` to at most `max_bytes` UTF-8 bytes, appending `suffix` when truncated.
/// Never splits a multi-byte UTF-8 character.
pub fn truncate_utf8_bytes(s: &str, max_bytes: usize, suffix: &str) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    if max_bytes == 0 {
        return String::new();
    }
    if max_bytes <= suffix.len() {
        let mut idx = max_bytes;
        while idx > 0 && !s.is_char_boundary(idx) {
            idx -= 1;
        }
        return s[..idx].to_string();
    }
    let mut target = max_bytes - suffix.len();
    while target > 0 && !s.is_char_boundary(target) {
        target -= 1;
    }
    let mut out = String::with_capacity(target + suffix.len());
    out.push_str(&s[..target]);
    out.push_str(suffix);
    out
}

/// Returns `true` if `path` refers to a known lockfile or minified/generated asset whose raw diff
/// should be omitted while preserving path and `+/-` stats.
pub fn is_lockfile_or_generated_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    let file_name = normalized
        .rsplit('/')
        .next()
        .unwrap_or(&normalized)
        .trim()
        .to_ascii_lowercase();
    if file_name.is_empty() {
        return false;
    }
    if LOCKFILE_NAMES.contains(&file_name.as_str()) {
        return true;
    }
    GENERATED_FILE_SUFFIXES
        .iter()
        .any(|suffix| file_name.ends_with(suffix))
}

/// Applies preventive size caps to `FileChangeEntry` items before persisting a `role='changes'`
/// message:
/// - Omits raw diffs for lockfiles/generated files (keeping path & `+/-` counts).
/// - Truncates individual file diffs exceeding 64 KB (UTF-8 safe).
/// - Caps the total serialized snapshot at 256 KB while preserving all file metadata.
pub fn cap_file_change_entries(mut entries: Vec<FileChangeEntry>) -> Vec<FileChangeEntry> {
    for entry in &mut entries {
        if is_lockfile_or_generated_path(&entry.path) {
            entry.diff.clear();
            entry.diff_omitted_reason = Some("lockfile".to_string());
        } else if entry.diff.len() > MAX_SINGLE_FILE_DIFF_BYTES {
            entry.diff =
                truncate_utf8_bytes(&entry.diff, MAX_SINGLE_FILE_DIFF_BYTES, DIFF_TRUNCATED_SUFFIX);
            entry.diff_omitted_reason = Some("truncated".to_string());
        }
    }

    let serialized_len = serde_json::to_string(&entries)
        .map(|s| s.len())
        .unwrap_or(0);
    if serialized_len <= MAX_CHANGES_SNAPSHOT_BYTES {
        return entries;
    }

    // Iteratively shrink the largest non-empty diff until the serialized JSON fits within 256 KB.
    loop {
        let current_len = serde_json::to_string(&entries)
            .map(|s| s.len())
            .unwrap_or(0);
        if current_len <= MAX_CHANGES_SNAPSHOT_BYTES {
            break;
        }
        let excess = current_len - MAX_CHANGES_SNAPSHOT_BYTES;
        let largest_idx = entries
            .iter()
            .enumerate()
            .filter(|(_, e)| !e.diff.is_empty())
            .max_by_key(|(_, e)| e.diff.len())
            .map(|(i, _)| i);

        let Some(idx) = largest_idx else {
            break;
        };

        let diff_len = entries[idx].diff.len();
        entries[idx].diff_omitted_reason = Some("truncated".to_string());
        if diff_len <= excess + DIFF_TRUNCATED_SUFFIX.len() + 32 {
            entries[idx].diff.clear();
        } else {
            // Shrink by at least `excess` (or half the diff) so we converge rapidly even with JSON escaping.
            let target = diff_len
                .saturating_sub(excess)
                .min(diff_len / 2);
            if target <= DIFF_TRUNCATED_SUFFIX.len() {
                entries[idx].diff.clear();
            } else {
                entries[idx].diff =
                    truncate_utf8_bytes(&entries[idx].diff, target, DIFF_TRUNCATED_SUFFIX);
            }
        }
    }

    entries
}

/// Applies the 32 KB preventive size cap to a persisted `role='tool'` call payload (UTF-8 safe).
/// Live streaming UI events are unaffected because capping happens only at persistence time.
pub fn cap_persisted_tool_call(tc: &PersistedToolCall) -> PersistedToolCall {
    let mut capped = tc.clone();
    let current_len = serde_json::to_string(&capped)
        .map(|s| s.len())
        .unwrap_or(0);
    if current_len <= MAX_PERSISTED_TOOL_PAYLOAD_BYTES {
        return capped;
    }

    // 1. Shrink `output` first (most common large payload).
    shrink_optional_field(
        &mut capped,
        |c| &mut c.output,
        MAX_PERSISTED_TOOL_PAYLOAD_BYTES,
    );

    // 2. If still over budget, shrink `command`.
    shrink_optional_field(
        &mut capped,
        |c| &mut c.command,
        MAX_PERSISTED_TOOL_PAYLOAD_BYTES,
    );

    // 3. If still over budget, shrink `title`.
    loop {
        let len = serde_json::to_string(&capped)
            .map(|s| s.len())
            .unwrap_or(0);
        if len <= MAX_PERSISTED_TOOL_PAYLOAD_BYTES || capped.title.len() <= 64 {
            break;
        }
        let excess = len - MAX_PERSISTED_TOOL_PAYLOAD_BYTES;
        let next_len = capped
            .title
            .len()
            .saturating_sub(excess)
            .min(capped.title.len() / 2)
            .max(64);
        capped.title = truncate_utf8_bytes(&capped.title, next_len, TOOL_TRUNCATED_SUFFIX);
    }

    capped
}

fn shrink_optional_field<F>(tc: &mut PersistedToolCall, get_field: F, max_total_bytes: usize)
where
    F: Fn(&mut PersistedToolCall) -> &mut Option<String>,
{
    loop {
        let len = serde_json::to_string(&tc).map(|s| s.len()).unwrap_or(0);
        if len <= max_total_bytes {
            break;
        }
        let excess = len - max_total_bytes;
        let field = get_field(tc);
        let Some(current) = field.as_deref() else {
            break;
        };
        if current.is_empty() {
            *field = None;
            break;
        }
        let cur_len = current.len();
        if cur_len <= excess + TOOL_TRUNCATED_SUFFIX.len() + 16 {
            *field = Some(TOOL_TRUNCATED_SUFFIX.trim_start().to_string());
            // Check if even the marker is too big; if so, clear the field completely.
            let after_len = serde_json::to_string(&tc).map(|s| s.len()).unwrap_or(0);
            if after_len > max_total_bytes {
                *get_field(tc) = None;
            }
            break;
        }
        let target = cur_len.saturating_sub(excess).min(cur_len / 2);
        if target <= TOOL_TRUNCATED_SUFFIX.len() {
            *field = None;
            break;
        }
        let truncated = truncate_utf8_bytes(current, target, TOOL_TRUNCATED_SUFFIX);
        *field = Some(truncated);
    }
}

// ---------------------------------------------------------------------------
// Payload Pruning Transformations
// ---------------------------------------------------------------------------

/// Prunes heavy fields from a persisted `role='tool'` JSON payload while preserving lightweight
/// metadata (`toolCallId`, `title`, `name`, `kind`, `status`, `locations`) and setting
/// `"pruned": true`. Returns `None` if already pruned or not a JSON object.
pub fn prune_tool_payload_json(content: &str) -> Option<String> {
    let val: Value = serde_json::from_str(content).ok()?;
    let obj = val.as_object()?;

    let already_pruned = obj.get("pruned").and_then(|v| v.as_bool()) == Some(true);
    let has_heavy_fields = ["output", "command", "rawInput", "rawOutput", "content"]
        .iter()
        .any(|k| {
            obj.get(*k)
                .map(|v| match v {
                    Value::Null => false,
                    Value::String(s) => !s.is_empty(),
                    Value::Array(a) => !a.is_empty(),
                    Value::Object(m) => !m.is_empty(),
                    _ => true,
                })
                .unwrap_or(false)
        });

    if already_pruned && !has_heavy_fields {
        return None;
    }

    let mut pruned = serde_json::Map::new();
    for key in ["toolCallId", "title", "name", "kind", "status", "locations"] {
        if let Some(v) = obj.get(key) {
            if !v.is_null() {
                pruned.insert(key.to_string(), v.clone());
            }
        }
    }
    pruned.insert("pruned".to_string(), Value::Bool(true));

    serde_json::to_string(&Value::Object(pruned)).ok()
}

/// Prunes raw diff text from a persisted `role='changes'` JSON payload while preserving file paths
/// and `+/-` counts (`added`/`removed` or `additions`/`deletions`), setting `"pruned": true` and
/// `"diffOmittedReason": "pruned"` (preserving `"lockfile"` if already omitted as a lockfile).
/// Returns `None` if already pruned or not valid changes JSON.
pub fn prune_changes_payload_json(content: &str) -> Option<String> {
    let mut val: Value = serde_json::from_str(content).ok()?;
    match &mut val {
        Value::Array(entries) => {
            let mut changed = false;
            for entry in entries.iter_mut() {
                if let Some(obj) = entry.as_object_mut() {
                    if prune_single_change_object(obj) {
                        changed = true;
                    }
                }
            }
            if !changed {
                return None;
            }
            serde_json::to_string(&val).ok()
        }
        Value::Object(obj) => {
            let mut changed = false;
            if let Some(Value::Array(files)) = obj.get_mut("files") {
                for entry in files.iter_mut() {
                    if let Some(fobj) = entry.as_object_mut() {
                        if prune_single_change_object(fobj) {
                            changed = true;
                        }
                    }
                }
            }
            if let Some(diff_val) = obj.get_mut("diff") {
                if !diff_val.as_str().map(|s| s.is_empty()).unwrap_or(false) {
                    *diff_val = Value::String(String::new());
                    changed = true;
                }
            }
            if obj.get("pruned").and_then(|v| v.as_bool()) != Some(true) {
                obj.insert("pruned".to_string(), Value::Bool(true));
                changed = true;
            }
            if !changed {
                return None;
            }
            serde_json::to_string(&val).ok()
        }
        _ => None,
    }
}

fn prune_single_change_object(obj: &mut serde_json::Map<String, Value>) -> bool {
    let mut changed = false;
    let had_diff = obj
        .get("diff")
        .and_then(|v| v.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if had_diff {
        obj.insert("diff".to_string(), Value::String(String::new()));
        changed = true;
    }
    if obj.get("pruned").and_then(|v| v.as_bool()) != Some(true) {
        obj.insert("pruned".to_string(), Value::Bool(true));
        changed = true;
    }
    let existing_reason = obj
        .get("diffOmittedReason")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if existing_reason.is_empty() || (had_diff && existing_reason == "truncated") {
        obj.insert(
            "diffOmittedReason".to_string(),
            Value::String("pruned".to_string()),
        );
        changed = true;
    }
    changed
}

// ---------------------------------------------------------------------------
// Active Session Protection
// ---------------------------------------------------------------------------

/// Collects all session IDs that must be protected from cleanup or deletion:
/// - Sessions with active/cached ACP clients
/// - Sessions with active prompt turns
/// - Sessions with pending permission requests (and their parents)
/// - Sessions bound to active teamwork runs or worker tasks
/// - Ancestor parent sessions of any protected child session
pub async fn collect_protected_session_ids(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<HashSet<String>, String> {
    let mut protected = HashSet::<String>::new();

    // 1. Active/cached ACP client sessions.
    {
        let sessions = acp_manager.sessions.lock().await;
        protected.extend(sessions.keys().cloned());
    }

    // 2. Active prompt turns.
    if let Ok(turns) = acp_manager.active_turns.lock() {
        protected.extend(turns.keys().cloned());
    }

    // 3. Pending permissions (both session and parent).
    {
        let perms = acp_manager.pending_permissions.lock().await;
        for p in perms.values() {
            if !p.session_id.is_empty() {
                protected.insert(p.session_id.clone());
            }
            if let Some(parent_id) = p
                .event_payload
                .get("parentSessionId")
                .and_then(|v| v.as_str())
            {
                if !parent_id.is_empty() {
                    protected.insert(parent_id.to_string());
                }
            }
        }
    }

    // 4. In-memory teamwork session bindings.
    {
        let bindings = acp_manager.teamwork_session_bindings.lock().await;
        protected.extend(bindings.keys().cloned());
    }

    // 5. DB active teamwork run sessions.
    let active_run_sessions: Vec<String> = query_scalar(
        "SELECT DISTINCT session_id FROM teamwork_runs
         WHERE status IN ('planning', 'running', 'synthesizing', 'paused')",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    protected.extend(active_run_sessions);

    // 6. DB active teamwork worker sessions.
    let active_worker_sessions: Vec<String> = query_scalar(
        "SELECT DISTINCT t.worker_session_id
         FROM teamwork_tasks t
         INNER JOIN teamwork_runs r ON r.id = t.run_id
         WHERE t.worker_session_id IS NOT NULL
           AND r.status IN ('planning', 'running', 'synthesizing', 'paused')",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    protected.extend(active_worker_sessions);

    // 7. Protect ancestor parent sessions so deleting a parent cannot cascade-delete an active child.
    let mut frontier: Vec<String> = protected.iter().cloned().collect();
    while let Some(sid) = frontier.pop() {
        let parent: Option<(Option<String>,)> =
            query_as("SELECT parent_session_id FROM sessions WHERE id = ?")
                .bind(&sid)
                .fetch_optional(db)
                .await
                .map_err(|e| e.to_string())?;
        if let Some((Some(parent_id),)) = parent {
            if !parent_id.is_empty() && protected.insert(parent_id.clone()) {
                frontier.push(parent_id);
            }
        }
    }

    Ok(protected)
}

// ---------------------------------------------------------------------------
// Storage Statistics
// ---------------------------------------------------------------------------

fn file_size_or_zero(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

async fn measure_db_disk_bytes(db: &Db) -> Result<(String, u64, u64, u64, u64, u64, u64), String> {
    let page_stats = sqlite_page_stats(db).await.map_err(|e| e.to_string())?;
    let db_file = main_db_file_path(db).await.map_err(|e| e.to_string())?;

    let (db_path, db_bytes, wal_bytes, shm_bytes) = match db_file {
        Some(path_str) => {
            let main_size = file_size_or_zero(Path::new(&path_str));
            let wal_size = file_size_or_zero(Path::new(&format!("{}-wal", path_str)));
            let shm_size = file_size_or_zero(Path::new(&format!("{}-shm", path_str)));
            (path_str, main_size, wal_size, shm_size)
        }
        None => {
            let mem_bytes = page_stats.page_count.saturating_mul(page_stats.page_size);
            (":memory:".to_string(), mem_bytes, 0, 0)
        }
    };

    Ok((
        db_path,
        db_bytes,
        wal_bytes,
        shm_bytes,
        page_stats.page_size,
        page_stats.page_count,
        page_stats.freelist_count,
    ))
}

pub async fn get_storage_stats(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<StorageStats, String> {
    let (db_path, db_bytes, wal_bytes, shm_bytes, page_size, page_count, freelist_count) =
        measure_db_disk_bytes(db).await?;
    let total_db_bytes = db_bytes
        .saturating_add(wal_bytes)
        .saturating_add(shm_bytes);
    let freelist_reclaimable_bytes = freelist_count.saturating_mul(page_size);

    let (total_sessions,): (i64,) = query_as("SELECT COUNT(*) FROM sessions")
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;
    let (total_messages,): (i64,) = query_as("SELECT COUNT(*) FROM messages")
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;

    let role_rows: Vec<(String, i64, i64, i64)> = query_as(
        "SELECT
            role,
            COUNT(*) AS cnt,
            COALESCE(SUM(LENGTH(CAST(content AS BLOB))), 0) AS bytes,
            COALESCE(SUM(CASE WHEN content LIKE '%\"pruned\":true%' OR content LIKE '%\"pruned\": true%' THEN 1 ELSE 0 END), 0) AS pruned_cnt
         FROM messages
         GROUP BY role",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    let mut breakdown = StorageBreakdown::default();
    for (role, cnt, bytes, pruned_cnt) in role_rows {
        let cnt = cnt.max(0) as u64;
        let bytes = bytes.max(0) as u64;
        let pruned_cnt = pruned_cnt.max(0) as u64;
        match role.as_str() {
            "tool" => {
                breakdown.tool.row_count += cnt;
                breakdown.tool.total_bytes += bytes;
                breakdown.tool.pruned_count += pruned_cnt;
            }
            "changes" => {
                breakdown.changes.row_count += cnt;
                breakdown.changes.total_bytes += bytes;
                breakdown.changes.pruned_count += pruned_cnt;
            }
            "user" | "assistant" | "system" => {
                breakdown.chat.row_count += cnt;
                breakdown.chat.total_bytes += bytes;
                breakdown.chat.pruned_count += pruned_cnt;
            }
            _ => {
                breakdown.other.row_count += cnt;
                breakdown.other.total_bytes += bytes;
                breakdown.other.pruned_count += pruned_cnt;
            }
        }
    }

    let (inline_att_rows, inline_att_bytes): (i64, i64) = query_as(
        "SELECT COUNT(*), COALESCE(SUM(LENGTH(CAST(attachments AS BLOB))), 0)
         FROM messages
         WHERE attachments IS NOT NULL AND attachments != '' AND attachments != '[]'",
    )
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())?;
    breakdown.inline_attachment_rows = inline_att_rows.max(0) as u64;
    breakdown.inline_attachments = inline_att_bytes.max(0) as u64;

    let attachments = get_attachment_storage_stats(db, &acp_manager.attachment_store).await?;
    let total_bytes = total_db_bytes
        .saturating_add(attachments.total_blob_bytes)
        .saturating_add(attachments.total_thumb_bytes);

    Ok(StorageStats {
        db_path,
        db_bytes,
        wal_bytes,
        shm_bytes,
        total_db_bytes,
        page_size,
        page_count,
        freelist_count,
        freelist_reclaimable_bytes,
        total_sessions: total_sessions.max(0) as u64,
        total_messages: total_messages.max(0) as u64,
        breakdown,
        attachments,
        total_bytes,
    })
}

// ---------------------------------------------------------------------------
// Cleanup Preview & Execution (All 5 Operations)
// ---------------------------------------------------------------------------

pub async fn preview_cleanup(
    db: &Db,
    acp_manager: &AcpSessionManager,
    req: &StorageCleanupRequest,
) -> Result<StorageCleanupPreview, String> {
    preview_cleanup_with_grace(
        db,
        acp_manager,
        req,
        StdDuration::from_secs(SWEEP_GRACE_SECONDS),
    )
    .await
}

pub async fn preview_cleanup_with_grace(
    db: &Db,
    acp_manager: &AcpSessionManager,
    req: &StorageCleanupRequest,
    sweep_grace: StdDuration,
) -> Result<StorageCleanupPreview, String> {
    let protected = collect_protected_session_ids(db, acp_manager).await?;

    match req.operation {
        StorageCleanupOperation::PruneToolPayloads => {
            let plan = plan_payload_pruning(db, "tool", req, &protected).await?;
            Ok(StorageCleanupPreview {
                operation: req.operation,
                affected_sessions: plan.affected_sessions,
                affected_messages: plan.updates.len() as u64,
                affected_attachment_rows: 0,
                affected_attachment_files: 0,
                skipped_active_sessions: plan.skipped_active_sessions,
                estimated_reclaimable_bytes: plan.reclaimable_bytes,
            })
        }
        StorageCleanupOperation::PruneDiffPayloads => {
            let plan = plan_payload_pruning(db, "changes", req, &protected).await?;
            Ok(StorageCleanupPreview {
                operation: req.operation,
                affected_sessions: plan.affected_sessions,
                affected_messages: plan.updates.len() as u64,
                affected_attachment_rows: 0,
                affected_attachment_files: 0,
                skipped_active_sessions: plan.skipped_active_sessions,
                estimated_reclaimable_bytes: plan.reclaimable_bytes,
            })
        }
        StorageCleanupOperation::CleanAttachments => {
            let att = preview_cleanup_attachments_with_grace(
                db,
                &acp_manager.attachment_store,
                req.older_than_days,
                sweep_grace,
                &protected,
            )
            .await?;
            Ok(StorageCleanupPreview {
                operation: req.operation,
                affected_sessions: 0,
                affected_messages: 0,
                affected_attachment_rows: att.removed_db_rows,
                affected_attachment_files: att
                    .removed_blob_files
                    .saturating_add(att.removed_thumb_files),
                skipped_active_sessions: 0,
                estimated_reclaimable_bytes: att.freed_bytes,
            })
        }
        StorageCleanupOperation::DeleteOldSessions => {
            let plan = plan_old_session_deletion(db, acp_manager, req, &protected).await?;
            Ok(StorageCleanupPreview {
                operation: req.operation,
                affected_sessions: plan.session_ids.len() as u64,
                affected_messages: plan.message_count,
                affected_attachment_rows: plan.attachment_rows,
                affected_attachment_files: plan.attachment_files,
                skipped_active_sessions: plan.skipped_active_sessions,
                estimated_reclaimable_bytes: plan.estimated_reclaimable_bytes,
            })
        }
        StorageCleanupOperation::CompactDatabase => {
            let (_, _, wal_bytes, _, page_size, _, freelist_count) =
                measure_db_disk_bytes(db).await?;
            let estimated = freelist_count
                .saturating_mul(page_size)
                .saturating_add(wal_bytes);
            Ok(StorageCleanupPreview {
                operation: req.operation,
                affected_sessions: 0,
                affected_messages: 0,
                affected_attachment_rows: 0,
                affected_attachment_files: 0,
                skipped_active_sessions: 0,
                estimated_reclaimable_bytes: estimated,
            })
        }
    }
}

pub async fn execute_cleanup(
    db: &Db,
    acp_manager: &AcpSessionManager,
    req: &StorageCleanupRequest,
) -> Result<StorageCleanupResult, String> {
    execute_cleanup_with_grace(
        db,
        acp_manager,
        req,
        StdDuration::from_secs(SWEEP_GRACE_SECONDS),
    )
    .await
}

pub async fn execute_cleanup_with_grace(
    db: &Db,
    acp_manager: &AcpSessionManager,
    req: &StorageCleanupRequest,
    sweep_grace: StdDuration,
) -> Result<StorageCleanupResult, String> {
    let protected = collect_protected_session_ids(db, acp_manager).await?;
    let (_, db_b, wal_b, shm_b, _, _, _) = measure_db_disk_bytes(db).await?;
    let db_bytes_before = db_b.saturating_add(wal_b).saturating_add(shm_b);

    let mut affected_sessions = 0u64;
    let mut affected_messages = 0u64;
    let mut affected_attachment_rows = 0u64;
    let mut affected_attachment_files = 0u64;
    let mut skipped_active_sessions = 0u64;
    let mut logical_reclaimed_bytes = 0u64;

    match req.operation {
        StorageCleanupOperation::PruneToolPayloads => {
            let plan = plan_payload_pruning(db, "tool", req, &protected).await?;
            affected_sessions = plan.affected_sessions;
            skipped_active_sessions = plan.skipped_active_sessions;
            logical_reclaimed_bytes = plan.reclaimable_bytes;
            affected_messages = apply_payload_pruning(db, &plan.updates).await?;
        }
        StorageCleanupOperation::PruneDiffPayloads => {
            let plan = plan_payload_pruning(db, "changes", req, &protected).await?;
            affected_sessions = plan.affected_sessions;
            skipped_active_sessions = plan.skipped_active_sessions;
            logical_reclaimed_bytes = plan.reclaimable_bytes;
            affected_messages = apply_payload_pruning(db, &plan.updates).await?;
        }
        StorageCleanupOperation::CleanAttachments => {
            let att = cleanup_attachments_protected_with_grace(
                db,
                &acp_manager.attachment_store,
                req.older_than_days,
                sweep_grace,
                &protected,
            )
            .await?;
            affected_attachment_rows = att.removed_db_rows;
            affected_attachment_files = att
                .removed_blob_files
                .saturating_add(att.removed_thumb_files);
            logical_reclaimed_bytes = att.freed_bytes;
        }
        StorageCleanupOperation::DeleteOldSessions => {
            let plan = plan_old_session_deletion(db, acp_manager, req, &protected).await?;
            affected_sessions = plan.session_ids.len() as u64;
            affected_messages = plan.message_count;
            affected_attachment_rows = plan.attachment_rows;
            skipped_active_sessions = plan.skipped_active_sessions;
            logical_reclaimed_bytes = plan.estimated_reclaimable_bytes;
            affected_attachment_files =
                execute_old_session_deletion(db, acp_manager, &plan.session_ids).await?;
        }
        StorageCleanupOperation::CompactDatabase => {}
    }

    // Manual cleanup always runs WAL checkpoint (TRUNCATE) + VACUUM.
    wal_checkpoint_and_vacuum(db)
        .await
        .map_err(|e| format!("Failed to compact database: {}", e))?;

    let (_, db_a, wal_a, shm_a, _, _, _) = measure_db_disk_bytes(db).await?;
    let db_bytes_after = db_a.saturating_add(wal_a).saturating_add(shm_a);
    let disk_db_reclaimed = db_bytes_before.saturating_sub(db_bytes_after);

    let reclaimed_bytes = match req.operation {
        StorageCleanupOperation::CompactDatabase => disk_db_reclaimed,
        StorageCleanupOperation::CleanAttachments => {
            logical_reclaimed_bytes.saturating_add(disk_db_reclaimed)
        }
        _ => disk_db_reclaimed.max(logical_reclaimed_bytes),
    };

    Ok(StorageCleanupResult {
        operation: req.operation,
        affected_sessions,
        affected_messages,
        affected_attachment_rows,
        affected_attachment_files,
        skipped_active_sessions,
        reclaimed_bytes,
        compacted: true,
        db_bytes_before,
        db_bytes_after,
    })
}

// ---------------------------------------------------------------------------
// Internal Pruning & Session Deletion Plans
// ---------------------------------------------------------------------------

struct PayloadPruningPlan {
    updates: Vec<(String, String)>,
    affected_sessions: u64,
    skipped_active_sessions: u64,
    reclaimable_bytes: u64,
}

async fn plan_payload_pruning(
    db: &Db,
    role: &str,
    req: &StorageCleanupRequest,
    protected: &HashSet<String>,
) -> Result<PayloadPruningPlan, String> {
    let cutoff = req
        .older_than_days
        .map(|d| (Utc::now() - Duration::days(d as i64)).to_rfc3339());

    let rows: Vec<(String, String, String)> = match (&cutoff, &req.session_id, &req.project_id) {
        (Some(c), Some(sid), _) => query_as(
            "SELECT id, session_id, content FROM messages
             WHERE role = ? AND session_id = ? AND datetime(created_at) < datetime(?)",
        )
        .bind(role)
        .bind(sid)
        .bind(c)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
        (None, Some(sid), _) => query_as(
            "SELECT id, session_id, content FROM messages
             WHERE role = ? AND session_id = ?",
        )
        .bind(role)
        .bind(sid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
        (Some(c), None, Some(pid)) => query_as(
            "SELECT m.id, m.session_id, m.content
             FROM messages m
             INNER JOIN sessions s ON s.id = m.session_id
             WHERE m.role = ? AND s.project_id = ? AND datetime(m.created_at) < datetime(?)",
        )
        .bind(role)
        .bind(pid)
        .bind(c)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
        (None, None, Some(pid)) => query_as(
            "SELECT m.id, m.session_id, m.content
             FROM messages m
             INNER JOIN sessions s ON s.id = m.session_id
             WHERE m.role = ? AND s.project_id = ?",
        )
        .bind(role)
        .bind(pid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
        (Some(c), None, None) => query_as(
            "SELECT id, session_id, content FROM messages
             WHERE role = ? AND datetime(created_at) < datetime(?)",
        )
        .bind(role)
        .bind(c)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
        (None, None, None) => query_as(
            "SELECT id, session_id, content FROM messages WHERE role = ?",
        )
        .bind(role)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
    };

    let mut updates = Vec::new();
    let mut affected_session_set = HashSet::new();
    let mut skipped_session_set = HashSet::new();
    let mut reclaimable_bytes = 0u64;

    for (msg_id, session_id, content) in rows {
        let pruned_opt = if role == "tool" {
            prune_tool_payload_json(&content)
        } else {
            prune_changes_payload_json(&content)
        };
        let Some(pruned) = pruned_opt else {
            continue;
        };
        if protected.contains(&session_id) {
            skipped_session_set.insert(session_id);
            continue;
        }
        let saved = content.len().saturating_sub(pruned.len()) as u64;
        reclaimable_bytes = reclaimable_bytes.saturating_add(saved);
        affected_session_set.insert(session_id);
        updates.push((msg_id, pruned));
    }

    Ok(PayloadPruningPlan {
        updates,
        affected_sessions: affected_session_set.len() as u64,
        skipped_active_sessions: skipped_session_set.len() as u64,
        reclaimable_bytes,
    })
}

async fn apply_payload_pruning(db: &Db, updates: &[(String, String)]) -> Result<u64, String> {
    if updates.is_empty() {
        return Ok(0);
    }
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;
    let mut count = 0u64;
    for (msg_id, pruned_content) in updates {
        let res = query("UPDATE messages SET content = ? WHERE id = ?")
            .bind(pruned_content)
            .bind(msg_id)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        count += res.rows_affected();
    }
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(count)
}

struct SessionDeletionPlan {
    session_ids: Vec<String>,
    message_count: u64,
    attachment_rows: u64,
    attachment_files: u64,
    skipped_active_sessions: u64,
    estimated_reclaimable_bytes: u64,
}

async fn plan_old_session_deletion(
    db: &Db,
    acp_manager: &AcpSessionManager,
    req: &StorageCleanupRequest,
    protected: &HashSet<String>,
) -> Result<SessionDeletionPlan, String> {
    let cutoff = req
        .older_than_days
        .map(|d| (Utc::now() - Duration::days(d as i64)).to_rfc3339());

    let candidates: Vec<(String,)> = match (&cutoff, &req.project_id) {
        (Some(c), Some(pid)) => query_as(
            "SELECT id FROM sessions
             WHERE project_id = ? AND datetime(updated_at) < datetime(?)",
        )
        .bind(pid)
        .bind(c)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
        (None, Some(pid)) => query_as("SELECT id FROM sessions WHERE project_id = ?")
            .bind(pid)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?,
        (Some(c), None) => query_as(
            "SELECT id FROM sessions WHERE datetime(updated_at) < datetime(?)",
        )
        .bind(c)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?,
        (None, None) => query_as("SELECT id FROM sessions")
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?,
    };

    let mut deletable_set = HashSet::<String>::new();
    let mut skipped_active_sessions = 0u64;

    for (sid,) in candidates {
        if protected.contains(&sid) {
            skipped_active_sessions += 1;
            continue;
        }
        deletable_set.insert(sid);
    }

    // Include all descendant sessions of any deletable parent (active descendants already protected their ancestors).
    let mut frontier: Vec<String> = deletable_set.iter().cloned().collect();
    while let Some(sid) = frontier.pop() {
        let children: Vec<(String,)> =
            query_as("SELECT id FROM sessions WHERE parent_session_id = ?")
                .bind(&sid)
                .fetch_all(db)
                .await
                .map_err(|e| e.to_string())?;
        for (cid,) in children {
            if !protected.contains(&cid) && deletable_set.insert(cid.clone()) {
                frontier.push(cid);
            }
        }
    }

    let session_ids: Vec<String> = deletable_set.into_iter().collect();
    let mut message_count = 0u64;
    let mut estimated_reclaimable_bytes = 0u64;
    let mut attachment_rows = 0u64;
    let mut candidate_blob_paths = HashSet::<String>::new();

    for sid in &session_ids {
        let (cnt, bytes): (i64, i64) = query_as(
            "SELECT COUNT(*), COALESCE(SUM(COALESCE(LENGTH(CAST(content AS BLOB)), 0) + COALESCE(LENGTH(CAST(attachments AS BLOB)), 0)), 0)
             FROM messages WHERE session_id = ?",
        )
        .bind(sid)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;
        message_count = message_count.saturating_add(cnt.max(0) as u64);
        estimated_reclaimable_bytes =
            estimated_reclaimable_bytes.saturating_add(bytes.max(0) as u64);

        let att_rows: Vec<(String, Option<String>)> = query_as(
            "SELECT blob_rel_path, thumb_rel_path FROM attachments WHERE session_id = ?",
        )
        .bind(sid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;
        attachment_rows = attachment_rows.saturating_add(att_rows.len() as u64);
        for (blob_rel, thumb_rel) in att_rows {
            candidate_blob_paths.insert(blob_rel);
            if let Some(trel) = thumb_rel {
                candidate_blob_paths.insert(trel);
            }
        }
    }

    // Estimate disk bytes of attachments that will become unreferenced.
    let mut attachment_files = 0u64;
    let delete_id_set: HashSet<&str> = session_ids.iter().map(String::as_str).collect();
    for rel in candidate_blob_paths {
        let owners: Vec<(Option<String>,)> = query_as(
            "SELECT session_id FROM attachments WHERE blob_rel_path = ? OR thumb_rel_path = ?",
        )
        .bind(&rel)
        .bind(&rel)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;
        let still_referenced = owners.into_iter().any(|(owner_sid,)| {
            match owner_sid.as_deref() {
                Some(osid) => !delete_id_set.contains(osid),
                None => true,
            }
        });
        if !still_referenced {
            if let Ok(abs) = acp_manager.attachment_store.resolve_path(&rel) {
                if let Ok(meta) = std::fs::metadata(&abs) {
                    attachment_files += 1;
                    estimated_reclaimable_bytes =
                        estimated_reclaimable_bytes.saturating_add(meta.len());
                }
            }
        }
    }

    Ok(SessionDeletionPlan {
        session_ids,
        message_count,
        attachment_rows,
        attachment_files,
        skipped_active_sessions,
        estimated_reclaimable_bytes,
    })
}

async fn execute_old_session_deletion(
    db: &Db,
    acp_manager: &AcpSessionManager,
    session_ids: &[String],
) -> Result<u64, String> {
    if session_ids.is_empty() {
        return Ok(0);
    }

    // Clean up in-memory state in AcpSessionManager for each deleted session.
    for sid in session_ids {
        acp_manager.session_allow_all.lock().await.remove(sid);
        acp_manager.session_allowed_tools.lock().await.remove(sid);
        acp_manager.session_prompt_locks.lock().await.remove(sid);
        crate::service::clear_session_config_overrides(db, acp_manager, sid).await;
        acp_manager.session_agent_ids.lock().await.remove(sid);
        acp_manager.session_connect_locks.lock().await.remove(sid);
        acp_manager.clear_session_logs(sid);
    }

    // Cascade attachments (DB rows + unreferenced blob/thumb files).
    let removed_files =
        delete_attachments_for_sessions(db, &acp_manager.attachment_store, session_ids).await?;

    // Cascade metrics, messages, and sessions in a transaction.
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;
    for sid in session_ids {
        query("DELETE FROM session_turn_metrics WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        query("DELETE FROM messages WHERE session_id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        query("DELETE FROM sessions WHERE id = ?")
            .bind(sid)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    tx.commit().await.map_err(|e| e.to_string())?;

    Ok(removed_files)
}

// ---------------------------------------------------------------------------
// Auto-Retention Config & Background Runner
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredRetentionConfig {
    enabled: bool,
    retention_days: u32,
}

pub async fn get_auto_retention_config(db: &Db) -> AutoRetentionConfig {
    let mut config = match get_app_setting(db, APP_SETTING_STORAGE_RETENTION_CONFIG).await {
        Some(raw) => serde_json::from_str::<StoredRetentionConfig>(&raw)
            .map(|stored| AutoRetentionConfig {
                enabled: stored.enabled,
                retention_days: stored.retention_days.clamp(1, 3650),
                last_run_at: None,
            })
            .unwrap_or_default(),
        None => AutoRetentionConfig::default(),
    };
    config.last_run_at = get_app_setting(db, APP_SETTING_STORAGE_LAST_RETENTION_RUN).await;
    config
}

pub async fn update_auto_retention_config(
    db: &Db,
    enabled: bool,
    retention_days: u32,
) -> Result<AutoRetentionConfig, String> {
    let clamped_days = retention_days.clamp(1, 3650);
    let stored = StoredRetentionConfig {
        enabled,
        retention_days: clamped_days,
    };
    let json = serde_json::to_string(&stored).map_err(|e| e.to_string())?;
    set_app_setting(db, APP_SETTING_STORAGE_RETENTION_CONFIG, &json).await?;
    let last_run_at = get_app_setting(db, APP_SETTING_STORAGE_LAST_RETENTION_RUN).await;
    Ok(AutoRetentionConfig {
        enabled,
        retention_days: clamped_days,
        last_run_at,
    })
}

pub async fn run_auto_retention_if_due(
    db: &Db,
    acp_manager: &AcpSessionManager,
) -> Result<AutoRetentionRunResult, String> {
    run_auto_retention_if_due_with_options(
        db,
        acp_manager,
        false,
        StdDuration::from_secs(SWEEP_GRACE_SECONDS),
        AUTO_RETENTION_VACUUM_FREELIST_THRESHOLD_BYTES,
    )
    .await
}

pub async fn run_auto_retention_if_due_with_options(
    db: &Db,
    acp_manager: &AcpSessionManager,
    force: bool,
    sweep_grace: StdDuration,
    vacuum_threshold_bytes: u64,
) -> Result<AutoRetentionRunResult, String> {
    let config = get_auto_retention_config(db).await;
    if !config.enabled {
        return Ok(AutoRetentionRunResult {
            ran: false,
            skipped_reason: Some("disabled".to_string()),
            ..Default::default()
        });
    }

    if !force {
        if let Some(ref last_str) = config.last_run_at {
            if let Ok(last_dt) = DateTime::parse_from_rfc3339(last_str) {
                let elapsed = Utc::now().signed_duration_since(last_dt.with_timezone(&Utc));
                if elapsed < Duration::hours(AUTO_RETENTION_THROTTLE_HOURS) {
                    return Ok(AutoRetentionRunResult {
                        ran: false,
                        skipped_reason: Some("throttled".to_string()),
                        ran_at: Some(last_str.clone()),
                        ..Default::default()
                    });
                }
            }
        }
    }

    let protected = collect_protected_session_ids(db, acp_manager).await?;
    let days = Some(config.retention_days.clamp(1, 3650));

    // 1. Prune old tool payloads (never deletes sessions).
    let tool_req = StorageCleanupRequest {
        operation: StorageCleanupOperation::PruneToolPayloads,
        older_than_days: days,
        session_id: None,
        project_id: None,
    };
    let tool_plan = plan_payload_pruning(db, "tool", &tool_req, &protected).await?;
    let pruned_tool_messages = apply_payload_pruning(db, &tool_plan.updates).await?;

    // 2. Prune old diff payloads (never deletes sessions).
    let diff_req = StorageCleanupRequest {
        operation: StorageCleanupOperation::PruneDiffPayloads,
        older_than_days: days,
        session_id: None,
        project_id: None,
    };
    let diff_plan = plan_payload_pruning(db, "changes", &diff_req, &protected).await?;
    let pruned_diff_messages = apply_payload_pruning(db, &diff_plan.updates).await?;

    // 3. Clean orphaned/old attachments (skipping active sessions).
    let att_stats = cleanup_attachments_protected_with_grace(
        db,
        &acp_manager.attachment_store,
        days,
        sweep_grace,
        &protected,
    )
    .await?;

    // 4. Only run VACUUM if freelist exceeds threshold (default 10 MB).
    let page_stats = sqlite_page_stats(db).await.map_err(|e| e.to_string())?;
    let mut vacuumed = false;
    if page_stats.freelist_reclaimable_bytes() > vacuum_threshold_bytes {
        wal_checkpoint_and_vacuum(db)
            .await
            .map_err(|e| format!("Auto-retention VACUUM failed: {}", e))?;
        vacuumed = true;
    }

    let now_str = Utc::now().to_rfc3339();
    set_app_setting(db, APP_SETTING_STORAGE_LAST_RETENTION_RUN, &now_str).await?;

    let reclaimed_bytes = tool_plan
        .reclaimable_bytes
        .saturating_add(diff_plan.reclaimable_bytes)
        .saturating_add(att_stats.freed_bytes);

    Ok(AutoRetentionRunResult {
        ran: true,
        skipped_reason: None,
        pruned_tool_messages,
        pruned_diff_messages,
        cleaned_attachment_rows: att_stats.removed_db_rows,
        cleaned_attachment_files: att_stats
            .removed_blob_files
            .saturating_add(att_stats.removed_thumb_files),
        reclaimed_bytes,
        vacuumed,
        ran_at: Some(now_str),
    })
}

/// Spawns a non-blocking background task that runs auto-retention on startup if due.
pub fn spawn_auto_retention_task(db: Db, acp_manager: Arc<AcpSessionManager>) {
    tokio::spawn(async move {
        if let Err(err) = run_auto_retention_if_due(&db, &acp_manager).await {
            eprintln!("[helix-storage] auto-retention error: {}", err);
        }
    });
}
