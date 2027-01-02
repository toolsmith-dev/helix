use std::collections::HashSet;
use std::io::Cursor;
use std::path::{Component, Path, PathBuf};

use base64::Engine as _;
use chrono::{Duration, Utc};
use image::codecs::jpeg::JpegEncoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{query, query_as};
use uuid::Uuid;

use crate::db::Db;

pub const MAX_ATTACHMENT_UPLOAD_BYTES: usize = 25 * 1024 * 1024;
pub const THUMBNAIL_MAX_DIM: u32 = 360;
pub const THUMBNAIL_JPEG_QUALITY: u8 = 80;
pub const SWEEP_GRACE_SECONDS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRecord {
    pub id: String,
    pub session_id: Option<String>,
    pub message_id: Option<String>,
    pub sha256: String,
    pub kind: String,
    pub mime_type: String,
    pub name: Option<String>,
    pub size: i64,
    pub blob_rel_path: String,
    pub thumb_rel_path: Option<String>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentDataResponse {
    pub id: String,
    pub data_url: String,
    pub mime_type: String,
    pub name: Option<String>,
    pub size: u64,
    pub variant: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentStorageStats {
    pub total_count: u64,
    pub unique_blob_count: u64,
    pub total_blob_bytes: u64,
    pub total_thumb_bytes: u64,
    pub root_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentCleanupStats {
    pub removed_db_rows: u64,
    pub removed_blob_files: u64,
    pub removed_thumb_files: u64,
    pub freed_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct StoredBlobInfo {
    pub sha256: String,
    pub kind: String,
    pub mime_type: String,
    pub size: u64,
    pub blob_rel_path: String,
    pub thumb_rel_path: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct AttachmentStore {
    root_dir: PathBuf,
}

impl Default for AttachmentStore {
    fn default() -> Self {
        Self::new(std::env::temp_dir().join("helix-attachments"))
    }
}

impl AttachmentStore {
    pub fn new(root_dir: PathBuf) -> Self {
        Self { root_dir }
    }

    pub fn from_data_dir(data_dir: &Path) -> Self {
        Self::new(data_dir.join("attachments"))
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    pub fn resolve_path(&self, rel_path: &str) -> Result<PathBuf, String> {
        let rel = Path::new(rel_path);
        if rel.is_absolute() {
            return Err("Attachment relative path must not be absolute".to_string());
        }
        for comp in rel.components() {
            match comp {
                Component::Normal(_) => {}
                _ => return Err(format!("Invalid attachment path component in '{}'", rel_path)),
            }
        }
        Ok(self.root_dir.join(rel))
    }

    pub fn read_blob(&self, rel_path: &str) -> Result<Vec<u8>, String> {
        let abs = self.resolve_path(rel_path)?;
        std::fs::read(&abs).map_err(|e| format!("Failed to read attachment '{}': {}", rel_path, e))
    }

    pub fn delete_rel_path(&self, rel_path: &str) -> u64 {
        let Ok(abs) = self.resolve_path(rel_path) else {
            return 0;
        };
        let size = std::fs::metadata(&abs).map(|m| m.len()).unwrap_or(0);
        if std::fs::remove_file(&abs).is_ok() {
            size
        } else {
            0
        }
    }

    pub fn store_bytes(
        &self,
        bytes: &[u8],
        mime_type: &str,
        name: Option<&str>,
        kind_override: Option<&str>,
    ) -> Result<StoredBlobInfo, String> {
        if bytes.is_empty() {
            return Err("Attachment is empty".to_string());
        }
        if bytes.len() > MAX_ATTACHMENT_UPLOAD_BYTES {
            return Err(format!(
                "Attachment exceeds maximum size of {} MB",
                MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024)
            ));
        }

        let clean_mime = {
            let trimmed = mime_type.trim();
            if trimmed.is_empty() {
                "application/octet-stream".to_string()
            } else {
                trimmed.to_string()
            }
        };
        let mime_lower = clean_mime.to_ascii_lowercase();
        let is_image = kind_override == Some("image") || mime_lower.starts_with("image/");
        let is_audio = kind_override == Some("audio") || mime_lower.starts_with("audio/");
        let kind = if is_image {
            "image".to_string()
        } else if is_audio {
            "audio".to_string()
        } else {
            "file".to_string()
        };

        let sha256 = hex::encode(Sha256::digest(bytes));
        let shard = &sha256[0..2];
        let ext = resolve_extension(&mime_lower, name);
        let blob_rel_path = format!("blobs/{}/{}.{}", shard, sha256, ext);
        let blob_abs = self.resolve_path(&blob_rel_path)?;

        if !blob_abs.exists() {
            if let Some(parent) = blob_abs.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create attachments directory: {}", e))?;
            }
            let tmp_path = blob_abs.with_extension(format!("{}.tmp-{}", ext, Uuid::new_v4()));
            std::fs::write(&tmp_path, bytes)
                .map_err(|e| format!("Failed to write attachment blob: {}", e))?;
            if let Err(err) = std::fs::rename(&tmp_path, &blob_abs) {
                // Concurrent writer may have already placed the same content-addressed blob.
                let _ = std::fs::remove_file(&tmp_path);
                if !blob_abs.exists() {
                    return Err(format!("Failed to finalize attachment blob: {}", err));
                }
            }
        }

        let mut width: Option<u32> = None;
        let mut height: Option<u32> = None;
        let mut thumb_rel_path: Option<String> = None;

        if is_image && !mime_lower.contains("svg") {
            let candidate_thumb_rel = format!("thumbs/{}/{}.jpg", shard, sha256);
            let candidate_thumb_abs = self.resolve_path(&candidate_thumb_rel)?;
            if let Ok(img) = image::load_from_memory(bytes) {
                width = Some(img.width());
                height = Some(img.height());
                if candidate_thumb_abs.exists() {
                    thumb_rel_path = Some(candidate_thumb_rel);
                } else if let Some(jpeg_bytes) = encode_jpeg_thumbnail(&img) {
                    if let Some(parent) = candidate_thumb_abs.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let tmp_thumb = candidate_thumb_abs
                        .with_extension(format!("jpg.tmp-{}", Uuid::new_v4()));
                    if std::fs::write(&tmp_thumb, &jpeg_bytes).is_ok() {
                        if std::fs::rename(&tmp_thumb, &candidate_thumb_abs).is_ok()
                            || candidate_thumb_abs.exists()
                        {
                            thumb_rel_path = Some(candidate_thumb_rel);
                        } else {
                            let _ = std::fs::remove_file(&tmp_thumb);
                        }
                    }
                }
            }
        }

        Ok(StoredBlobInfo {
            sha256,
            kind,
            mime_type: clean_mime,
            size: bytes.len() as u64,
            blob_rel_path,
            thumb_rel_path,
            width,
            height,
        })
    }
}

fn encode_jpeg_thumbnail(img: &image::DynamicImage) -> Option<Vec<u8>> {
    let thumb = if img.width() > THUMBNAIL_MAX_DIM || img.height() > THUMBNAIL_MAX_DIM {
        img.thumbnail(THUMBNAIL_MAX_DIM, THUMBNAIL_MAX_DIM)
    } else {
        img.clone()
    };
    let rgb = thumb.to_rgb8();
    let mut out = Cursor::new(Vec::new());
    let mut encoder = JpegEncoder::new_with_quality(&mut out, THUMBNAIL_JPEG_QUALITY);
    encoder.encode_image(&rgb).ok()?;
    Some(out.into_inner())
}

fn resolve_extension(mime_lower: &str, name: Option<&str>) -> String {
    if let Some(n) = name {
        if let Some(ext) = Path::new(n).extension().and_then(|e| e.to_str()) {
            let cleaned: String = ext
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(10)
                .collect::<String>()
                .to_ascii_lowercase();
            if !cleaned.is_empty() {
                return cleaned;
            }
        }
    }
    let base = mime_lower.split(';').next().unwrap_or("").trim();
    match base {
        "image/png" => "png".to_string(),
        "image/jpeg" | "image/jpg" => "jpg".to_string(),
        "image/gif" => "gif".to_string(),
        "image/webp" => "webp".to_string(),
        "image/bmp" => "bmp".to_string(),
        "image/svg+xml" => "svg".to_string(),
        "application/pdf" => "pdf".to_string(),
        "text/plain" => "txt".to_string(),
        "text/markdown" => "md".to_string(),
        "application/json" => "json".to_string(),
        "audio/mpeg" | "audio/mp3" => "mp3".to_string(),
        "audio/wav" | "audio/x-wav" => "wav".to_string(),
        _ => "bin".to_string(),
    }
}

/// Infer an attachment kind from its MIME type: image, audio, or file.
pub fn attachment_kind_for_mime(mime_type: &str) -> &'static str {
    let base = mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if base.starts_with("image/") {
        "image"
    } else if base.starts_with("audio/") {
        "audio"
    } else {
        "file"
    }
}

/// Infer a MIME type from a local file path's extension.
pub fn infer_mime_type_from_path(path: &Path) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())?;
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        "ico" => Some("image/x-icon"),
        "tif" | "tiff" => Some("image/tiff"),
        "mp3" => Some("audio/mpeg"),
        "wav" => Some("audio/wav"),
        "ogg" => Some("audio/ogg"),
        "m4a" => Some("audio/mp4"),
        "flac" => Some("audio/flac"),
        "aac" => Some("audio/aac"),
        "opus" => Some("audio/opus"),
        "pdf" => Some("application/pdf"),
        "txt" | "log" | "text" => Some("text/plain"),
        "md" | "markdown" => Some("text/markdown"),
        "csv" => Some("text/csv"),
        "json" => Some("application/json"),
        "xml" => Some("application/xml"),
        "html" | "htm" => Some("text/html"),
        "css" => Some("text/css"),
        "js" | "mjs" | "cjs" | "jsx" => Some("text/javascript"),
        "ts" | "tsx" | "mts" | "cts" => Some("text/plain"),
        "rs" | "py" | "go" | "java" | "c" | "cc" | "cpp" | "h" | "hpp" | "cs" | "rb"
        | "php" | "swift" | "kt" | "sh" | "bash" | "zsh" | "ps1" | "toml" | "yaml" | "yml"
        | "sql" | "ini" | "conf" => Some("text/plain"),
        "zip" => Some("application/zip"),
        "doc" => Some("application/msword"),
        "docx" => Some(
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
        "xls" => Some("application/vnd.ms-excel"),
        "xlsx" => Some("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        "ppt" => Some("application/vnd.ms-powerpoint"),
        "pptx" => Some(
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        ),
        "mp4" => Some("video/mp4"),
        "webm" => Some("video/webm"),
        "mov" => Some("video/quicktime"),
        _ => None,
    }
}

pub async fn save_attachment(
    db: &Db,
    store: &AttachmentStore,
    session_id: Option<&str>,
    message_id: Option<&str>,
    bytes: &[u8],
    mime_type: &str,
    name: Option<&str>,
    kind_override: Option<&str>,
) -> Result<AttachmentRecord, String> {
    let stored = store.store_bytes(bytes, mime_type, name, kind_override)?;
    let id = Uuid::new_v4().to_string();
    let now = Utc::now().to_rfc3339();
    let clean_name = name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    query(
        "INSERT INTO attachments (id, session_id, message_id, sha256, kind, mime_type, name, size, blob_rel_path, thumb_rel_path, width, height, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(session_id)
    .bind(message_id)
    .bind(&stored.sha256)
    .bind(&stored.kind)
    .bind(&stored.mime_type)
    .bind(&clean_name)
    .bind(stored.size as i64)
    .bind(&stored.blob_rel_path)
    .bind(&stored.thumb_rel_path)
    .bind(stored.width.map(|v| v as i64))
    .bind(stored.height.map(|v| v as i64))
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| format!("Failed to insert attachment record: {}", e))?;

    Ok(AttachmentRecord {
        id,
        session_id: session_id.map(String::from),
        message_id: message_id.map(String::from),
        sha256: stored.sha256,
        kind: stored.kind,
        mime_type: stored.mime_type,
        name: clean_name,
        size: stored.size as i64,
        blob_rel_path: stored.blob_rel_path,
        thumb_rel_path: stored.thumb_rel_path,
        width: stored.width.map(|v| v as i64),
        height: stored.height.map(|v| v as i64),
        created_at: now,
    })
}

pub async fn get_attachment(db: &Db, id: &str) -> Result<Option<AttachmentRecord>, String> {
    query_as::<_, AttachmentRecord>(
        "SELECT id, session_id, message_id, sha256, kind, mime_type, name, size, blob_rel_path, thumb_rel_path, width, height, created_at
         FROM attachments WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn read_attachment_bytes(
    db: &Db,
    store: &AttachmentStore,
    id: &str,
    variant: &str,
) -> Result<(Vec<u8>, String, Option<String>, String), String> {
    let rec = get_attachment(db, id)
        .await?
        .ok_or_else(|| format!("Attachment '{}' not found", id))?;

    if variant == "thumb" {
        if let Some(ref thumb_rel) = rec.thumb_rel_path {
            if let Ok(bytes) = store.read_blob(thumb_rel) {
                return Ok((
                    bytes,
                    "image/jpeg".to_string(),
                    rec.name,
                    "thumb".to_string(),
                ));
            }
        }
    }

    let bytes = store.read_blob(&rec.blob_rel_path)?;
    Ok((bytes, rec.mime_type, rec.name, "full".to_string()))
}

pub async fn get_attachment_data(
    db: &Db,
    store: &AttachmentStore,
    id: &str,
    variant: Option<&str>,
) -> Result<AttachmentDataResponse, String> {
    let requested = variant.unwrap_or("full");
    let (bytes, mime_type, name, actual_variant) =
        read_attachment_bytes(db, store, id, requested).await?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let data_url = format!("data:{};base64,{}", mime_type, b64);
    Ok(AttachmentDataResponse {
        id: id.to_string(),
        data_url,
        mime_type,
        name,
        size: bytes.len() as u64,
        variant: actual_variant,
    })
}

pub async fn link_attachments_to_message(
    db: &Db,
    attachment_ids: &[String],
    session_id: &str,
    message_id: &str,
) -> Result<(), String> {
    for att_id in attachment_ids {
        query(
            "UPDATE attachments
             SET session_id = COALESCE(session_id, ?), message_id = COALESCE(message_id, ?)
             WHERE id = ?",
        )
        .bind(session_id)
        .bind(message_id)
        .bind(att_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

async fn delete_unreferenced_candidates(
    db: &Db,
    store: &AttachmentStore,
    candidates: Vec<(String, Option<String>)>,
) -> Result<u64, String> {
    let mut blob_paths = HashSet::new();
    let mut thumb_paths = HashSet::new();
    for (blob_rel, thumb_rel) in candidates {
        blob_paths.insert(blob_rel);
        if let Some(trel) = thumb_rel {
            thumb_paths.insert(trel);
        }
    }

    let mut removed_files: u64 = 0;
    for blob_rel in blob_paths {
        let (remaining,): (i64,) =
            query_as("SELECT COUNT(*) FROM attachments WHERE blob_rel_path = ?")
                .bind(&blob_rel)
                .fetch_one(db)
                .await
                .map_err(|e| e.to_string())?;
        if remaining == 0 && store.delete_rel_path(&blob_rel) > 0 {
            removed_files += 1;
        }
    }

    for thumb_rel in thumb_paths {
        let (remaining,): (i64,) =
            query_as("SELECT COUNT(*) FROM attachments WHERE thumb_rel_path = ?")
                .bind(&thumb_rel)
                .fetch_one(db)
                .await
                .map_err(|e| e.to_string())?;
        if remaining == 0 {
            let _ = store.delete_rel_path(&thumb_rel);
        }
    }

    Ok(removed_files)
}

pub async fn delete_attachments_for_sessions(
    db: &Db,
    store: &AttachmentStore,
    session_ids: &[String],
) -> Result<u64, String> {
    if session_ids.is_empty() {
        return Ok(0);
    }

    let mut candidates: Vec<(String, Option<String>)> = Vec::new();
    for sid in session_ids {
        let rows: Vec<(String, Option<String>)> = query_as(
            "SELECT blob_rel_path, thumb_rel_path FROM attachments WHERE session_id = ?",
        )
        .bind(sid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;
        candidates.extend(rows);

        query("DELETE FROM attachments WHERE session_id = ?")
            .bind(sid)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
    }

    delete_unreferenced_candidates(db, store, candidates).await
}

pub async fn delete_attachments_for_messages(
    db: &Db,
    store: &AttachmentStore,
    message_ids: &[String],
) -> Result<u64, String> {
    if message_ids.is_empty() {
        return Ok(0);
    }

    let mut candidates: Vec<(String, Option<String>)> = Vec::new();
    for mid in message_ids {
        let rows: Vec<(String, Option<String>)> = query_as(
            "SELECT blob_rel_path, thumb_rel_path FROM attachments WHERE message_id = ?",
        )
        .bind(mid)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;
        candidates.extend(rows);

        query("DELETE FROM attachments WHERE message_id = ?")
            .bind(mid)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
    }

    delete_unreferenced_candidates(db, store, candidates).await
}

pub async fn get_storage_stats(
    db: &Db,
    store: &AttachmentStore,
) -> Result<AttachmentStorageStats, String> {
    let (total_count,): (i64,) = query_as("SELECT COUNT(*) FROM attachments")
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())?;
    let (unique_blob_count,): (i64,) =
        query_as("SELECT COUNT(DISTINCT blob_rel_path) FROM attachments")
            .fetch_one(db)
            .await
            .map_err(|e| e.to_string())?;

    let total_blob_bytes = dir_total_bytes(&store.root_dir().join("blobs"));
    let total_thumb_bytes = dir_total_bytes(&store.root_dir().join("thumbs"));

    Ok(AttachmentStorageStats {
        total_count: total_count.max(0) as u64,
        unique_blob_count: unique_blob_count.max(0) as u64,
        total_blob_bytes,
        total_thumb_bytes,
        root_dir: store.root_dir().to_string_lossy().to_string(),
    })
}

pub async fn cleanup_attachments(
    db: &Db,
    store: &AttachmentStore,
    max_age_days: Option<u32>,
) -> Result<AttachmentCleanupStats, String> {
    cleanup_attachments_with_grace(
        db,
        store,
        max_age_days,
        std::time::Duration::from_secs(SWEEP_GRACE_SECONDS),
    )
    .await
}

pub async fn cleanup_attachments_with_grace(
    db: &Db,
    store: &AttachmentStore,
    max_age_days: Option<u32>,
    sweep_grace: std::time::Duration,
) -> Result<AttachmentCleanupStats, String> {
    cleanup_attachments_protected_with_grace(
        db,
        store,
        max_age_days,
        sweep_grace,
        &HashSet::new(),
    )
    .await
}

pub async fn cleanup_attachments_protected_with_grace(
    db: &Db,
    store: &AttachmentStore,
    max_age_days: Option<u32>,
    sweep_grace: std::time::Duration,
    protected_session_ids: &HashSet<String>,
) -> Result<AttachmentCleanupStats, String> {
    let mut stats = AttachmentCleanupStats::default();

    let protected_theme_asset_ids =
        crate::theme_ai::referenced_theme_background_asset_ids(db).await;

    // 1. Prune dangling rows whose owning session or message no longer exists.
    let res = query(
        "DELETE FROM attachments
         WHERE (session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM sessions))
            OR (message_id IS NOT NULL AND message_id NOT IN (SELECT id FROM messages))",
    )
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    stats.removed_db_rows += res.rows_affected();

    // 2. Delete unattached staged uploads older than 24 hours, skipping theme background assets.
    let stale_cutoff = (Utc::now() - Duration::hours(24)).to_rfc3339();
    let stale_rows: Vec<(String,)> = query_as(
        "SELECT id FROM attachments WHERE message_id IS NULL AND datetime(created_at) < datetime(?)",
    )
    .bind(&stale_cutoff)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    for (att_id,) in stale_rows {
        if protected_theme_asset_ids.contains(&att_id) {
            continue;
        }
        let res = query("DELETE FROM attachments WHERE id = ?")
            .bind(&att_id)
            .execute(db)
            .await
            .map_err(|e| e.to_string())?;
        stats.removed_db_rows += res.rows_affected();
    }

    // 3. Optionally remove attachments older than `max_age_days`, skipping protected active sessions and theme assets.
    if let Some(days) = max_age_days {
        let cutoff = (Utc::now() - Duration::days(days as i64)).to_rfc3339();
        let rows: Vec<(String, Option<String>)> = query_as(
            "SELECT id, session_id FROM attachments WHERE datetime(created_at) < datetime(?)",
        )
        .bind(&cutoff)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;

        for (att_id, session_id) in rows {
            if protected_theme_asset_ids.contains(&att_id) {
                continue;
            }
            if let Some(ref sid) = session_id {
                if protected_session_ids.contains(sid) {
                    continue;
                }
            }
            let res = query("DELETE FROM attachments WHERE id = ?")
                .bind(&att_id)
                .execute(db)
                .await
                .map_err(|e| e.to_string())?;
            stats.removed_db_rows += res.rows_affected();
        }
    }

    // 4. Collect all currently referenced relative paths.
    let referenced: Vec<(String, Option<String>)> =
        query_as("SELECT blob_rel_path, thumb_rel_path FROM attachments")
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?;
    let mut live_blobs = HashSet::new();
    let mut live_thumbs = HashSet::new();
    for (blob_rel, thumb_rel) in referenced {
        live_blobs.insert(normalize_rel(&blob_rel));
        if let Some(trel) = thumb_rel {
            live_thumbs.insert(normalize_rel(&trel));
        }
    }

    // 5. Sweep unreferenced files on disk under blobs/ and thumbs/, skipping recently modified files.
    sweep_unreferenced(
        store.root_dir(),
        &store.root_dir().join("blobs"),
        &live_blobs,
        sweep_grace,
        &mut stats.removed_blob_files,
        &mut stats.freed_bytes,
    );
    sweep_unreferenced(
        store.root_dir(),
        &store.root_dir().join("thumbs"),
        &live_thumbs,
        sweep_grace,
        &mut stats.removed_thumb_files,
        &mut stats.freed_bytes,
    );

    Ok(stats)
}

pub async fn preview_cleanup_attachments_with_grace(
    db: &Db,
    store: &AttachmentStore,
    max_age_days: Option<u32>,
    sweep_grace: std::time::Duration,
    protected_session_ids: &HashSet<String>,
) -> Result<AttachmentCleanupStats, String> {
    let mut stats = AttachmentCleanupStats::default();
    let mut removed_ids: HashSet<String> = HashSet::new();

    let protected_theme_asset_ids =
        crate::theme_ai::referenced_theme_background_asset_ids(db).await;

    // 1. Dangling rows whose owning session or message no longer exists.
    let dangling: Vec<(String,)> = query_as(
        "SELECT id FROM attachments
         WHERE (session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM sessions))
            OR (message_id IS NOT NULL AND message_id NOT IN (SELECT id FROM messages))",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    for (id,) in dangling {
        removed_ids.insert(id);
    }

    // 2. Stale unattached uploads older than 24h, skipping theme background assets.
    let stale_cutoff = (Utc::now() - Duration::hours(24)).to_rfc3339();
    let stale: Vec<(String,)> = query_as(
        "SELECT id FROM attachments WHERE message_id IS NULL AND datetime(created_at) < datetime(?)",
    )
    .bind(&stale_cutoff)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    for (id,) in stale {
        if protected_theme_asset_ids.contains(&id) {
            continue;
        }
        removed_ids.insert(id);
    }

    // 3. Age-based deletions, excluding protected active sessions and theme background assets.
    if let Some(days) = max_age_days {
        let cutoff = (Utc::now() - Duration::days(days as i64)).to_rfc3339();
        let old_rows: Vec<(String, Option<String>)> = query_as(
            "SELECT id, session_id FROM attachments WHERE datetime(created_at) < datetime(?)",
        )
        .bind(&cutoff)
        .fetch_all(db)
        .await
        .map_err(|e| e.to_string())?;
        for (id, session_id) in old_rows {
            if protected_theme_asset_ids.contains(&id) {
                continue;
            }
            if let Some(ref sid) = session_id {
                if protected_session_ids.contains(sid) {
                    continue;
                }
            }
            removed_ids.insert(id);
        }
    }

    stats.removed_db_rows = removed_ids.len() as u64;

    // 4. Determine which blobs/thumbs would remain referenced after deleting `removed_ids`.
    let all_rows: Vec<(String, String, Option<String>)> =
        query_as("SELECT id, blob_rel_path, thumb_rel_path FROM attachments")
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?;
    let mut remaining_blobs = HashSet::new();
    let mut remaining_thumbs = HashSet::new();
    for (id, blob_rel, thumb_rel) in all_rows {
        if removed_ids.contains(&id) {
            continue;
        }
        remaining_blobs.insert(normalize_rel(&blob_rel));
        if let Some(trel) = thumb_rel {
            remaining_thumbs.insert(normalize_rel(&trel));
        }
    }

    // 5. Dry-run disk sweep under blobs/ and thumbs/.
    preview_sweep_unreferenced(
        store.root_dir(),
        &store.root_dir().join("blobs"),
        &remaining_blobs,
        sweep_grace,
        &mut stats.removed_blob_files,
        &mut stats.freed_bytes,
    );
    preview_sweep_unreferenced(
        store.root_dir(),
        &store.root_dir().join("thumbs"),
        &remaining_thumbs,
        sweep_grace,
        &mut stats.removed_thumb_files,
        &mut stats.freed_bytes,
    );

    Ok(stats)
}

fn preview_sweep_unreferenced(
    root: &Path,
    dir: &Path,
    live_rel_paths: &HashSet<String>,
    grace: std::time::Duration,
    would_remove_count: &mut u64,
    would_free_bytes: &mut u64,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            preview_sweep_unreferenced(
                root,
                &path,
                live_rel_paths,
                grace,
                would_remove_count,
                would_free_bytes,
            );
        } else if let Ok(rel) = path.strip_prefix(root) {
            let rel_str = normalize_rel(&rel.to_string_lossy());
            if !live_rel_paths.contains(&rel_str) {
                let meta = entry.metadata().ok();
                if !grace.is_zero() {
                    if let Some(modified) = meta.as_ref().and_then(|m| m.modified().ok()) {
                        match now.duration_since(modified) {
                            Ok(age) if age < grace => continue,
                            Err(_) => continue,
                            _ => {}
                        }
                    }
                }
                let sz = meta.map(|m| m.len()).unwrap_or(0);
                *would_remove_count += 1;
                *would_free_bytes = would_free_bytes.saturating_add(sz);
            }
        }
    }
}

fn normalize_rel(rel: &str) -> String {
    rel.replace('\\', "/")
}

fn dir_total_bytes(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            total = total.saturating_add(dir_total_bytes(&path));
        } else if let Ok(meta) = entry.metadata() {
            total = total.saturating_add(meta.len());
        }
    }
    total
}

fn sweep_unreferenced(
    root: &Path,
    dir: &Path,
    live_rel_paths: &HashSet<String>,
    grace: std::time::Duration,
    removed_count: &mut u64,
    freed_bytes: &mut u64,
) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            sweep_unreferenced(root, &path, live_rel_paths, grace, removed_count, freed_bytes);
        } else if let Ok(rel) = path.strip_prefix(root) {
            let rel_str = normalize_rel(&rel.to_string_lossy());
            if !live_rel_paths.contains(&rel_str) {
                let meta = entry.metadata().ok();
                if !grace.is_zero() {
                    if let Some(modified) = meta.as_ref().and_then(|m| m.modified().ok()) {
                        match now.duration_since(modified) {
                            Ok(age) if age < grace => continue,
                            Err(_) => continue,
                            _ => {}
                        }
                    }
                }
                let sz = meta.map(|m| m.len()).unwrap_or(0);
                if std::fs::remove_file(&path).is_ok() {
                    *removed_count += 1;
                    *freed_bytes = freed_bytes.saturating_add(sz);
                }
            }
        }
    }
}
