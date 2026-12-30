use sha2::{Digest, Sha384};
use sqlx::{migrate::MigrateDatabase, sqlite::SqliteConnectOptions, Sqlite, SqlitePool};
use std::path::Path;

pub type Db = SqlitePool;

pub fn migration_checksum(sql: &str) -> Vec<u8> {
    Sha384::digest(sql.as_bytes()).to_vec()
}

async fn normalize_crlf_migration_checksums(
    pool: &Db,
    migrator: &sqlx::migrate::Migrator,
) -> Result<(), sqlx::Error> {
    let table_exists: Option<(String,)> =
        sqlx::query_as("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'")
            .fetch_optional(pool)
            .await?;
    if table_exists.is_none() {
        return Ok(());
    }

    for m in migrator.iter() {
        let row: Option<(Vec<u8>,)> =
            sqlx::query_as("SELECT checksum FROM _sqlx_migrations WHERE version = ?")
                .bind(m.version)
                .fetch_optional(pool)
                .await?;
        let Some((stored,)) = row else {
            continue;
        };
        if stored.as_slice() == m.checksum.as_ref() {
            continue;
        }
        let lf_sql = m.sql.replace("\r\n", "\n");
        let crlf_sql = lf_sql.replace('\n', "\r\n");
        let lf_hash = Sha384::digest(lf_sql.as_bytes());
        let crlf_hash = Sha384::digest(crlf_sql.as_bytes());
        if stored.as_slice() == lf_hash.as_slice() || stored.as_slice() == crlf_hash.as_slice() {
            sqlx::query("UPDATE _sqlx_migrations SET checksum = ? WHERE version = ?")
                .bind(m.checksum.as_ref())
                .bind(m.version)
                .execute(pool)
                .await?;
        }
    }
    Ok(())
}

pub async fn init_db_at(db_path: &Path) -> Result<Db, sqlx::Error> {
    if let Some(parent) = db_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }

    let db_url = format!("sqlite://{}", db_path.to_string_lossy());
    if !Sqlite::database_exists(&db_url).await.unwrap_or(false) {
        Sqlite::create_database(&db_url).await?;
    }

    let options = SqliteConnectOptions::new()
        .filename(db_path)
        .create_if_missing(true);

    let pool = SqlitePool::connect_with(options).await?;
    let migrator = sqlx::migrate!("./migrations");
    normalize_crlf_migration_checksums(&pool, &migrator).await?;
    migrator.run(&pool).await?;
    backfill_agent_connection_kinds(&pool).await?;

    Ok(pool)
}

pub async fn init_memory_db() -> Result<Db, sqlx::Error> {
    let pool = SqlitePool::connect("sqlite::memory:").await?;
    sqlx::migrate!("./migrations").run(&pool).await?;
    backfill_agent_connection_kinds(&pool).await?;
    Ok(pool)
}

/// Backfills `agent_connections.agent_kind` for rows that have no stored kind by
/// matching each connection's transport + config against the discovery preset
/// command/args matcher. Explicitly stored kinds are never overwritten.
pub async fn backfill_agent_connection_kinds(pool: &Db) -> Result<(), sqlx::Error> {
    let rows: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT id, agent_kind FROM agent_connections")
            .fetch_all(pool)
            .await?;
    for (id, existing_kind) in rows {
        if existing_kind
            .as_deref()
            .map(str::trim)
            .is_some_and(|kind| !kind.is_empty())
        {
            continue;
        }
        let row: Option<(String, String)> = sqlx::query_as(
            "SELECT transport, config FROM agent_connections WHERE id = ?",
        )
        .bind(&id)
        .fetch_optional(pool)
        .await?;
        let Some((transport, config)) = row else {
            continue;
        };
        let Some(kind) = crate::acp::discovery::infer_preset_id_from_transport_config(
            &transport,
            &config,
        ) else {
            continue;
        };
        sqlx::query("UPDATE agent_connections SET agent_kind = ? WHERE id = ?")
            .bind(&kind)
            .bind(&id)
            .execute(pool)
            .await?;
    }
    Ok(())
}

