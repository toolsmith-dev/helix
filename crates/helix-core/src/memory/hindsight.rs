use std::sync::OnceLock;
use std::time::Duration;

use async_trait::async_trait;
use chrono::Utc;
use reqwest::{Client, RequestBuilder, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use url::Url;
use uuid::Uuid;

use crate::secrets::redact_secrets;

use super::{
    validate_hindsight_base_url, validate_hindsight_id_segment, HindsightBank, MemoryCapabilities,
    MemoryConfig, MemoryHealth, MemoryItem, MemoryProvider, MemoryReflectResult, MemoryScope,
    DEFAULT_HINDSIGHT_BANK,
};

const ERROR_BODY_MAX_CHARS: usize = 300;
const CONNECT_TIMEOUT_SECS: u64 = 10;

static SHARED_HINDSIGHT_CLIENT: OnceLock<Client> = OnceLock::new();

fn shared_http_client() -> &'static Client {
    SHARED_HINDSIGHT_CLIENT.get_or_init(|| {
        Client::builder()
            .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
            .build()
            .unwrap_or_else(|_| Client::new())
    })
}

fn truncate_error_body(body: &str) -> String {
    let trimmed = body.trim();
    if trimmed.chars().count() <= ERROR_BODY_MAX_CHARS {
        return trimmed.to_string();
    }
    let truncated: String = trimmed.chars().take(ERROR_BODY_MAX_CHARS).collect();
    format!("{}...", truncated)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RetainDocumentResult {
    pub item: MemoryItem,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
}

pub struct HindsightMemoryProvider {
    config: MemoryConfig,
    resolved_api_key: String,
    redaction_secrets: Vec<String>,
}

impl HindsightMemoryProvider {
    pub fn new(config: MemoryConfig) -> Self {
        let key = config.hindsight_api_key.trim().to_string();
        let redaction = if !key.is_empty() && !super::is_single_secret_ref(&key) {
            vec![key.clone()]
        } else {
            Vec::new()
        };
        Self {
            config: config.normalized(),
            resolved_api_key: key,
            redaction_secrets: redaction,
        }
    }

    pub fn with_resolved_api_key(
        config: MemoryConfig,
        resolved_api_key: String,
        mut redaction_secrets: Vec<String>,
    ) -> Self {
        let trimmed = resolved_api_key.trim().to_string();
        if !trimmed.is_empty() && !redaction_secrets.iter().any(|s| s == &trimmed) {
            redaction_secrets.push(trimmed.clone());
        }
        Self {
            config: config.normalized(),
            resolved_api_key: trimmed,
            redaction_secrets,
        }
    }

    fn client(&self) -> &'static Client {
        shared_http_client()
    }

    fn redact(&self, text: &str) -> String {
        if self.redaction_secrets.is_empty() {
            text.to_string()
        } else {
            redact_secrets(text, &self.redaction_secrets)
        }
    }

    fn validated_base_url(&self) -> Result<Url, String> {
        validate_hindsight_base_url(&self.config.hindsight_base_url)
    }

    fn build_url(&self, segments: &[&str]) -> Result<Url, String> {
        let mut url = self.validated_base_url()?;
        {
            let mut path_segments = url
                .path_segments_mut()
                .map_err(|_| "Hindsight Base URL cannot be a base URL.".to_string())?;
            path_segments.pop_if_empty();
            for seg in segments {
                path_segments.push(seg);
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
            return validate_hindsight_id_segment(b, "Hindsight bank ID");
        }
        let default_bank = self.config.hindsight_default_bank.trim();
        let fallback = if default_bank.is_empty() {
            DEFAULT_HINDSIGHT_BANK
        } else {
            default_bank
        };
        validate_hindsight_id_segment(fallback, "Hindsight bank ID")
    }

    fn apply_auth(&self, req: RequestBuilder, timeout: Duration) -> RequestBuilder {
        let req = req.timeout(timeout);
        if self.resolved_api_key.is_empty() {
            req
        } else {
            req.bearer_auth(&self.resolved_api_key)
        }
    }

    fn format_request_error(&self, op: &str, timeout: Duration, err: &reqwest::Error) -> String {
        let raw = if err.is_timeout() {
            format!(
                "Hindsight {} timed out after {}s: {}",
                op,
                timeout.as_secs(),
                err
            )
        } else if err.is_connect() {
            format!(
                "Failed to connect to Hindsight during {}: {}",
                op, err
            )
        } else {
            format!("Hindsight {} failed: {}", op, err)
        };
        self.redact(&raw)
    }

    fn format_http_error(&self, op: &str, status: StatusCode, body: &str) -> String {
        let snippet = truncate_error_body(body);
        let raw = if snippet.is_empty() {
            format!("Hindsight {} HTTP {}", op, status)
        } else {
            format!("Hindsight {} HTTP {}: {}", op, status, snippet)
        };
        self.redact(&raw)
    }

    fn parse_items_from_value(val: &Value, scope: &MemoryScope) -> Vec<MemoryItem> {
        let arr = val
            .get("results")
            .and_then(|v| v.as_array())
            .or_else(|| val.get("memories").and_then(|v| v.as_array()))
            .or_else(|| val.get("items").and_then(|v| v.as_array()))
            .or_else(|| val.as_array());

        let Some(items) = arr else {
            return Vec::new();
        };
        let now = Utc::now().to_rfc3339();
        items
            .iter()
            .enumerate()
            .filter_map(|(idx, obj)| {
                let text = obj
                    .get("text")
                    .or_else(|| obj.get("content"))
                    .or_else(|| obj.get("fact"))
                    .and_then(|v| v.as_str())?
                    .trim()
                    .to_string();
                if text.is_empty() {
                    return None;
                }
                let id = obj
                    .get("id")
                    .or_else(|| obj.get("memory_id"))
                    .and_then(|v| v.as_str())
                    .map(String::from)
                    .unwrap_or_else(|| format!("hs-{}", idx));
                let document_id = obj
                    .get("document_id")
                    .or_else(|| obj.get("documentId"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from);
                let tags = obj
                    .get("tags")
                    .and_then(|t| t.as_array())
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let score = obj
                    .get("scores")
                    .and_then(|s| s.get("final"))
                    .and_then(|v| v.as_f64())
                    .or_else(|| obj.get("score").and_then(|s| s.as_f64()));
                let created_at = obj
                    .get("mentioned_at")
                    .or_else(|| obj.get("created_at"))
                    .or_else(|| obj.get("date"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(&now)
                    .to_string();
                let updated_at = obj
                    .get("updated_at")
                    .or_else(|| obj.get("mentioned_at"))
                    .or_else(|| obj.get("date"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(&created_at)
                    .to_string();
                Some(MemoryItem {
                    id,
                    document_id,
                    scope: scope.scope.clone(),
                    project_id: scope.project_id.clone(),
                    content: text,
                    tags,
                    source: "hindsight".to_string(),
                    pinned: false,
                    score,
                    created_at,
                    updated_at,
                })
            })
            .collect()
    }

    fn parse_based_on(val: &Value) -> Vec<String> {
        let Some(based_on_val) = val.get("based_on") else {
            return Vec::new();
        };
        let arr_opt = based_on_val.as_array().or_else(|| {
            based_on_val.as_object().and_then(|obj| {
                obj.get("memories")
                    .or_else(|| obj.get("facts"))
                    .or_else(|| obj.get("items"))
                    .and_then(|v| v.as_array())
            })
        });
        let Some(arr) = arr_opt else {
            return Vec::new();
        };
        arr.iter()
            .filter_map(|x| {
                x.as_str()
                    .map(String::from)
                    .or_else(|| {
                        x.get("text")
                            .or_else(|| x.get("content"))
                            .or_else(|| x.get("fact"))
                            .and_then(|t| t.as_str())
                            .map(String::from)
                    })
            })
            .collect()
    }

    pub async fn list_banks(&self) -> Result<Vec<HindsightBank>, String> {
        let url = self.build_url(&["v1", "default", "banks"])?;
        let timeout = Duration::from_secs(self.config.hindsight_timeouts.request_secs);
        let resp = self
            .apply_auth(self.client().get(url), timeout)
            .send()
            .await
            .map_err(|e| self.format_request_error("list banks", timeout, &e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(self.format_http_error("list banks", status, &body));
        }
        let val: Value = resp
            .json()
            .await
            .map_err(|e| self.redact(&format!("Hindsight list banks invalid JSON: {}", e)))?;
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
        let clean_bank = validate_hindsight_id_segment(bank_id, "Hindsight bank ID")?;
        let display_name = name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| clean_bank.clone());
        let url = self.build_url(&["v1", "default", "banks", &clean_bank])?;
        let payload = json!({ "name": display_name });
        let timeout = Duration::from_secs(self.config.hindsight_timeouts.request_secs);

        let mut resp = self
            .apply_auth(self.client().put(url.clone()).json(&payload), timeout)
            .send()
            .await
            .map_err(|e| self.format_request_error("create bank", timeout, &e))?;
        if resp.status() == StatusCode::METHOD_NOT_ALLOWED {
            resp = self
                .apply_auth(self.client().post(url).json(&payload), timeout)
                .send()
                .await
                .map_err(|e| self.format_request_error("create bank", timeout, &e))?;
        }
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(self.format_http_error("create bank", status, &body));
        }
        Ok(HindsightBank {
            bank_id: clean_bank,
            name: Some(display_name),
        })
    }

    pub async fn retain_document(
        &self,
        scope: &MemoryScope,
        document_id: &str,
        content: String,
        tags: Vec<String>,
        source: String,
        replace: bool,
        async_mode: bool,
    ) -> Result<RetainDocumentResult, String> {
        let trimmed = content.trim().to_string();
        if trimmed.is_empty() {
            return Err("Memory content cannot be empty".to_string());
        }
        let doc_id = validate_hindsight_id_segment(document_id, "Document ID")?;
        let bank = self.bank_id(scope)?;
        let url = self.build_url(&["v1", "default", "banks", &bank, "memories"])?;

        let mut merged_tags: Vec<String> = Vec::new();
        for tag in scope.tags.iter().chain(tags.iter()) {
            let t = tag.trim();
            if !t.is_empty() && !merged_tags.iter().any(|existing| existing == t) {
                merged_tags.push(t.to_string());
            }
        }

        let now = Utc::now().to_rfc3339();
        let mut item_obj = serde_json::Map::new();
        item_obj.insert("document_id".to_string(), json!(doc_id));
        item_obj.insert("content".to_string(), json!(trimmed));
        item_obj.insert("context".to_string(), json!(source));
        item_obj.insert("timestamp".to_string(), json!(now));
        if !merged_tags.is_empty() {
            item_obj.insert("tags".to_string(), json!(merged_tags));
        }
        if replace {
            item_obj.insert("update_mode".to_string(), json!("replace"));
        }

        let mut body_obj = serde_json::Map::new();
        body_obj.insert("items".to_string(), Value::Array(vec![Value::Object(item_obj)]));
        if async_mode {
            body_obj.insert("async".to_string(), json!(true));
        }

        let timeout = Duration::from_secs(self.config.hindsight_timeouts.retain_secs);
        let resp = self
            .apply_auth(
                self.client().post(url).json(&Value::Object(body_obj)),
                timeout,
            )
            .send()
            .await
            .map_err(|e| self.format_request_error("retain", timeout, &e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(self.format_http_error("retain", status, &body));
        }

        let resp_val: Value = resp.json().await.unwrap_or(Value::Null);
        let operation_id = resp_val
            .get("operation_id")
            .or_else(|| resp_val.get("operationId"))
            .and_then(|v| v.as_str())
            .map(String::from);

        let item = MemoryItem {
            id: doc_id.clone(),
            document_id: Some(doc_id),
            scope: scope.scope.clone(),
            project_id: scope.project_id.clone(),
            content: trimmed,
            tags: merged_tags,
            source,
            pinned: false,
            score: None,
            created_at: now.clone(),
            updated_at: now,
        };
        Ok(RetainDocumentResult { item, operation_id })
    }

    pub async fn recall_with_timeout(
        &self,
        scope: &MemoryScope,
        query: &str,
        limit: usize,
        timeout: Duration,
    ) -> Result<Vec<MemoryItem>, String> {
        let bank = self.bank_id(scope)?;
        let url = self.build_url(&["v1", "default", "banks", &bank, "memories", "recall"])?;

        let mut payload = serde_json::Map::new();
        payload.insert("query".to_string(), json!(query));
        payload.insert(
            "budget".to_string(),
            json!(self.config.hindsight_recall_budget.as_str()),
        );
        payload.insert(
            "max_tokens".to_string(),
            json!(self.config.hindsight_recall_max_tokens),
        );
        if !scope.tags.is_empty() {
            payload.insert("tags".to_string(), json!(scope.tags));
            payload.insert(
                "tags_match".to_string(),
                json!(scope.tags_match.as_deref().unwrap_or("any")),
            );
        }

        let resp = self
            .apply_auth(
                self.client().post(url).json(&Value::Object(payload)),
                timeout,
            )
            .send()
            .await
            .map_err(|e| self.format_request_error("recall", timeout, &e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(self.format_http_error("recall", status, &body));
        }
        let val: Value = resp
            .json()
            .await
            .map_err(|e| self.redact(&format!("Hindsight recall invalid JSON: {}", e)))?;
        let mut items = Self::parse_items_from_value(&val, scope);
        items.truncate(limit.max(1));
        Ok(items)
    }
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
        MemoryCapabilities::hindsight()
    }

    async fn health_check(&self) -> MemoryHealth {
        let base_url = match self.validated_base_url() {
            Ok(u) => u,
            Err(e) => {
                return MemoryHealth {
                    ok: false,
                    provider: "hindsight".to_string(),
                    message: self.redact(&e),
                };
            }
        };
        let display_base = base_url.as_str().trim_end_matches('/').to_string();
        let timeout = Duration::from_secs(self.config.hindsight_timeouts.request_secs);

        let Ok(health_url) = self.build_url(&["health"]) else {
            return MemoryHealth {
                ok: false,
                provider: "hindsight".to_string(),
                message: "Invalid Hindsight Base URL.".to_string(),
            };
        };

        match self
            .apply_auth(self.client().get(health_url), timeout)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => MemoryHealth {
                ok: true,
                provider: "hindsight".to_string(),
                message: format!("Connected to Hindsight at {}", display_base),
            },
            Ok(resp) => {
                let status = resp.status();
                if let Ok(banks_url) = self.build_url(&["v1", "default", "banks"]) {
                    if let Ok(r2) = self
                        .apply_auth(self.client().get(banks_url), timeout)
                        .send()
                        .await
                    {
                        if r2.status().is_success() {
                            return MemoryHealth {
                                ok: true,
                                provider: "hindsight".to_string(),
                                message: format!("Connected to Hindsight at {}", display_base),
                            };
                        }
                    }
                }
                MemoryHealth {
                    ok: false,
                    provider: "hindsight".to_string(),
                    message: format!("Hindsight returned HTTP {}", status),
                }
            }
            Err(e) => MemoryHealth {
                ok: false,
                provider: "hindsight".to_string(),
                message: self.format_request_error("health check", timeout, &e),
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
        let doc_id = format!("helix-{}", Uuid::new_v4());
        let res = self
            .retain_document(scope, &doc_id, content, tags, source, false, false)
            .await?;
        Ok(res.item)
    }

    async fn recall(
        &self,
        scope: &MemoryScope,
        query: &str,
        limit: usize,
    ) -> Result<Vec<MemoryItem>, String> {
        let timeout = Duration::from_secs(self.config.hindsight_timeouts.recall_secs);
        HindsightMemoryProvider::recall_with_timeout(self, scope, query, limit, timeout).await
    }

    async fn recall_with_timeout(
        &self,
        scope: &MemoryScope,
        query: &str,
        limit: usize,
        timeout: Duration,
    ) -> Result<Vec<MemoryItem>, String> {
        HindsightMemoryProvider::recall_with_timeout(self, scope, query, limit, timeout).await
    }

    async fn reflect(
        &self,
        scope: &MemoryScope,
        query: &str,
    ) -> Result<MemoryReflectResult, String> {
        let bank = self.bank_id(scope)?;
        let url = self.build_url(&["v1", "default", "banks", &bank, "reflect"])?;

        let mut payload = serde_json::Map::new();
        payload.insert("query".to_string(), json!(query));
        payload.insert(
            "budget".to_string(),
            json!(self.config.hindsight_recall_budget.as_str()),
        );
        payload.insert("include".to_string(), json!({ "facts": {} }));
        if !scope.tags.is_empty() {
            payload.insert("tags".to_string(), json!(scope.tags));
            payload.insert(
                "tags_match".to_string(),
                json!(scope.tags_match.as_deref().unwrap_or("any")),
            );
        }

        let timeout = Duration::from_secs(self.config.hindsight_timeouts.reflect_secs);
        let resp = self
            .apply_auth(
                self.client().post(url).json(&Value::Object(payload)),
                timeout,
            )
            .send()
            .await
            .map_err(|e| self.format_request_error("reflect", timeout, &e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(self.format_http_error("reflect", status, &body));
        }
        let val: Value = resp
            .json()
            .await
            .map_err(|e| self.redact(&format!("Hindsight reflect invalid JSON: {}", e)))?;
        let text = val
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let based_on = Self::parse_based_on(&val);
        Ok(MemoryReflectResult { text, based_on })
    }

    async fn list(
        &self,
        scope: &MemoryScope,
        query: Option<&str>,
        limit: usize,
    ) -> Result<Vec<MemoryItem>, String> {
        let bank = self.bank_id(scope)?;
        let mut url = self.build_url(&["v1", "default", "banks", &bank, "memories", "list"])?;
        let capped_limit = limit.max(1);
        {
            let mut pairs = url.query_pairs_mut();
            pairs.append_pair("limit", &capped_limit.to_string());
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

        let timeout = Duration::from_secs(self.config.hindsight_timeouts.request_secs);
        let resp = self
            .apply_auth(self.client().get(url), timeout)
            .send()
            .await
            .map_err(|e| self.format_request_error("list", timeout, &e))?;
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(self.format_http_error("list", status, &body));
        }
        let val: Value = resp
            .json()
            .await
            .map_err(|e| self.redact(&format!("Hindsight list invalid JSON: {}", e)))?;
        let mut items = Self::parse_items_from_value(&val, scope);
        items.truncate(capped_limit);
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
        let doc_id = validate_hindsight_id_segment(id, "Document ID")?;
        if !doc_id.starts_with("helix-") {
            return Err(
                "Hindsight forget is restricted to Helix-owned documents (document_id starting with 'helix-')."
                    .to_string(),
            );
        }
        let bank = self.bank_id(scope)?;
        let url = self.build_url(&["v1", "default", "banks", &bank, "documents", &doc_id])?;
        let timeout = Duration::from_secs(self.config.hindsight_timeouts.request_secs);
        let resp = self
            .apply_auth(self.client().delete(url), timeout)
            .send()
            .await
            .map_err(|e| self.format_request_error("forget", timeout, &e))?;
        if resp.status() == StatusCode::NOT_FOUND {
            // Deleting an already-absent document is a no-op so Undo stays idempotent.
            return Ok(());
        }
        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(self.format_http_error("forget", status, &body));
        }
        Ok(())
    }

    async fn clear(&self, _scope: &MemoryScope) -> Result<usize, String> {
        Err("Clearing a Hindsight memory bank is disabled to protect shared banks.".to_string())
    }
}
