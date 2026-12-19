use std::error::Error as StdError;
use std::sync::OnceLock;
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use super::{
    validate_hindsight_base_url, validate_path_segment, HindsightBank, MemoryCapabilities,
    MemoryConfig, MemoryHealth, MemoryItem, MemoryProvider, MemoryReflectResult, MemoryScope,
    MAX_LIST_ITEMS_MAX, MAX_RECALL_ITEMS_MAX,
};

pub const HINDSIGHT_CLEAR_DISABLED_MSG: &str =
    "Clearing a Hindsight bank from Helix is disabled because banks can be shared with other agents. Use the Hindsight UI.";

static SHARED_HTTP_CLIENT: OnceLock<Client> = OnceLock::new();

fn shared_http_client() -> &'static Client {
    SHARED_HTTP_CLIENT.get_or_init(|| {
        Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| Client::new())
    })
}

fn truncate_error_body(raw: &str) -> String {
    let one_line: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut out: String = one_line.chars().take(300).collect();
    if one_line.chars().count() > 300 {
        out.push('…');
    }
    out
}

fn root_cause(err: &dyn StdError) -> String {
    let mut cur: &dyn StdError = err;
    while let Some(src) = cur.source() {
        cur = src;
    }
    cur.to_string()
}

fn describe_reqwest_error(err: &reqwest::Error, op: &str, timeout: Duration) -> String {
    if err.is_timeout() {
        return format!("Hindsight {} timed out after {}s", op, timeout.as_secs());
    }
    if err.is_connect() {
        return format!("Hindsight {}: cannot connect to server ({})", op, root_cause(err));
    }
    format!("Hindsight {} failed: {}", op, root_cause(err))
}

#[derive(Serialize)]
struct RecallRequestBody<'a> {
    query: &'a str,
    budget: &'a str,
    max_tokens: u32,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tags_match: Option<&'a str>,
}

#[derive(Deserialize)]
struct RecallScores {
    #[serde(rename = "final")]
    final_score: Option<f64>,
}

#[derive(Deserialize)]
struct RecallHit {
    id: Option<String>,
    text: Option<String>,
    content: Option<String>,
    fact: Option<String>,
    mentioned_at: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
    document_id: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    scores: Option<RecallScores>,
    score: Option<f64>,
}

#[derive(Deserialize)]
struct RecallResponseBody {
    #[serde(default)]
    results: Vec<RecallHit>,
}

#[derive(Deserialize)]
struct ListMemoryUnit {
    id: Option<String>,
    text: Option<String>,
    content: Option<String>,
    fact: Option<String>,
    date: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
    document_id: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Deserialize)]
struct ListMemoryUnitsResponse {
    #[serde(default)]
    items: Vec<ListMemoryUnit>,
    #[serde(default)]
    results: Vec<ListMemoryUnit>,
    #[serde(default)]
    memories: Vec<ListMemoryUnit>,
}

#[derive(Deserialize)]
struct ReflectFactItem {
    text: Option<String>,
    id: Option<String>,
}

#[derive(Deserialize)]
struct ReflectBasedOnObj {
    #[serde(default)]
    memories: Vec<ReflectFactItem>,
}

pub struct HindsightMemoryProvider {
    config: MemoryConfig,
}

impl HindsightMemoryProvider {
    pub fn new(config: MemoryConfig) -> Self {
        Self {
            config: config.normalized(),
        }
    }

    fn request_timeout(&self) -> Duration {
        Duration::from_secs(self.config.hindsight_timeouts.request_secs)
    }

    fn recall_timeout(&self) -> Duration {
        Duration::from_secs(self.config.hindsight_timeouts.recall_secs)
    }

    fn retain_timeout(&self) -> Duration {
        Duration::from_secs(self.config.hindsight_timeouts.retain_secs)
    }

    fn reflect_timeout(&self) -> Duration {
        Duration::from_secs(self.config.hindsight_timeouts.reflect_secs)
    }