pub async fn get_session_pending_context(
    pool: &Db,
    session_id: &str,
) -> Result<(Option<String>, Option<String>), sqlx::Error> {
    sqlx::query_as("SELECT pending_context_mode, pending_context_payload FROM sessions WHERE id = ?")
        .bind(session_id)
        .fetch_one(pool)
        .await
}

pub async fn set_session_pending_context(
    pool: &Db,
    session_id: &str,
    mode: Option<&str>,
    payload: Option<&str>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE sessions SET pending_context_mode = ?, pending_context_payload = ? WHERE id = ?",
    )
    .bind(mode)
    .bind(payload)
    .bind(session_id)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn clear_session_pending_context(pool: &Db, session_id: &str) -> Result<(), sqlx::Error> {
    set_session_pending_context(pool, session_id, None, None).await
}

#[derive(Debug, Clone, Default)]
pub struct SqlitePageStats {
    pub page_size: u64,
    pub page_count: u64,
    pub freelist_count: u64,
}

impl SqlitePageStats {
    pub fn freelist_reclaimable_bytes(&self) -> u64 {
        self.freelist_count.saturating_mul(self.page_size)
    }
}

/// Returns the filesystem path of SQLite's `main` database, or `None` for in-memory databases.
pub async fn main_db_file_path(pool: &Db) -> Result<Option<String>, sqlx::Error> {
    let rows: Vec<(i64, String, String)> = sqlx::query_as("PRAGMA database_list")
        .fetch_all(pool)
        .await?;
    for (_, name, file) in rows {
        if name == "main" {
            let trimmed = file.trim();
            if !trimmed.is_empty() {
                return Ok(Some(trimmed.to_string()));
            }
        }
    }
    Ok(None)
}

/// Queries SQLite page size, page count, and freelist count.
pub async fn sqlite_page_stats(pool: &Db) -> Result<SqlitePageStats, sqlx::Error> {
    let (page_size,): (i64,) = sqlx::query_as("PRAGMA page_size").fetch_one(pool).await?;
    let (page_count,): (i64,) = sqlx::query_as("PRAGMA page_count").fetch_one(pool).await?;
    let (freelist_count,): (i64,) = sqlx::query_as("PRAGMA freelist_count")
        .fetch_one(pool)
        .await?;
    Ok(SqlitePageStats {
        page_size: page_size.max(0) as u64,
        page_count: page_count.max(0) as u64,
        freelist_count: freelist_count.max(0) as u64,
    })
}

/// Runs `PRAGMA wal_checkpoint(TRUNCATE)` followed by `VACUUM` to reclaim disk space.
pub async fn wal_checkpoint_and_vacuum(pool: &Db) -> Result<(), sqlx::Error> {
    let _ = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .execute(pool)
        .await?;
    sqlx::query("VACUUM").execute(pool).await?;
    let _ = sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
        .execute(pool)
        .await;
    Ok(())
}

const MAX_PR_PRESET_NAME_LEN: usize = 80;
const MAX_PR_VIEW_SCOPE_LEN: usize = 200;

fn validate_pr_preset_name(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("Preset name cannot be empty".to_string());
    }
    if trimmed.chars().count() > MAX_PR_PRESET_NAME_LEN {
        return Err(format!(
            "Preset name must be at most {} characters",
            MAX_PR_PRESET_NAME_LEN
        ));
    }
    Ok(trimmed.to_string())
}

fn validate_pr_view_scope(scope_key: &str) -> Result<String, String> {
    let trimmed = scope_key.trim();
    if trimmed.is_empty() {
        return Err("Scope key cannot be empty".to_string());
    }
    if trimmed.chars().count() > MAX_PR_VIEW_SCOPE_LEN {
        return Err(format!(
            "Scope key must be at most {} characters",
            MAX_PR_VIEW_SCOPE_LEN
        ));
    }
    Ok(trimmed.to_string())
}

