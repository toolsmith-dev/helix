use std::collections::BTreeSet;

use async_trait::async_trait;
use chrono::Utc;
use sqlx::{query, query_as};
use uuid::Uuid;

use crate::db::Db;

use super::{
    MemoryCapabilities, MemoryHealth, MemoryItem, MemoryProvider, MemoryReflectResult, MemoryScope,
    MAX_LIST_ITEMS_MAX, MAX_RECALL_ITEMS_MAX,
};

pub struct LocalSqliteMemoryProvider {
    db: Db,
}

impl LocalSqliteMemoryProvider {
    pub fn new(db: Db) -> Self {
        Self { db }
    }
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

impl MemoryRow {
    fn parsed_tags(&self) -> Vec<String> {
        serde_json::from_str(&self.tags).unwrap_or_default()
    }

    fn into_item(self, score: Option<f64>) -> MemoryItem {
        let tags = self.parsed_tags();
        MemoryItem {
            id: self.id,
            scope: self.scope,
            project_id: self.project_id,
            content: self.content,
            tags,
            source: self.source,
            pinned: self.pinned != 0,
            score,
            created_at: self.created_at,
            updated_at: self.updated_at,
            document_id: None,
        }
    }
}

enum ValidLocalScope<'a> {
    Global,
    Project(&'a str),
}

fn validate_local_scope(scope: &MemoryScope) -> Result<ValidLocalScope<'_>, String> {
    match scope.scope.trim().to_ascii_lowercase().as_str() {
        "global" => Ok(ValidLocalScope::Global),
        "project" => {
            let pid = scope
                .project_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "Project memory scope requires a non-empty projectId".to_string())?;
            Ok(ValidLocalScope::Project(pid))
        }
        other => Err(format!(
            "Invalid memory scope '{}': expected 'global' or 'project'",
            other
        )),
    }
}

fn tokenize(s: &str) -> BTreeSet<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() >= 2)
        .map(String::from)
        .collect()
}

fn build_searchable_haystack(content: &str, tags: &[String]) -> String {
    if tags.is_empty() {
        content.to_lowercase()
    } else {
        format!("{} {}", content, tags.join(" ")).to_lowercase()
    }
}