    fn build_url(&self, segments: &[&str]) -> Result<Url, String> {
        let base = validate_hindsight_base_url(&self.config.hindsight_base_url)?;
        let mut url = Url::parse(&base).map_err(|e| format!("Invalid Hindsight Base URL: {}", e))?;
        {
            let mut path = url
                .path_segments_mut()
                .map_err(|_| "Hindsight Base URL cannot be a base".to_string())?;
            path.pop_if_empty();
            for raw in segments {
                let seg = raw.trim();
                if seg.is_empty() || seg == "." || seg == ".." {
                    return Err(format!("Invalid Hindsight URL path segment '{}'", raw));
                }
                // `Url::path_segments_mut().push` percent-encodes '/', '?', '#', '%', spaces, etc.
                path.push(seg);
            }
        }
        Ok(url)
    }

    fn bank_id(&self, scope: &MemoryScope) -> Result<String, String> {
        if let Some(b) = scope
            .bank_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return validate_path_segment("Bank ID", b);
        }
        let default_bank = self.config.hindsight_default_bank.trim();
        let bank = if default_bank.is_empty() {
            "helix-global"
        } else {
            default_bank
        };
        validate_path_segment("Bank ID", bank)
    }

    fn apply_auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let key = self.config.hindsight_api_key.trim();
        if key.is_empty() {
            req
        } else {
            req.bearer_auth(key)
        }
    }

    pub async fn list_banks(&self) -> Result<Vec<HindsightBank>, String> {
        let url = self.build_url(&["v1", "default", "banks"])?;
        let timeout = self.request_timeout();
        let resp = self
            .apply_auth(shared_http_client().get(url))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| describe_reqwest_error(&e, "list banks", timeout))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = truncate_error_body(&resp.text().await.unwrap_or_default());
            return Err(format!("Hindsight list banks HTTP {}: {}", status, body));
        }
        let val: Value = resp.json().await.map_err(|e| e.to_string())?;
        let arr = val
            .get("banks")
            .and_then(|v| v.as_array())
            .or_else(|| val.get("items").and_then(|v| v.as_array()))
            .or_else(|| val.as_array());
        let Some(entries) = arr else {
            return Ok(Vec::new());
        };
        let banks = entries
            .iter()
            .filter_map(|item| {
                if let Some(s) = item.as_str() {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        return None;
                    }
                    return Some(HindsightBank {
                        bank_id: trimmed.to_string(),
                        name: None,
                    });
                }
                let bank_id = item
                    .get("bank_id")
                    .or_else(|| item.get("bankId"))
                    .or_else(|| item.get("id"))
                    .and_then(|v| v.as_str())?
                    .trim()
                    .to_string();
                if bank_id.is_empty() {
                    return None;
                }
                let name = item
                    .get("name")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                Some(HindsightBank { bank_id, name })
            })
            .collect();
        Ok(banks)
    }

    pub async fn ensure_bank(
        &self,
        bank_id: &str,
        name: Option<&str>,
    ) -> Result<HindsightBank, String> {
        let trimmed = validate_path_segment("Bank ID", bank_id)?;
        let display_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| trimmed.clone());
        let url = self.build_url(&["v1", "default", "banks", &trimmed])?;
        let payload = json!({ "name": display_name });
        let timeout = self.request_timeout();

        let mut resp = self
            .apply_auth(shared_http_client().put(url.clone()).json(&payload))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| describe_reqwest_error(&e, "create bank", timeout))?;
        if resp.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            resp = self
                .apply_auth(shared_http_client().post(url).json(&payload))
                .timeout(timeout)
                .send()
                .await
                .map_err(|e| describe_reqwest_error(&e, "create bank", timeout))?;
        }
        if !resp.status().is_success() {
            let status = resp.status();
            let body = truncate_error_body(&resp.text().await.unwrap_or_default());
            return Err(format!("Hindsight create bank HTTP {}: {}", status, body));
        }
        Ok(HindsightBank {
            bank_id: trimmed,
            name: Some(display_name),
        })
    }
}

fn merge_scope_tags(scope: &MemoryScope, extra_tags: &[String]) -> Vec<String> {
    let mut merged: Vec<String> = Vec::new();
    for tag in scope.tags.iter().chain(extra_tags.iter()) {
        let t = tag.trim();
        if !t.is_empty() && !merged.iter().any(|existing| existing == t) {
            merged.push(t.to_string());
        }
    }
    merged
}