fn parse_pr_filter_state_json(raw: &str) -> crate::models::PrFilterState {
    serde_json::from_str::<crate::models::PrFilterState>(raw)
        .unwrap_or_default()
        .sanitized()
}

pub async fn get_pr_view_state(
    db: &Db,
    scope_key: &str,
) -> Result<Option<crate::models::PrViewState>, String> {
    let scope_key = validate_pr_view_scope(scope_key)?;
    let row: Option<(String, String, Option<String>, chrono::DateTime<chrono::Utc>)> =
        sqlx::query_as(
            "SELECT scope_key, filters_json, active_preset_id, updated_at
             FROM pr_view_states
             WHERE scope_key = ?",
        )
        .bind(&scope_key)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?;

    Ok(row.map(|(scope_key, filters_json, active_preset_id, updated_at)| {
        crate::models::PrViewState {
            scope_key,
            filters: parse_pr_filter_state_json(&filters_json),
            active_preset_id,
            updated_at,
        }
    }))
}

pub async fn save_pr_view_state(
    db: &Db,
    scope_key: &str,
    filters: crate::models::PrFilterState,
    active_preset_id: Option<String>,
) -> Result<crate::models::PrViewState, String> {
    let scope_key = validate_pr_view_scope(scope_key)?;
    let filters = filters.sanitized();
    let filters_json = serde_json::to_string(&filters).map_err(|e| e.to_string())?;

    let normalized_preset_id = match active_preset_id {
        Some(raw_id) => {
            let trimmed = raw_id.trim();
            if trimmed.is_empty() {
                None
            } else {
                let exists: Option<(String,)> =
                    sqlx::query_as("SELECT id FROM pr_filter_presets WHERE id = ?")
                        .bind(trimmed)
                        .fetch_optional(db)
                        .await
                        .map_err(|e| e.to_string())?;
                exists.map(|(id,)| id)
            }
        }
        None => None,
    };

    let now = chrono::Utc::now();
    sqlx::query(
        "INSERT INTO pr_view_states (scope_key, filters_json, active_preset_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
             filters_json = excluded.filters_json,
             active_preset_id = excluded.active_preset_id,
             updated_at = excluded.updated_at",
    )
    .bind(&scope_key)
    .bind(&filters_json)
    .bind(&normalized_preset_id)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    Ok(crate::models::PrViewState {
        scope_key,
        filters,
        active_preset_id: normalized_preset_id,
        updated_at: now,
    })
}

pub async fn list_pr_filter_presets(
    db: &Db,
) -> Result<Vec<crate::models::PrFilterPreset>, String> {
    let rows: Vec<(
        String,
        String,
        String,
        chrono::DateTime<chrono::Utc>,
        chrono::DateTime<chrono::Utc>,
    )> = sqlx::query_as(
        "SELECT id, name, filters_json, created_at, updated_at
         FROM pr_filter_presets
         ORDER BY name COLLATE NOCASE ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    Ok(rows
        .into_iter()
        .map(|(id, name, filters_json, created_at, updated_at)| {
            crate::models::PrFilterPreset {
                id,
                name,
                filters: parse_pr_filter_state_json(&filters_json),
                created_at,
                updated_at,
            }
        })
        .collect())
}

pub async fn create_pr_filter_preset(
    db: &Db,
    name: &str,
    filters: crate::models::PrFilterState,
) -> Result<crate::models::PrFilterPreset, String> {
    let name = validate_pr_preset_name(name)?;
    let filters = filters.sanitized();
    let filters_json = serde_json::to_string(&filters).map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();

    sqlx::query(
        "INSERT INTO pr_filter_presets (id, name, filters_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&name)
    .bind(&filters_json)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("UNIQUE") {
            format!("A preset named '{}' already exists", name)
        } else {
            msg
        }
    })?;

    Ok(crate::models::PrFilterPreset {
        id,
        name,
        filters,
        created_at: now,
        updated_at: now,
    })
}