#[async_trait]
impl MemoryProvider for LocalSqliteMemoryProvider {
    fn id(&self) -> &'static str {
        "local"
    }

    fn name(&self) -> &'static str {
        "Local SQLite"
    }

    fn capabilities(&self) -> MemoryCapabilities {
        MemoryCapabilities {
            supports_reflect: true,
            supports_graph: false,
            supports_list: true,
            supports_forget: true,
            supports_clear: true,
            supports_pin: true,
        }
    }

    async fn health_check(&self) -> MemoryHealth {
        match query("SELECT 1").execute(&self.db).await {
            Ok(_) => MemoryHealth {
                ok: true,
                provider: "local".to_string(),
                message: "Local SQLite memory store is ready.".to_string(),
            },
            Err(e) => MemoryHealth {
                ok: false,
                provider: "local".to_string(),
                message: format!("SQLite error: {}", e),
            },
        }
    }

    async fn retain(
        &self,
        scope: &MemoryScope,
        content: String,
        tags: Vec<String>,
        source: String,
        pinned: bool,
    ) -> Result<MemoryItem, String> {
        let valid_scope = validate_local_scope(scope)?;
        let trimmed = content.trim();
        if trimmed.is_empty() {
            return Err("Memory content cannot be empty".to_string());
        }
        let id = Uuid::new_v4().to_string();
        let now = Utc::now().to_rfc3339();
        let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string());
        let (normalized_scope, pid) = match valid_scope {
            ValidLocalScope::Project(pid) => ("project", Some(pid.to_string())),
            ValidLocalScope::Global => ("global", None),
        };

        query(
            "INSERT INTO memories (id, scope, project_id, content, tags, source, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(normalized_scope)
        .bind(&pid)
        .bind(trimmed)
        .bind(&tags_json)
        .bind(&source)
        .bind(if pinned { 1i64 } else { 0i64 })
        .bind(&now)
        .bind(&now)
        .execute(&self.db)
        .await
        .map_err(|e| e.to_string())?;

        Ok(MemoryItem {
            id,
            scope: normalized_scope.to_string(),
            project_id: pid,
            content: trimmed.to_string(),
            tags,
            source,
            pinned,
            score: None,
            created_at: now.clone(),
            updated_at: now,
            document_id: None,
        })
    }

    async fn recall(
        &self,
        scope: &MemoryScope,
        query_text: &str,
        limit: usize,
    ) -> Result<Vec<MemoryItem>, String> {
        let q_lower = query_text.trim().to_lowercase();
        if q_lower.is_empty() {
            return Err("Recall query cannot be empty".to_string());
        }
        let rows = self.fetch_scope_rows(scope).await?;
        let tokens = tokenize(query_text);

        let mut scored: Vec<(f64, bool, MemoryItem)> = rows
            .into_iter()
            .filter_map(|row| {
                let parsed_tags = row.parsed_tags();
                let hay = build_searchable_haystack(&row.content, &parsed_tags);
                let mut score = 0.0f64;
                if hay.contains(&q_lower) {
                    score += 3.0;
                }
                if !tokens.is_empty() {
                    let matched = tokens.iter().filter(|tok| hay.contains(tok.as_str())).count();
                    if matched > 0 {
                        score += 2.0 * (matched as f64) / (tokens.len() as f64);
                    }
                }
                if score > 0.0 {
                    let is_pinned = row.pinned != 0;
                    Some((score, is_pinned, row.into_item(Some(score))))
                } else {
                    None
                }
            })
            .collect();

        // Sort strictly by relevance score first; pinned status is only a tie-breaker.
        scored.sort_by(|a, b| {
            b.0.partial_cmp(&a.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| b.2.updated_at.cmp(&a.2.updated_at))
        });

        let capped = limit.clamp(1, MAX_RECALL_ITEMS_MAX);
        Ok(scored
            .into_iter()
            .take(capped)
            .map(|(_, _, item)| item)
            .collect())
    }

    async fn reflect(
        &self,
        scope: &MemoryScope,
        query_text: &str,
    ) -> Result<MemoryReflectResult, String> {
        let matches = self.recall(scope, query_text, 5).await?;
        if matches.is_empty() {
            return Ok(MemoryReflectResult {
                text: "No matching memories found in local store.".to_string(),
                based_on: Vec::new(),
            });
        }
        let bullets: Vec<String> = matches.iter().map(|m| format!("- {}", m.content)).collect();
        let ids: Vec<String> = matches.iter().map(|m| m.id.clone()).collect();
        Ok(MemoryReflectResult {
            text: format!("Relevant local memories:\n{}", bullets.join("\n")),
            based_on: ids,
        })
    }

    async fn list(
        &self,
        scope: &MemoryScope,
        query_text: Option<&str>,
        limit: usize,
    ) -> Result<Vec<MemoryItem>, String> {
        let rows = self.fetch_scope_rows(scope).await?;
        let needle = query_text
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_lowercase());

        let capped = limit.clamp(1, MAX_LIST_ITEMS_MAX);
        let items: Vec<MemoryItem> = rows
            .into_iter()
            .filter(|row| match &needle {
                Some(n) => {
                    let parsed_tags = row.parsed_tags();
                    build_searchable_haystack(&row.content, &parsed_tags).contains(n)
                }
                None => true,
            })
            .take(capped)
            .map(|row| row.into_item(None))
            .collect();
        Ok(items)
    }

    async fn set_pinned(
        &self,
        scope: &MemoryScope,
        id: &str,
        pinned: bool,
    ) -> Result<MemoryItem, String> {
        let valid_scope = validate_local_scope(scope)?;
        let now = Utc::now().to_rfc3339();
        let res = match valid_scope {
            ValidLocalScope::Project(pid) => query(
                "UPDATE memories SET pinned = ?, updated_at = ? WHERE id = ? AND scope = 'project' AND project_id = ?",
            )
            .bind(if pinned { 1i64 } else { 0i64 })
            .bind(&now)
            .bind(id)
            .bind(pid)
            .execute(&self.db)
            .await
            .map_err(|e| e.to_string())?,
            ValidLocalScope::Global => query(
                "UPDATE memories SET pinned = ?, updated_at = ? WHERE id = ? AND scope = 'global'",
            )
            .bind(if pinned { 1i64 } else { 0i64 })
            .bind(&now)
            .bind(id)
            .execute(&self.db)
            .await
            .map_err(|e| e.to_string())?,
        };

        if res.rows_affected() == 0 {
            return Err(format!("Memory '{}' not found in this scope", id));
        }

        let row = query_as::<_, MemoryRow>("SELECT * FROM memories WHERE id = ?")
            .bind(id)
            .fetch_optional(&self.db)
            .await
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("Memory '{}' not found in this scope", id))?;
        Ok(row.into_item(None))
    }

    async fn forget(&self, scope: &MemoryScope, id: &str) -> Result<(), String> {
        let valid_scope = validate_local_scope(scope)?;
        let res = match valid_scope {
            ValidLocalScope::Project(pid) => {
                query("DELETE FROM memories WHERE id = ? AND scope = 'project' AND project_id = ?")
                    .bind(id)
                    .bind(pid)
                    .execute(&self.db)
                    .await
                    .map_err(|e| e.to_string())?
            }
            ValidLocalScope::Global => {
                query("DELETE FROM memories WHERE id = ? AND scope = 'global'")
                    .bind(id)
                    .execute(&self.db)
                    .await
                    .map_err(|e| e.to_string())?
            }
        };
        if res.rows_affected() == 0 {
            return Err(format!("Memory '{}' not found in this scope", id));
        }
        Ok(())
    }

    async fn clear(&self, scope: &MemoryScope) -> Result<usize, String> {
        let valid_scope = validate_local_scope(scope)?;
        let res = match valid_scope {
            ValidLocalScope::Project(pid) => {
                query("DELETE FROM memories WHERE scope = 'project' AND project_id = ?")
                    .bind(pid)
                    .execute(&self.db)
                    .await
                    .map_err(|e| e.to_string())?
            }
            ValidLocalScope::Global => query("DELETE FROM memories WHERE scope = 'global'")
                .execute(&self.db)
                .await
                .map_err(|e| e.to_string())?,
        };
        Ok(res.rows_affected() as usize)
    }
}

impl LocalSqliteMemoryProvider {
    async fn fetch_scope_rows(&self, scope: &MemoryScope) -> Result<Vec<MemoryRow>, String> {
        match validate_local_scope(scope)? {
            ValidLocalScope::Project(pid) => query_as::<_, MemoryRow>(
                "SELECT * FROM memories WHERE (scope = 'project' AND project_id = ?) OR scope = 'global' ORDER BY pinned DESC, updated_at DESC LIMIT 2000",
            )
            .bind(pid)
            .fetch_all(&self.db)
            .await
            .map_err(|e| e.to_string()),
            ValidLocalScope::Global => query_as::<_, MemoryRow>(
                "SELECT * FROM memories WHERE scope = 'global' ORDER BY pinned DESC, updated_at DESC LIMIT 2000",
            )
            .fetch_all(&self.db)
            .await
            .map_err(|e| e.to_string()),
        }
    }
}