#[async_trait]
impl MemoryProvider for HindsightMemoryProvider {
    fn id(&self) -> &'static str {
        "hindsight"
    }

    fn name(&self) -> &'static str {
        "Hindsight"
    }

    fn capabilities(&self) -> MemoryCapabilities {
        MemoryCapabilities {
            supports_reflect: true,
            supports_graph: true,
            supports_list: true,
            supports_forget: true,
            supports_clear: false,
            supports_pin: false,
        }
    }

    async fn health_check(&self) -> MemoryHealth {
        let base = match validate_hindsight_base_url(&self.config.hindsight_base_url) {
            Ok(b) => b,
            Err(e) => {
                return MemoryHealth {
                    ok: false,
                    provider: "hindsight".to_string(),
                    message: e,
                };
            }
        };

        let timeout = self.request_timeout();
        let Ok(health_url) = self.build_url(&["health"]) else {
            return MemoryHealth {
                ok: false,
                provider: "hindsight".to_string(),
                message: "Invalid Hindsight Base URL".to_string(),
            };
        };

        match self
            .apply_auth(shared_http_client().get(health_url))
            .timeout(timeout)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => MemoryHealth {
                ok: true,
                provider: "hindsight".to_string(),
                message: format!("Connected to Hindsight at {}", base),
            },
            Ok(resp) => {
                let status = resp.status();
                let Ok(banks_url) = self.build_url(&["v1", "default", "banks"]) else {
                    return MemoryHealth {
                        ok: false,
                        provider: "hindsight".to_string(),
                        message: format!("Hindsight returned HTTP {}", status),
                    };
                };
                match self
                    .apply_auth(shared_http_client().get(banks_url))
                    .timeout(timeout)
                    .send()
                    .await
                {
                    Ok(r2) if r2.status().is_success() => MemoryHealth {
                        ok: true,
                        provider: "hindsight".to_string(),
                        message: format!("Connected to Hindsight at {}", base),
                    },
                    _ => MemoryHealth {
                        ok: false,
                        provider: "hindsight".to_string(),
                        message: format!("Hindsight returned HTTP {}", status),
                    },
                }
            }
            Err(e) => MemoryHealth {
                ok: false,
                provider: "hindsight".to_string(),
                message: describe_reqwest_error(&e, "health check", timeout),
            },
        }
    }

    async fn retain(
        &self,
        scope: &MemoryScope,
        content: String,
        tags: Vec<String>,
        source: String,
        _pinned: bool,
    ) -> Result<MemoryItem, String> {
        let document_id = format!("helix-{}", Uuid::new_v4());
        self.retain_document(scope, &document_id, content, tags, source, false, false)
            .await
    }

    async fn retain_document(
        &self,
        scope: &MemoryScope,
        document_id: &str,
        content: String,
        tags: Vec<String>,
        source: String,
        replace: bool,
        async_mode: bool,
    ) -> Result<MemoryItem, String> {
        let trimmed = content.trim().to_string();
        if trimmed.is_empty() {
            return Err("Memory content cannot be empty".to_string());
        }
        let doc_id = validate_path_segment("Document ID", document_id)?;
        let bank = self.bank_id(scope)?;
        let url = self.build_url(&["v1", "default", "banks", &bank, "memories"])?;
        let now = Utc::now().to_rfc3339();
        let merged_tags = merge_scope_tags(scope, &tags);

        let mut item_obj = json!({
            "content": trimmed,
            "context": source,
            "tags": merged_tags,
            "document_id": doc_id,
            "timestamp": now,
        });
        if replace {
            item_obj["update_mode"] = Value::String("replace".to_string());
        }

        let mut payload = json!({
            "items": [item_obj],
            "async": async_mode,
        });
        if async_mode {
            payload["operation_id"] = Value::String(Uuid::new_v4().to_string());
        }

        let timeout = self.retain_timeout();
        let resp = self
            .apply_auth(shared_http_client().post(url).json(&payload))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| describe_reqwest_error(&e, "retain", timeout))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = truncate_error_body(&resp.text().await.unwrap_or_default());
            return Err(format!("Hindsight retain HTTP {}: {}", status, body));
        }

        Ok(MemoryItem {
            id: doc_id.clone(),
            scope: scope.scope.clone(),
            project_id: scope.project_id.clone(),
            content: trimmed,
            tags: merged_tags,
            source,
            pinned: false,
            score: None,
            created_at: now.clone(),
            updated_at: now,
            document_id: Some(doc_id),
        })
    }

    async fn recall(
        &self,
        scope: &MemoryScope,
        query: &str,
        limit: usize,
    ) -> Result<Vec<MemoryItem>, String> {
        let trimmed_q = query.trim();
        if trimmed_q.is_empty() {
            return Err("Recall query cannot be empty".to_string());
        }
        let bank = self.bank_id(scope)?;
        let url = self.build_url(&["v1", "default", "banks", &bank, "memories", "recall"])?;
        let body = RecallRequestBody {
            query: trimmed_q,
            budget: self.config.hindsight_recall_budget.as_str(),
            max_tokens: self.config.hindsight_recall_max_tokens,
            tags: scope.tags.clone(),
            tags_match: if scope.tags.is_empty() {
                None
            } else {
                scope.tags_match.as_deref().or(Some("any"))
            },
        };
        let timeout = self.recall_timeout();
        let resp = self
            .apply_auth(shared_http_client().post(url).json(&body))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| describe_reqwest_error(&e, "recall", timeout))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body_txt = truncate_error_body(&resp.text().await.unwrap_or_default());
            return Err(format!("Hindsight recall HTTP {}: {}", status, body_txt));
        }

        let parsed: RecallResponseBody = resp.json().await.map_err(|e| e.to_string())?;
        let now = Utc::now().to_rfc3339();
        let capped = limit.clamp(1, MAX_RECALL_ITEMS_MAX);

        let items: Vec<MemoryItem> = parsed
            .results
            .into_iter()
            .filter_map(|hit| {
                let text = hit
                    .text
                    .or(hit.content)
                    .or(hit.fact)?
                    .trim()
                    .to_string();
                if text.is_empty() {
                    return None;
                }
                let id = hit.id.filter(|s| !s.trim().is_empty())?;
                let score = hit
                    .scores
                    .and_then(|s| s.final_score)
                    .or(hit.score);
                let created_at = hit
                    .mentioned_at
                    .or(hit.created_at)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| now.clone());
                let updated_at = hit
                    .updated_at
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| created_at.clone());
                Some(MemoryItem {
                    id,
                    scope: scope.scope.clone(),
                    project_id: scope.project_id.clone(),
                    content: text,
                    tags: hit.tags,
                    source: "hindsight".to_string(),
                    pinned: false,
                    score,
                    created_at,
                    updated_at,
                    document_id: hit.document_id.filter(|s| !s.trim().is_empty()),
                })
            })
            .take(capped)
            .collect();

        Ok(items)
    }

    async fn reflect(
        &self,
        scope: &MemoryScope,
        query: &str,
    ) -> Result<MemoryReflectResult, String> {
        let trimmed_q = query.trim();
        if trimmed_q.is_empty() {
            return Err("Reflect query cannot be empty".to_string());
        }
        let bank = self.bank_id(scope)?;
        let url = self.build_url(&["v1", "default", "banks", &bank, "reflect"])?;
        let mut payload = json!({
            "query": trimmed_q,
            "budget": self.config.hindsight_recall_budget.as_str(),
            "include": { "facts": {} }
        });
        if !scope.tags.is_empty() {
            payload["tags"] = json!(scope.tags);
            payload["tags_match"] =
                Value::String(scope.tags_match.clone().unwrap_or_else(|| "any".to_string()));
        }

        let timeout = self.reflect_timeout();
        let resp = self
            .apply_auth(shared_http_client().post(url).json(&payload))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| describe_reqwest_error(&e, "reflect", timeout))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = truncate_error_body(&resp.text().await.unwrap_or_default());
            return Err(format!("Hindsight reflect HTTP {}: {}", status, body));
        }

        let val: Value = resp.json().await.map_err(|e| e.to_string())?;
        let text = val
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();

        let based_on = match val.get("based_on") {
            Some(v) if v.is_object() => {
                serde_json::from_value::<ReflectBasedOnObj>(v.clone())
                    .map(|obj| {
                        obj.memories
                            .into_iter()
                            .filter_map(|m| m.text.or(m.id))
                            .filter(|s| !s.trim().is_empty())
                            .collect()
                    })
                    .unwrap_or_default()
            }
            Some(v) if v.is_array() => v
                .as_array()
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| {
                            x.as_str()
                                .map(String::from)
                                .or_else(|| x.get("text").and_then(|t| t.as_str()).map(String::from))
                        })
                        .collect()
                })
                .unwrap_or_default(),
            _ => Vec::new(),
        };

        Ok(MemoryReflectResult { text, based_on })
    }

    async fn list(
        &self,
        scope: &MemoryScope,
        query: Option<&str>,
        limit: usize,
    ) -> Result<Vec<MemoryItem>, String> {
        let bank = self.bank_id(scope)?;
        let capped = limit.clamp(1, MAX_LIST_ITEMS_MAX);
        let mut url = self.build_url(&["v1", "default", "banks", &bank, "memories", "list"])?;
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("limit", &capped.to_string());
            if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
                pairs.append_pair("q", q);
            }
            for tag in &scope.tags {
                let t = tag.trim();
                if !t.is_empty() {
                    pairs.append_pair("tags", t);
                }
            }
            if !scope.tags.is_empty() {
                pairs.append_pair(
                    "tags_match",
                    scope.tags_match.as_deref().unwrap_or("any"),
                );
            }
        }

        let timeout = self.request_timeout();
        let resp = self
            .apply_auth(shared_http_client().get(url))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| describe_reqwest_error(&e, "list", timeout))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = truncate_error_body(&resp.text().await.unwrap_or_default());
            return Err(format!("Hindsight list HTTP {}: {}", status, body));
        }

        let parsed: ListMemoryUnitsResponse = resp.json().await.map_err(|e| e.to_string())?;
        let raw_units = if !parsed.items.is_empty() {
            parsed.items
        } else if !parsed.results.is_empty() {
            parsed.results
        } else {
            parsed.memories
        };

        let now = Utc::now().to_rfc3339();
        let items: Vec<MemoryItem> = raw_units
            .into_iter()
            .filter_map(|u| {
                let text = u.text.or(u.content).or(u.fact)?.trim().to_string();
                if text.is_empty() {
                    return None;
                }
                let id = u.id.filter(|s| !s.trim().is_empty())?;
                let created_at = u
                    .date
                    .or(u.created_at)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| now.clone());
                let updated_at = u
                    .updated_at
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| created_at.clone());
                Some(MemoryItem {
                    id,
                    scope: scope.scope.clone(),
                    project_id: scope.project_id.clone(),
                    content: text,
                    tags: u.tags,
                    source: "hindsight".to_string(),
                    pinned: false,
                    score: None,
                    created_at,
                    updated_at,
                    document_id: u.document_id.filter(|s| !s.trim().is_empty()),
                })
            })
            .take(capped)
            .collect();

        Ok(items)
    }

    async fn set_pinned(
        &self,
        _scope: &MemoryScope,
        _id: &str,
        _pinned: bool,
    ) -> Result<MemoryItem, String> {
        Err("Pinning individual memories is only supported on the Local SQLite provider".to_string())
    }

    async fn forget(&self, scope: &MemoryScope, id: &str) -> Result<(), String> {
        let doc_id = validate_path_segment("Document ID", id)?;
        if !doc_id.starts_with("helix-") {
            return Err(
                "This memory was not created by Helix (or has no Helix documentId); delete it in the Hindsight UI."
                    .to_string(),
            );
        }
        let bank = self.bank_id(scope)?;
        let url = self.build_url(&["v1", "default", "banks", &bank, "documents", &doc_id])?;
        let timeout = self.request_timeout();
        let resp = self
            .apply_auth(shared_http_client().delete(url))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| describe_reqwest_error(&e, "forget", timeout))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = truncate_error_body(&resp.text().await.unwrap_or_default());
            return Err(format!("Hindsight forget HTTP {}: {}", status, body));
        }
        Ok(())
    }

    async fn clear(&self, _scope: &MemoryScope) -> Result<usize, String> {
        Err(HINDSIGHT_CLEAR_DISABLED_MSG.to_string())
    }
}