pub async fn update_pr_filter_preset(
    db: &Db,
    id: &str,
    name: &str,
    filters: crate::models::PrFilterState,
) -> Result<crate::models::PrFilterPreset, String> {
    let name = validate_pr_preset_name(name)?;
    let filters = filters.sanitized();
    let filters_json = serde_json::to_string(&filters).map_err(|e| e.to_string())?;
    let now = chrono::Utc::now();

    let result = sqlx::query(
        "UPDATE pr_filter_presets
         SET name = ?, filters_json = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&name)
    .bind(&filters_json)
    .bind(now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("UNIQUE") {
            format!("A preset named '{}' already exists", name)
        } else {
            msg
        }
    })?;

    if result.rows_affected() == 0 {
        return Err("Preset not found".to_string());
    }

    let (id, name, filters_json, created_at, updated_at): (
        String,
        String,
        String,
        chrono::DateTime<chrono::Utc>,
        chrono::DateTime<chrono::Utc>,
    ) = sqlx::query_as(
        "SELECT id, name, filters_json, created_at, updated_at
         FROM pr_filter_presets
         WHERE id = ?",
    )
    .bind(id)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())?;

    Ok(crate::models::PrFilterPreset {
        id,
        name,
        filters: parse_pr_filter_state_json(&filters_json),
        created_at,
        updated_at,
    })
}

pub async fn delete_pr_filter_preset(db: &Db, id: &str) -> Result<(), String> {
    sqlx::query("DELETE FROM pr_filter_presets WHERE id = ?")
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn parse_issue_filter_state_json(raw: &str) -> crate::models::IssueFilterState {
    serde_json::from_str::<crate::models::IssueFilterState>(raw)
        .unwrap_or_default()
        .sanitized()
}

pub async fn get_issue_view_state(
    db: &Db,
    scope_key: &str,
) -> Result<Option<crate::models::IssueViewState>, String> {
    let scope_key = validate_pr_view_scope(scope_key)?;
    let row: Option<(String, String, Option<String>, chrono::DateTime<chrono::Utc>)> =
        sqlx::query_as(
            "SELECT scope_key, filters_json, active_preset_id, updated_at
             FROM issue_view_states
             WHERE scope_key = ?",
        )
        .bind(&scope_key)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?;

    Ok(row.map(|(scope_key, filters_json, active_preset_id, updated_at)| {
        crate::models::IssueViewState {
            scope_key,
            filters: parse_issue_filter_state_json(&filters_json),
            active_preset_id,
            updated_at,
        }
    }))
}

pub async fn save_issue_view_state(
    db: &Db,
    scope_key: &str,
    filters: crate::models::IssueFilterState,
    active_preset_id: Option<String>,
) -> Result<crate::models::IssueViewState, String> {
    let scope_key = validate_pr_view_scope(scope_key)?;
    let filters = filters.sanitized();
    let filters_json = serde_json::to_string(&filters).map_err(|e| e.to_string())?;

    let normalized_preset_id = match active_preset_id {
        Some(raw_id) => {
            let trimmed = raw_id.trim();
            if trimmed.is_empty() {
                None
            } else {
                let exists: Option<(String,)> =
                    sqlx::query_as("SELECT id FROM issue_filter_presets WHERE id = ?")
                        .bind(trimmed)
                        .fetch_optional(db)
                        .await
                        .map_err(|e| e.to_string())?;
                exists.map(|(id,)| id)
            }
        }
        None => None,
    };

    let now = chrono::Utc::now();
    sqlx::query(
        "INSERT INTO issue_view_states (scope_key, filters_json, active_preset_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
             filters_json = excluded.filters_json,
             active_preset_id = excluded.active_preset_id,
             updated_at = excluded.updated_at",
    )
    .bind(&scope_key)
    .bind(&filters_json)
    .bind(&normalized_preset_id)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    Ok(crate::models::IssueViewState {
        scope_key,
        filters,
        active_preset_id: normalized_preset_id,
        updated_at: now,
    })
}

pub async fn list_issue_filter_presets(
    db: &Db,
) -> Result<Vec<crate::models::IssueFilterPreset>, String> {
    let rows: Vec<(
        String,
        String,
        String,
        chrono::DateTime<chrono::Utc>,
        chrono::DateTime<chrono::Utc>,
    )> = sqlx::query_as(
        "SELECT id, name, filters_json, created_at, updated_at
         FROM issue_filter_presets
         ORDER BY name COLLATE NOCASE ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    Ok(rows
        .into_iter()
        .map(|(id, name, filters_json, created_at, updated_at)| {
            crate::models::IssueFilterPreset {
                id,
                name,
                filters: parse_issue_filter_state_json(&filters_json),
                created_at,
                updated_at,
            }
        })
        .collect())
}

pub async fn create_issue_filter_preset(
    db: &Db,
    name: &str,
    filters: crate::models::IssueFilterState,
) -> Result<crate::models::IssueFilterPreset, String> {
    let name = validate_pr_preset_name(name)?;
    let filters = filters.sanitized();
    let filters_json = serde_json::to_string(&filters).map_err(|e| e.to_string())?;
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();

    sqlx::query(
        "INSERT INTO issue_filter_presets (id, name, filters_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&name)
    .bind(&filters_json)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("UNIQUE") {
            format!("A preset named '{}' already exists", name)
        } else {
            msg
        }
    })?;

    Ok(crate::models::IssueFilterPreset {
        id,
        name,
        filters,
        created_at: now,
        updated_at: now,
    })
}

pub async fn update_issue_filter_preset(
    db: &Db,
    id: &str,
    name: &str,
    filters: crate::models::IssueFilterState,
) -> Result<crate::models::IssueFilterPreset, String> {
    let name = validate_pr_preset_name(name)?;
    let filters = filters.sanitized();
    let filters_json = serde_json::to_string(&filters).map_err(|e| e.to_string())?;
    let now = chrono::Utc::now();

    let result = sqlx::query(
        "UPDATE issue_filter_presets
         SET name = ?, filters_json = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&name)
    .bind(&filters_json)
    .bind(now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("UNIQUE") {
            format!("A preset named '{}' already exists", name)
        } else {
            msg
        }
    })?;

    if result.rows_affected() == 0 {
        return Err("Preset not found".to_string());
    }

    let (id, name, filters_json, created_at, updated_at): (
        String,
        String,
        String,
        chrono::DateTime<chrono::Utc>,
        chrono::DateTime<chrono::Utc>,
    ) = sqlx::query_as(
        "SELECT id, name, filters_json, created_at, updated_at
         FROM issue_filter_presets
         WHERE id = ?",
    )
    .bind(id)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())?;

    Ok(crate::models::IssueFilterPreset {
        id,
        name,
        filters: parse_issue_filter_state_json(&filters_json),
        created_at,
        updated_at,
    })
}

pub async fn delete_issue_filter_preset(db: &Db, id: &str) -> Result<(), String> {
    sqlx::query("DELETE FROM issue_filter_presets WHERE id = ?")
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Full-text session & message search (SQLite FTS5)
// ---------------------------------------------------------------------------

pub fn build_fts5_query(raw: &str) -> Option<String> {
    let mut terms: Vec<String> = Vec::new();
    for token in raw.split_whitespace() {
        let cleaned = token.trim();
        if cleaned.is_empty() {
            continue;
        }
        // Keep tokens that contain at least one alphanumeric character so
        // punctuation-only fragments don't fail or match nothing unexpectedly.
        if !cleaned.chars().any(|c| c.is_alphanumeric()) {
            continue;
        }
        let escaped = cleaned.replace('"', "\"\"");
        terms.push(format!("\"{}\"*", escaped));
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" "))
    }
}

pub async fn search_sessions_fts(
    db: &Db,
    raw_query: &str,
    limit: Option<u32>,
) -> Result<Vec<crate::models::SessionSearchHit>, String> {
    let Some(fts_query) = build_fts5_query(raw_query) else {
        return Ok(Vec::new());
    };
    let max_results = limit.unwrap_or(25).clamp(1, 100) as i64;

    // 1) Ranked message content matches
    let message_rows: Vec<(
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        String,
        String,
        f64,
        chrono::DateTime<chrono::Utc>,
    )> = sqlx::query_as(
        "SELECT
            s.id,
            s.title,
            s.project_id,
            p.name,
            mf.message_id,
            mf.role,
            snippet(messages_fts, 3, '<<HL>>', '<</HL>>', '…', 20) AS snippet,
            bm25(messages_fts) AS rank,
            m.created_at
         FROM messages_fts mf
         JOIN messages m ON m.id = mf.message_id
         JOIN sessions s ON s.id = mf.session_id
         LEFT JOIN projects p ON p.id = s.project_id
         WHERE messages_fts MATCH ?
           AND s.parent_session_id IS NULL
         ORDER BY rank ASC, m.created_at DESC
         LIMIT ?",
    )
    .bind(&fts_query)
    .bind(max_results)
    .fetch_all(db)
    .await
    .map_err(|e| format!("FTS5 message search failed: {}", e))?;

    // 2) Ranked session title matches
    let title_rows: Vec<(
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        f64,
        chrono::DateTime<chrono::Utc>,
    )> = sqlx::query_as(
        "SELECT
            s.id,
            s.title,
            s.project_id,
            p.name,
            snippet(sessions_fts, 1, '<<HL>>', '<</HL>>', '…', 16) AS snippet,
            bm25(sessions_fts) AS rank,
            s.updated_at
         FROM sessions_fts sf
         JOIN sessions s ON s.id = sf.session_id
         LEFT JOIN projects p ON p.id = s.project_id
         WHERE sessions_fts MATCH ?
           AND s.parent_session_id IS NULL
         ORDER BY rank ASC, s.updated_at DESC
         LIMIT ?",
    )
    .bind(&fts_query)
    .bind(max_results)
    .fetch_all(db)
    .await
    .map_err(|e| format!("FTS5 title search failed: {}", e))?;

    let mut hits: Vec<crate::models::SessionSearchHit> =
        Vec::with_capacity(message_rows.len() + title_rows.len());
    let mut sessions_with_message_hits = std::collections::HashSet::new();

    for (
        session_id,
        session_title,
        project_id,
        project_name,
        message_id,
        message_role,
        snippet,
        rank,
        created_at,
    ) in message_rows
    {
        sessions_with_message_hits.insert(session_id.clone());
        hits.push(crate::models::SessionSearchHit {
            session_id,
            session_title,
            project_id,
            project_name,
            message_id: Some(message_id),
            message_role: Some(message_role),
            snippet,
            match_kind: "message".to_string(),
            rank,
            created_at,
        });
    }

    for (session_id, session_title, project_id, project_name, snippet, rank, created_at) in
        title_rows
    {
        if sessions_with_message_hits.contains(&session_id) {
            continue;
        }
        hits.push(crate::models::SessionSearchHit {
            session_id,
            session_title,
            project_id,
            project_name,
            message_id: None,
            message_role: None,
            snippet,
            match_kind: "title".to_string(),
            rank,
            created_at,
        });
    }

    hits.sort_by(|a, b| {
        a.rank
            .partial_cmp(&b.rank)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.created_at.cmp(&a.created_at))
    });
    hits.truncate(max_results as usize);
    Ok(hits)
}

// ---------------------------------------------------------------------------
// Conversation tags CRUD
// ---------------------------------------------------------------------------

pub fn sanitize_tag_color(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() == 7
        && trimmed.starts_with('#')
        && trimmed[1..].chars().all(|c| c.is_ascii_hexdigit())
    {
        trimmed.to_ascii_lowercase()
    } else {
        "#3b82f6".to_string()
    }
}

fn validate_tag_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Tag name cannot be empty".to_string());
    }
    if trimmed.chars().count() > 40 {
        return Err("Tag name must be 40 characters or fewer".to_string());
    }
    Ok(trimmed.to_string())
}

pub async fn list_tags(db: &Db) -> Result<Vec<crate::models::Tag>, String> {
    sqlx::query_as::<_, crate::models::Tag>(
        "SELECT id, name, color, created_at, updated_at
         FROM tags
         ORDER BY name COLLATE NOCASE ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn create_tag(
    db: &Db,
    name: &str,
    color: &str,
) -> Result<crate::models::Tag, String> {
    let clean_name = validate_tag_name(name)?;
    let clean_color = sanitize_tag_color(color);
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now();

    sqlx::query(
        "INSERT INTO tags (id, name, color, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&clean_name)
    .bind(&clean_color)
    .bind(now)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("UNIQUE") {
            format!("A tag named \"{}\" already exists", clean_name)
        } else {
            msg
        }
    })?;

    Ok(crate::models::Tag {
        id,
        name: clean_name,
        color: clean_color,
        created_at: now,
        updated_at: now,
    })
}

pub async fn update_tag(
    db: &Db,
    id: &str,
    name: &str,
    color: &str,
) -> Result<crate::models::Tag, String> {
    let clean_name = validate_tag_name(name)?;
    let clean_color = sanitize_tag_color(color);
    let now = chrono::Utc::now();

    let result = sqlx::query(
        "UPDATE tags SET name = ?, color = ?, updated_at = ? WHERE id = ?",
    )
    .bind(&clean_name)
    .bind(&clean_color)
    .bind(now)
    .bind(id)
    .execute(db)
    .await
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("UNIQUE") {
            format!("A tag named \"{}\" already exists", clean_name)
        } else {
            msg
        }
    })?;

    if result.rows_affected() == 0 {
        return Err(format!("Tag not found: {}", id));
    }

    sqlx::query_as::<_, crate::models::Tag>(
        "SELECT id, name, color, created_at, updated_at FROM tags WHERE id = ?",
    )
    .bind(id)
    .fetch_one(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn delete_tag(db: &Db, id: &str) -> Result<(), String> {
    sqlx::query("DELETE FROM tags WHERE id = ?")
        .bind(id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub async fn list_all_session_tags(
    db: &Db,
) -> Result<Vec<crate::models::SessionTagAssignment>, String> {
    sqlx::query_as::<_, crate::models::SessionTagAssignment>(
        "SELECT st.session_id, st.tag_id
         FROM session_tags st
         JOIN tags t ON t.id = st.tag_id
         ORDER BY t.name COLLATE NOCASE ASC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn list_tags_for_session(
    db: &Db,
    session_id: &str,
) -> Result<Vec<crate::models::Tag>, String> {
    sqlx::query_as::<_, crate::models::Tag>(
        "SELECT t.id, t.name, t.color, t.created_at, t.updated_at
         FROM tags t
         JOIN session_tags st ON st.tag_id = t.id
         WHERE st.session_id = ?
         ORDER BY t.name COLLATE NOCASE ASC",
    )
    .bind(session_id)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}

pub async fn add_tag_to_session(
    db: &Db,
    session_id: &str,
    tag_id: &str,
) -> Result<Vec<crate::models::Tag>, String> {
    sqlx::query(
        "INSERT OR IGNORE INTO session_tags (session_id, tag_id, created_at)
         VALUES (?, ?, ?)",
    )
    .bind(session_id)
    .bind(tag_id)
    .bind(chrono::Utc::now())
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    list_tags_for_session(db, session_id).await
}

pub async fn remove_tag_from_session(
    db: &Db,
    session_id: &str,
    tag_id: &str,
) -> Result<Vec<crate::models::Tag>, String> {
    sqlx::query("DELETE FROM session_tags WHERE session_id = ? AND tag_id = ?")
        .bind(session_id)
        .bind(tag_id)
        .execute(db)
        .await
        .map_err(|e| e.to_string())?;

    list_tags_for_session(db, session_id).await
}

pub async fn set_session_tags(
    db: &Db,
    session_id: &str,
    tag_ids: &[String],
) -> Result<Vec<crate::models::Tag>, String> {
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;
    sqlx::query("DELETE FROM session_tags WHERE session_id = ?")
        .bind(session_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;

    let now = chrono::Utc::now();
    for tag_id in tag_ids {
        let trimmed = tag_id.trim();
        if trimmed.is_empty() {
            continue;
        }
        sqlx::query(
            "INSERT OR IGNORE INTO session_tags (session_id, tag_id, created_at)
             VALUES (?, ?, ?)",
        )
        .bind(session_id)
        .bind(trimmed)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(|e| e.to_string())?;
    }

    tx.commit().await.map_err(|e| e.to_string())?;
    list_tags_for_session(db, session_id).await
}

// ---------------------------------------------------------------------------
// Project Mission Control Metadata & Ordering
// ---------------------------------------------------------------------------

fn normalize_optional_trimmed(value: Option<String>) -> Option<String> {
    value
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub async fn get_project_lifecycle_status(db: &Db, project_id: &str) -> Result<String, String> {
    let status: Option<String> =
        sqlx::query_scalar("SELECT lifecycle_status FROM projects WHERE id = ?")
            .bind(project_id)
            .fetch_optional(db)
            .await
            .map_err(|e| e.to_string())?;
    Ok(status.unwrap_or_else(|| crate::models::PROJECT_LIFECYCLE_ACTIVE.to_string()))
}

pub async fn is_project_active(db: &Db, project_id: &str) -> Result<bool, String> {
    let status = get_project_lifecycle_status(db, project_id).await?;
    Ok(status == crate::models::PROJECT_LIFECYCLE_ACTIVE)
}

pub async fn update_project_metadata(
    db: &Db,
    project_id: &str,
    input: crate::models::UpdateProjectMetadataInput,
) -> Result<crate::models::Project, String> {
    let existing = sqlx::query_as::<_, crate::models::Project>(
        "SELECT * FROM projects WHERE id = ?",
    )
    .bind(project_id)
    .fetch_optional(db)
    .await
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("Project '{}' not found", project_id))?;

    let lifecycle_status = match input.lifecycle_status {
        Some(ref raw) => crate::models::normalize_project_lifecycle_status(raw)?,
        None => existing.lifecycle_status,
    };
    let pinned = input.pinned.unwrap_or(existing.pinned);
    let group_name = match input.group_name {
        Some(opt) => normalize_optional_trimmed(opt),
        None => existing.group_name,
    };
    let sort_order = input.sort_order.unwrap_or(existing.sort_order);
    let accent_color = match input.accent_color {
        Some(opt) => normalize_optional_trimmed(opt),
        None => existing.accent_color,
    };

    let now = chrono::Utc::now();
    sqlx::query(
        "UPDATE projects
         SET lifecycle_status = ?, pinned = ?, group_name = ?, sort_order = ?, accent_color = ?, updated_at = ?
         WHERE id = ?",
    )
    .bind(&lifecycle_status)
    .bind(pinned)
    .bind(&group_name)
    .bind(sort_order)
    .bind(&accent_color)
    .bind(now)
    .bind(project_id)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;

    sqlx::query_as::<_, crate::models::Project>("SELECT * FROM projects WHERE id = ?")
        .bind(project_id)
        .fetch_one(db)
        .await
        .map_err(|e| e.to_string())
}

pub async fn reorder_projects(
    db: &Db,
    project_ids: &[String],
) -> Result<Vec<crate::models::Project>, String> {
    let mut tx = db.begin().await.map_err(|e| e.to_string())?;
    for (idx, project_id) in project_ids.iter().enumerate() {
        let trimmed = project_id.trim();
        if trimmed.is_empty() {
            continue;
        }
        sqlx::query("UPDATE projects SET sort_order = ? WHERE id = ?")
            .bind(idx as i64)
            .bind(trimmed)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
    }
    tx.commit().await.map_err(|e| e.to_string())?;

    sqlx::query_as::<_, crate::models::Project>(
        "SELECT * FROM projects ORDER BY pinned DESC, sort_order ASC, updated_at DESC",
    )
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())
}
