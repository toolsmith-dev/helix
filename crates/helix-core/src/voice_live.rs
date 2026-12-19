use std::collections::HashMap;
use std::sync::Arc;

use chrono::{Duration as ChronoDuration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{query, query_as};
use zeroize::Zeroizing;

use crate::acp::protocol::PermissionOption;
use crate::db::Db;
use crate::events::EventSink;
use crate::models::{AgentConnection, Project, Session};
use crate::secrets::{redact_secrets, SecretStore};
use crate::service::{self, AcpSessionManager};

pub const VOICE_LIVE_CONFIG_SETTING_KEY: &str = "voice_live_config";

pub const DEFAULT_GEMINI_MODEL: &str = "gemini-2.5-flash-native-audio-preview-12-2025";
pub const LEGACY_GEMINI_MODEL: &str = "gemini-2.5-flash-native-audio-preview-09-2025";
pub const DEFAULT_GEMINI_VOICE: &str = "Puck";
pub const DEFAULT_GEMINI_SECRET_NAME: &str = "GEMINI_API_KEY";

pub const DEFAULT_OPENAI_MODEL: &str = "gpt-realtime";
pub const DEFAULT_OPENAI_VOICE: &str = "alloy";
pub const DEFAULT_OPENAI_SECRET_NAME: &str = "OPENAI_API_KEY";

pub const DEFAULT_IDLE_TIMEOUT_SECONDS: u32 = 300;
pub const MIN_IDLE_TIMEOUT_SECONDS: u32 = 30;
pub const MAX_IDLE_TIMEOUT_SECONDS: u32 = 3600;

pub const GEMINI_AUTH_TOKEN_URL: &str =
    "https://generativelanguage.googleapis.com/v1alpha/auth_tokens";
pub const GEMINI_LIVE_WS_URL: &str = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained";
pub const OPENAI_CLIENT_SECRETS_URL: &str = "https://api.openai.com/v1/realtime/client_secrets";
pub const OPENAI_REALTIME_CALLS_URL: &str = "https://api.openai.com/v1/realtime/calls";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum VoiceLiveProvider {
    #[default]
    Gemini,
    Openai,
}

impl VoiceLiveProvider {
    pub fn default_model(&self) -> &'static str {
        match self {
            VoiceLiveProvider::Gemini => DEFAULT_GEMINI_MODEL,
            VoiceLiveProvider::Openai => DEFAULT_OPENAI_MODEL,
        }
    }

    pub fn default_voice(&self) -> &'static str {
        match self {
            VoiceLiveProvider::Gemini => DEFAULT_GEMINI_VOICE,
            VoiceLiveProvider::Openai => DEFAULT_OPENAI_VOICE,
        }
    }

    pub fn default_env_var(&self) -> &'static str {
        match self {
            VoiceLiveProvider::Gemini => DEFAULT_GEMINI_SECRET_NAME,
            VoiceLiveProvider::Openai => DEFAULT_OPENAI_SECRET_NAME,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            VoiceLiveProvider::Gemini => "Gemini Live",
            VoiceLiveProvider::Openai => "OpenAI Realtime",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum VoiceLiveInputMode {
    #[default]
    Continuous,
    PushToTalk,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLiveProactiveEvents {
    #[serde(default = "default_true")]
    pub permissions: bool,
    #[serde(default = "default_true")]
    pub questions: bool,
    #[serde(default = "default_true")]
    pub completions: bool,
    #[serde(default = "default_true")]
    pub errors: bool,
    #[serde(default)]
    pub tool_chatter: bool,
}

impl Default for VoiceLiveProactiveEvents {
    fn default() -> Self {
        Self {
            permissions: true,
            questions: true,
            completions: true,
            errors: true,
            tool_chatter: false,
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_gemini_secret_name() -> String {
    DEFAULT_GEMINI_SECRET_NAME.to_string()
}

fn default_openai_secret_name() -> String {
    DEFAULT_OPENAI_SECRET_NAME.to_string()
}

fn default_idle_timeout_seconds() -> u32 {
    DEFAULT_IDLE_TIMEOUT_SECONDS
}

fn default_model() -> String {
    DEFAULT_GEMINI_MODEL.to_string()
}

fn default_voice() -> String {
    DEFAULT_GEMINI_VOICE.to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLiveConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub provider: VoiceLiveProvider,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_voice")]
    pub voice: String,
    #[serde(default = "default_gemini_secret_name")]
    pub gemini_secret_name: String,
    #[serde(default = "default_openai_secret_name")]
    pub openai_secret_name: String,
    #[serde(default)]
    pub proactive_events: VoiceLiveProactiveEvents,
    #[serde(default = "default_idle_timeout_seconds")]
    pub idle_timeout_seconds: u32,
    #[serde(default)]
    pub input_mode: VoiceLiveInputMode,
}

impl Default for VoiceLiveConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: VoiceLiveProvider::Gemini,
            model: DEFAULT_GEMINI_MODEL.to_string(),
            voice: DEFAULT_GEMINI_VOICE.to_string(),
            gemini_secret_name: DEFAULT_GEMINI_SECRET_NAME.to_string(),
            openai_secret_name: DEFAULT_OPENAI_SECRET_NAME.to_string(),
            proactive_events: VoiceLiveProactiveEvents::default(),
            idle_timeout_seconds: DEFAULT_IDLE_TIMEOUT_SECONDS,
            input_mode: VoiceLiveInputMode::Continuous,
        }
    }
}

impl VoiceLiveConfig {
    pub fn normalized(mut self) -> Self {
        self.model = self.model.trim().to_string();
        if self.model.is_empty()
            || (self.provider == VoiceLiveProvider::Gemini && self.model == LEGACY_GEMINI_MODEL)
        {
            self.model = self.provider.default_model().to_string();
        }
        self.voice = self.voice.trim().to_string();
        if self.voice.is_empty() {
            self.voice = self.provider.default_voice().to_string();
        }
        self.gemini_secret_name = self.gemini_secret_name.trim().to_string();
        if self.gemini_secret_name.is_empty() {
            self.gemini_secret_name = DEFAULT_GEMINI_SECRET_NAME.to_string();
        }
        self.openai_secret_name = self.openai_secret_name.trim().to_string();
        if self.openai_secret_name.is_empty() {
            self.openai_secret_name = DEFAULT_OPENAI_SECRET_NAME.to_string();
        }
        self.idle_timeout_seconds = self
            .idle_timeout_seconds
            .clamp(MIN_IDLE_TIMEOUT_SECONDS, MAX_IDLE_TIMEOUT_SECONDS);
        self
    }

    pub fn secret_name_for(&self, provider: VoiceLiveProvider) -> &str {
        match provider {
            VoiceLiveProvider::Gemini => &self.gemini_secret_name,
            VoiceLiveProvider::Openai => &self.openai_secret_name,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLiveProviderKeyStatus {
    pub provider: VoiceLiveProvider,
    pub secret_name: String,
    pub configured: bool,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLiveKeyStatus {
    pub gemini: VoiceLiveProviderKeyStatus,
    pub openai: VoiceLiveProviderKeyStatus,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateVoiceLiveTokenRequest {
    #[serde(default)]
    pub provider: Option<VoiceLiveProvider>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub voice: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLiveSessionToken {
    pub provider: VoiceLiveProvider,
    pub token: String,
    pub model: String,
    pub voice: String,
    pub expires_at: Option<String>,
    pub endpoint_url: String,
}

#[derive(Debug, Clone)]
pub struct VoiceLiveEndpoints {
    pub gemini_auth_token_url: String,
    pub gemini_ws_url: String,
    pub openai_client_secrets_url: String,
    pub openai_realtime_calls_url: String,
}

impl Default for VoiceLiveEndpoints {
    fn default() -> Self {
        Self {
            gemini_auth_token_url: GEMINI_AUTH_TOKEN_URL.to_string(),
            gemini_ws_url: GEMINI_LIVE_WS_URL.to_string(),
            openai_client_secrets_url: OPENAI_CLIENT_SECRETS_URL.to_string(),
            openai_realtime_calls_url: OPENAI_REALTIME_CALLS_URL.to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceLiveToolResult {
    pub ok: bool,
    pub tool: String,
    #[serde(default)]
    pub confirmation_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ui_action: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl VoiceLiveToolResult {
    fn success(tool: &str, data: Value) -> Self {
        Self {
            ok: true,
            tool: tool.to_string(),
            confirmation_required: false,
            action_summary: None,
            message: None,
            data: Some(data),
            ui_action: None,
            error: None,
        }
    }

    fn success_with_ui(tool: &str, data: Value, ui_action: Value) -> Self {
        Self {
            ok: true,
            tool: tool.to_string(),
            confirmation_required: false,
            action_summary: None,
            message: None,
            data: Some(data),
            ui_action: Some(ui_action),
            error: None,
        }
    }

    fn confirmation_required(tool: &str, action_summary: String, data: Value) -> Self {
        let message = format!(
            "Explicit user confirmation is required before executing '{}': {}. Ask the user to confirm, then retry with confirmed: true.",
            tool, action_summary
        );
        Self {
            ok: false,
            tool: tool.to_string(),
            confirmation_required: true,
            action_summary: Some(action_summary),
            message: Some(message),
            data: Some(data),
            ui_action: None,
            error: None,
        }
    }
}

// ---------------------------------------------------------------------------
// Config Persistence (app_settings)
// ---------------------------------------------------------------------------

pub async fn load_voice_live_config(db: &Db) -> VoiceLiveConfig {
    let row: Option<(String,)> = query_as("SELECT value FROM app_settings WHERE key = ?")
        .bind(VOICE_LIVE_CONFIG_SETTING_KEY)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();

    row.and_then(|(raw,)| serde_json::from_str::<VoiceLiveConfig>(&raw).ok())
        .map(VoiceLiveConfig::normalized)
        .unwrap_or_default()
}

pub async fn save_voice_live_config(
    db: &Db,
    config: VoiceLiveConfig,
) -> Result<VoiceLiveConfig, String> {
    let clean = config.normalized();
    let encoded = serde_json::to_string(&clean).map_err(|e| e.to_string())?;
    let now = Utc::now().to_rfc3339();
    query(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(VOICE_LIVE_CONFIG_SETTING_KEY)
    .bind(&encoded)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(clean)
}

// ---------------------------------------------------------------------------
// API Key Resolution (SecretStore with env var fallback)
// ---------------------------------------------------------------------------

pub async fn resolve_provider_api_key(
    db: &Db,
    secret_store: &SecretStore,
    config: &VoiceLiveConfig,
    provider: VoiceLiveProvider,
) -> Result<(Zeroizing<String>, &'static str), String> {
    let secret_name = config.secret_name_for(provider).trim();
    let default_env = provider.default_env_var();

    if !secret_name.is_empty() {
        if let Some(val) = secret_store.get_secret_value_by_name(db, secret_name).await? {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Ok((Zeroizing::new(trimmed.to_string()), "secret_store"));
            }
        }
        if let Ok(env_val) = std::env::var(secret_name) {
            let trimmed = env_val.trim();
            if !trimmed.is_empty() {
                return Ok((Zeroizing::new(trimmed.to_string()), "env"));
            }
        }
    }

    if !secret_name.eq_ignore_ascii_case(default_env) {
        if let Ok(env_val) = std::env::var(default_env) {
            let trimmed = env_val.trim();
            if !trimmed.is_empty() {
                return Ok((Zeroizing::new(trimmed.to_string()), "env"));
            }
        }
    }

    Err(format!(
        "No API key configured for {}. Add secret '{}' in Helix Secrets or set environment variable {}.",
        provider.label(),
        if secret_name.is_empty() {
            default_env
        } else {
            secret_name
        },
        default_env
    ))
}

pub async fn get_voice_live_key_status(
    db: &Db,
    secret_store: &SecretStore,
) -> VoiceLiveKeyStatus {
    let cfg = load_voice_live_config(db).await;

    let gemini_res =
        resolve_provider_api_key(db, secret_store, &cfg, VoiceLiveProvider::Gemini).await;
    let openai_res =
        resolve_provider_api_key(db, secret_store, &cfg, VoiceLiveProvider::Openai).await;

    let gemini = match gemini_res {
        Ok((_, source)) => VoiceLiveProviderKeyStatus {
            provider: VoiceLiveProvider::Gemini,
            secret_name: cfg.gemini_secret_name.clone(),
            configured: true,
            source: source.to_string(),
        },
        Err(_) => VoiceLiveProviderKeyStatus {
            provider: VoiceLiveProvider::Gemini,
            secret_name: cfg.gemini_secret_name.clone(),
            configured: false,
            source: "none".to_string(),
        },
    };

    let openai = match openai_res {
        Ok((_, source)) => VoiceLiveProviderKeyStatus {
            provider: VoiceLiveProvider::Openai,
            secret_name: cfg.openai_secret_name.clone(),
            configured: true,
            source: source.to_string(),
        },
        Err(_) => VoiceLiveProviderKeyStatus {
            provider: VoiceLiveProvider::Openai,
            secret_name: cfg.openai_secret_name.clone(),
            configured: false,
            source: "none".to_string(),
        },
    };

    VoiceLiveKeyStatus { gemini, openai }
}

// ---------------------------------------------------------------------------
// Ephemeral Session Token Minting (Gemini Live & OpenAI Realtime)
// ---------------------------------------------------------------------------

pub async fn create_voice_live_session_token(
    db: &Db,
    secret_store: &SecretStore,
    req: CreateVoiceLiveTokenRequest,
) -> Result<VoiceLiveSessionToken, String> {
    create_voice_live_session_token_with_endpoints(
        db,
        secret_store,
        req,
        &VoiceLiveEndpoints::default(),
    )
    .await
}

pub async fn create_voice_live_session_token_with_endpoints(
    db: &Db,
    secret_store: &SecretStore,
    req: CreateVoiceLiveTokenRequest,
    endpoints: &VoiceLiveEndpoints,
) -> Result<VoiceLiveSessionToken, String> {
    let config = load_voice_live_config(db).await;
    let provider = req.provider.unwrap_or(config.provider);

    let model = req
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if provider == config.provider && !config.model.trim().is_empty() {
                config.model.clone()
            } else {
                provider.default_model().to_string()
            }
        });

    let voice = req
        .voice
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if provider == config.provider && !config.voice.trim().is_empty() {
                config.voice.clone()
            } else {
                provider.default_voice().to_string()
            }
        });

    let (api_key, _source) = resolve_provider_api_key(db, secret_store, &config, provider).await?;

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .user_agent("helix-acp-voice-live/1.0")
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    match provider {
        VoiceLiveProvider::Gemini => {
            mint_gemini_ephemeral_token(&client, &api_key, &model, &voice, endpoints).await
        }
        VoiceLiveProvider::Openai => {
            mint_openai_ephemeral_token(&client, &api_key, &model, &voice, endpoints).await
        }
    }
}

async fn mint_gemini_ephemeral_token(
    client: &reqwest::Client,
    api_key: &Zeroizing<String>,
    model: &str,
    voice: &str,
    endpoints: &VoiceLiveEndpoints,
) -> Result<VoiceLiveSessionToken, String> {
    let now = Utc::now();
    let expire_time = (now + ChronoDuration::minutes(30)).to_rfc3339();
    let new_session_expire_time = (now + ChronoDuration::minutes(2)).to_rfc3339();

    let body = json!({
        "uses": 1,
        "expireTime": expire_time,
        "newSessionExpireTime": new_session_expire_time,
    });

    let secret_slice = [api_key.as_str().to_string()];

    let resp = client
        .post(&endpoints.gemini_auth_token_url)
        .header("x-goog-api-key", api_key.as_str())
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            redact_secrets(
                &format!("Failed to request Gemini Live ephemeral token: {}", e),
                &secret_slice,
            )
        })?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let safe_body = redact_secrets(&text, &secret_slice);
        return Err(format!(
            "Gemini Live ephemeral token request failed (HTTP {}): {}",
            status.as_u16(),
            truncate_for_error(&safe_body, 300)
        ));
    }

    let parsed: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Invalid Gemini Live token response JSON: {}", e))?;

    let token = parsed
        .get("name")
        .and_then(|v| v.as_str())
        .or_else(|| parsed.get("token").and_then(|v| v.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Gemini Live token response did not include an ephemeral token".to_string())?
        .to_string();

    if token == api_key.as_str() {
        return Err("Refusing to return raw provider API key as ephemeral token".to_string());
    }

    let returned_expiry = parsed
        .get("expireTime")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .or(Some(expire_time));

    Ok(VoiceLiveSessionToken {
        provider: VoiceLiveProvider::Gemini,
        token,
        model: model.to_string(),
        voice: voice.to_string(),
        expires_at: returned_expiry,
        endpoint_url: endpoints.gemini_ws_url.clone(),
    })
}

async fn mint_openai_ephemeral_token(
    client: &reqwest::Client,
    api_key: &Zeroizing<String>,
    model: &str,
    voice: &str,
    endpoints: &VoiceLiveEndpoints,
) -> Result<VoiceLiveSessionToken, String> {
    let body = json!({
        "session": {
            "type": "realtime",
            "model": model,
            "audio": {
                "output": {
                    "voice": voice
                }
            }
        }
    });

    let secret_slice = [api_key.as_str().to_string()];

    let resp = client
        .post(&endpoints.openai_client_secrets_url)
        .bearer_auth(api_key.as_str())
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            redact_secrets(
                &format!("Failed to request OpenAI Realtime ephemeral token: {}", e),
                &secret_slice,
            )
        })?;

    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let safe_body = redact_secrets(&text, &secret_slice);
        return Err(format!(
            "OpenAI Realtime ephemeral token request failed (HTTP {}): {}",
            status.as_u16(),
            truncate_for_error(&safe_body, 300)
        ));
    }

    let parsed: Value = serde_json::from_str(&text)
        .map_err(|e| format!("Invalid OpenAI Realtime token response JSON: {}", e))?;

    let token = parsed
        .get("value")
        .and_then(|v| v.as_str())
        .or_else(|| {
            parsed
                .get("client_secret")
                .and_then(|cs| cs.get("value"))
                .and_then(|v| v.as_str())
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "OpenAI Realtime token response did not include an ephemeral client secret".to_string()
        })?
        .to_string();

    if token == api_key.as_str() {
        return Err("Refusing to return raw provider API key as ephemeral token".to_string());
    }

    let expires_at = parsed
        .get("expires_at")
        .or_else(|| parsed.get("client_secret").and_then(|cs| cs.get("expires_at")))
        .and_then(|v| {
            if let Some(ts) = v.as_i64() {
                chrono::DateTime::<Utc>::from_timestamp(ts, 0).map(|dt| dt.to_rfc3339())
            } else {
                v.as_str().map(str::to_string)
            }
        });

    Ok(VoiceLiveSessionToken {
        provider: VoiceLiveProvider::Openai,
        token,
        model: model.to_string(),
        voice: voice.to_string(),
        expires_at,
        endpoint_url: endpoints.openai_realtime_calls_url.clone(),
    })
}

fn truncate_for_error(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        let truncated: String = text.chars().take(max_chars).collect();
        format!("{}...", truncated)
    }
}

// ---------------------------------------------------------------------------
// Global Workspace Controller Tool Dispatcher
// ---------------------------------------------------------------------------

pub async fn execute_voice_live_tool(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: Arc<AcpSessionManager>,
    tool_name: String,
    arguments: Value,
) -> Result<VoiceLiveToolResult, String> {
    let tool = tool_name.trim();
    let args = match arguments {
        Value::Object(map) => Value::Object(map),
        Value::Null => json!({}),
        other => {
            return Err(format!(
                "Invalid arguments for tool '{}': expected JSON object, got {}",
                tool, other
            ));
        }
    };

    match tool {
        "list_projects" => handle_list_projects(db).await,
        "list_sessions" => handle_list_sessions(db, &acp_manager, &args).await,
        "get_session_status" => handle_get_session_status(db, &acp_manager, &args).await,
        "create_session" => handle_create_session(sink, db, acp_manager, &args).await,
        "switch_session" => handle_switch_session(sink, db, &args).await,
        "delete_session" => handle_delete_session(sink, db, &acp_manager, &args).await,
        "send_prompt" => handle_send_prompt(sink, db, acp_manager, &args).await,
        "cancel_session" => handle_cancel_session(sink, db, &acp_manager, &args).await,
        "respond_permission" => handle_respond_permission(db, &acp_manager, &args).await,
        "answer_question" => handle_answer_question(sink, db, acp_manager, &args).await,
        "navigate_ui" => handle_navigate_ui(sink, db, &args).await,
        other => Err(format!("Unknown voice live tool '{}'", other)),
    }
}

fn arg_str<'a>(args: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = args.get(*key).and_then(|v| v.as_str()) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

fn arg_bool(args: &Value, keys: &[&str]) -> bool {
    for key in keys {
        if let Some(b) = args.get(*key).and_then(|v| v.as_bool()) {
            return b;
        }
    }
    false
}

fn arg_usize(args: &Value, keys: &[&str]) -> Option<usize> {
    for key in keys {
        if let Some(v) = args.get(*key) {
            if let Some(n) = v.as_u64() {
                return Some(n as usize);
            }
            if let Some(s) = v.as_str() {
                if let Ok(n) = s.trim().parse::<usize>() {
                    return Some(n);
                }
            }
        }
    }
    None
}

fn normalize_lookup_key(input: &str) -> String {
    input
        .chars()
        .map(|c| {
            if c.is_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_standalone_project_alias(query: &str) -> bool {
    matches!(
        normalize_lookup_key(query).as_str(),
        "standalone" | "quick chats" | "quick chat" | "none" | "no project"
    )
}

async fn resolve_project(db: &Db, query: &str) -> Result<Project, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("Project identifier cannot be empty".to_string());
    }

    if let Ok(proj) = service::get_project(db, trimmed.to_string()).await {
        return Ok(proj);
    }

    let projects = service::list_projects(db).await?;
    if projects.is_empty() {
        return Err(format!(
            "No project found matching '{}' (no projects exist yet).",
            trimmed
        ));
    }

    // 1. Exact case-insensitive name match
    let exact: Vec<&Project> = projects
        .iter()
        .filter(|p| p.name.trim().eq_ignore_ascii_case(trimmed))
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0].clone());
    }

    // 2. Normalized slug/name match (e.g. "skyward_salvage" -> "SKYWARD SALVAGE")
    let norm_q = normalize_lookup_key(trimmed);
    if !norm_q.is_empty() {
        let normalized_exact: Vec<&Project> = projects
            .iter()
            .filter(|p| normalize_lookup_key(&p.name) == norm_q)
            .collect();
        if normalized_exact.len() == 1 {
            return Ok(normalized_exact[0].clone());
        }

        // 3. Normalized substring match
        let substring: Vec<&Project> = projects
            .iter()
            .filter(|p| {
                let norm_name = normalize_lookup_key(&p.name);
                norm_name.contains(&norm_q)
                    || (norm_name.len() >= 3 && norm_q.contains(&norm_name))
            })
            .collect();
        if substring.len() == 1 {
            return Ok(substring[0].clone());
        }
        if substring.len() > 1 {
            let names: Vec<String> = substring
                .iter()
                .take(6)
                .map(|p| format!("'{}' ({})", p.name, p.id))
                .collect();
            return Err(format!(
                "Multiple projects match '{}': {}. Please specify which project you mean.",
                trimmed,
                names.join(", ")
            ));
        }
    }

    let available: Vec<String> = projects.iter().take(10).map(|p| p.name.clone()).collect();
    Err(format!(
        "No project found matching '{}'. Available projects: {}.",
        trimmed,
        available.join(", ")
    ))
}

async fn resolve_agent_connection(db: &Db, query: &str) -> Result<AgentConnection, String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err("Agent connection identifier cannot be empty".to_string());
    }

    if let Ok(agent) = service::get_agent_connection(db, trimmed.to_string()).await {
        return Ok(agent);
    }

    let agents = service::list_agent_connections(db).await?;
    if agents.is_empty() {
        return Err(format!(
            "No agent connection found matching '{}' (no agents are configured).",
            trimmed
        ));
    }

    let exact: Vec<&AgentConnection> = agents
        .iter()
        .filter(|a| a.name.trim().eq_ignore_ascii_case(trimmed))
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0].clone());
    }

    let norm_q = normalize_lookup_key(trimmed);
    if !norm_q.is_empty() {
        let normalized_exact: Vec<&AgentConnection> = agents
            .iter()
            .filter(|a| normalize_lookup_key(&a.name) == norm_q)
            .collect();
        if normalized_exact.len() == 1 {
            return Ok(normalized_exact[0].clone());
        }

        let substring: Vec<&AgentConnection> = agents
            .iter()
            .filter(|a| normalize_lookup_key(&a.name).contains(&norm_q))
            .collect();
        if substring.len() == 1 {
            return Ok(substring[0].clone());
        }
        if substring.len() > 1 {
            let names: Vec<String> = substring
                .iter()
                .take(6)
                .map(|a| format!("'{}' ({})", a.name, a.id))
                .collect();
            return Err(format!(
                "Multiple agents match '{}': {}. Please specify which agent you mean.",
                trimmed,
                names.join(", ")
            ));
        }
    }

    let available: Vec<String> = agents.iter().take(10).map(|a| a.name.clone()).collect();
    Err(format!(
        "No agent connection found matching '{}'. Available agents: {}.",
        trimmed,
        available.join(", ")
    ))
}

async fn project_name_map(db: &Db) -> HashMap<String, String> {
    service::list_projects(db)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|p| (p.id, p.name))
        .collect()
}

fn format_session_disambiguation(
    sessions: &[&Session],
    proj_names: &HashMap<String, String>,
) -> String {
    sessions
        .iter()
        .take(5)
        .map(|s| {
            let proj_label = s
                .project_id
                .as_ref()
                .and_then(|pid| proj_names.get(pid))
                .map(|n| format!(" in {}", n))
                .unwrap_or_else(|| " (Quick Chat)".to_string());
            format!("'{}'{} [{}]", s.title, proj_label, s.id)
        })
        .collect::<Vec<_>>()
        .join(", ")
}

async fn resolve_session(
    db: &Db,
    session_ref: &str,
    project_hint: Option<&str>,
) -> Result<Session, String> {
    let trimmed = session_ref.trim();
    if trimmed.is_empty() {
        return Err("Session identifier cannot be empty".to_string());
    }

    // 1. Exact session UUID match
    if let Ok(session) = service::get_session(db, trimmed.to_string()).await {
        return Ok(session);
    }

    // 2. Support composite "project:title" references (e.g. "skyward_salvage:new_biome")
    let mut effective_project: Option<Project> = None;
    let mut title_query = trimmed.to_string();

    if let Some(hint) = project_hint.map(str::trim).filter(|s| !s.is_empty()) {
        if !is_standalone_project_alias(hint) {
            effective_project = Some(resolve_project(db, hint).await?);
        }
    } else if let Some((left, right)) = trimmed.split_once(':') {
        let left_t = left.trim();
        let right_t = right.trim();
        if !left_t.is_empty() && !right_t.is_empty() {
            if let Ok(proj) = resolve_project(db, left_t).await {
                effective_project = Some(proj);
                title_query = right_t.to_string();
            }
        }
    }

    let proj_names = project_name_map(db).await;
    let mut candidates: Vec<Session> = Vec::new();
    if let Some(ref proj) = effective_project {
        candidates.extend(service::list_sessions_for_project(db, proj.id.clone()).await?);
    } else if project_hint
        .map(is_standalone_project_alias)
        .unwrap_or(false)
    {
        candidates.extend(service::list_standalone_sessions(db).await?);
    } else {
        for pid in proj_names.keys() {
            if let Ok(list) = service::list_sessions_for_project(db, pid.clone()).await {
                candidates.extend(list);
            }
        }
        if let Ok(standalone) = service::list_standalone_sessions(db).await {
            candidates.extend(standalone);
        }
    }

    // Exclude internal subagent/teamwork worker sub-sessions from fuzzy title lookup
    candidates.retain(|s| s.parent_session_id.is_none());
    candidates.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

    // Exact case-insensitive title match
    let exact: Vec<&Session> = candidates
        .iter()
        .filter(|s| s.title.trim().eq_ignore_ascii_case(&title_query))
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0].clone());
    }
    if exact.len() > 1 {
        return Err(format!(
            "Multiple sessions match '{}': {}. Please specify which session (or pass its exact sessionId).",
            trimmed,
            format_session_disambiguation(&exact, &proj_names)
        ));
    }

    // Normalized title match (handles underscores/hyphens/case)
    let norm_q = normalize_lookup_key(&title_query);
    if !norm_q.is_empty() {
        let normalized_exact: Vec<&Session> = candidates
            .iter()
            .filter(|s| normalize_lookup_key(&s.title) == norm_q)
            .collect();
        if normalized_exact.len() == 1 {
            return Ok(normalized_exact[0].clone());
        }
        if normalized_exact.len() > 1 {
            return Err(format!(
                "Multiple sessions match '{}': {}. Please specify which session (or pass its exact sessionId).",
                trimmed,
                format_session_disambiguation(&normalized_exact, &proj_names)
            ));
        }

        // Substring match on normalized title
        let substring: Vec<&Session> = candidates
            .iter()
            .filter(|s| normalize_lookup_key(&s.title).contains(&norm_q))
            .collect();
        if substring.len() == 1 {
            return Ok(substring[0].clone());
        }
        if substring.len() > 1 {
            return Err(format!(
                "Multiple sessions match '{}': {}. Please specify which session (or pass its exact sessionId).",
                trimmed,
                format_session_disambiguation(&substring, &proj_names)
            ));
        }
    }

    if let Some(proj) = effective_project {
        Err(format!(
            "No chat session matching '{}' was found in project '{}'. Call list_sessions with projectName '{}' to see available chats.",
            title_query, proj.name, proj.name
        ))
    } else {
        Err(format!(
            "No chat session matching '{}' was found (it may not have been created yet). Call create_session with title and prompt to create a new chat and send the prompt, or call list_sessions to see existing chats and their IDs.",
            trimmed
        ))
    }
}

fn derive_session_title_from_prompt(content: &str) -> Option<String> {
    let compact: String = content.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return None;
    }
    const MAX_LEN: usize = 48;
    if compact.chars().count() <= MAX_LEN {
        return Some(compact);
    }
    let truncated: String = compact.chars().take(MAX_LEN).collect();
    if let Some(last_space) = truncated.rfind(' ') {
        if last_space >= 16 {
            return Some(format!("{}...", truncated[..last_space].trim_end()));
        }
    }
    Some(format!("{}...", truncated.trim_end()))
}

fn emit_ui_action(sink: &Option<Arc<dyn EventSink>>, ui_action: &Value) {
    if let Some(s) = sink {
        s.emit("voice-live-ui-action", ui_action.clone());
    }
}

async fn handle_list_projects(db: &Db) -> Result<VoiceLiveToolResult, String> {
    let projects = service::list_projects(db).await?;
    let items: Vec<Value> = projects
        .into_iter()
        .map(|p| {
            json!({
                "id": p.id,
                "name": p.name,
                "description": p.description,
                "workingDir": p.working_dir,
                "defaultAgentConnectionId": p.default_agent_connection_id,
                "permissionPolicy": p.permission_policy,
            })
        })
        .collect();
    Ok(VoiceLiveToolResult::success(
        "list_projects",
        json!({ "projects": items, "count": items.len() }),
    ))
}

async fn handle_list_sessions(
    db: &Db,
    acp_manager: &AcpSessionManager,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let project_ref = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);
    let query_filter = arg_str(args, &["query", "search", "title"]);
    let include_subagents = arg_bool(args, &["includeSubagents", "include_subagents"]);
    let limit = arg_usize(args, &["limit"]).unwrap_or(25).clamp(1, 100);

    let active = service::list_active_sessions(db, acp_manager).await?;
    let proj_names = project_name_map(db).await;

    let mut resolved_project_meta: Option<Value> = None;
    let mut sessions = Vec::new();
    if let Some(pref) = project_ref {
        if is_standalone_project_alias(pref) {
            sessions.extend(service::list_standalone_sessions(db).await?);
        } else {
            let proj = resolve_project(db, pref).await?;
            resolved_project_meta = Some(json!({
                "id": proj.id,
                "name": proj.name,
            }));
            sessions.extend(service::list_sessions_for_project(db, proj.id).await?);
        }
    } else {
        for pid in proj_names.keys() {
            if let Ok(list) = service::list_sessions_for_project(db, pid.clone()).await {
                sessions.extend(list);
            }
        }
        if let Ok(standalone) = service::list_standalone_sessions(db).await {
            sessions.extend(standalone);
        }
    }

    if !include_subagents {
        sessions.retain(|s| s.parent_session_id.is_none());
    }

    if let Some(q) = query_filter {
        let norm_q = normalize_lookup_key(q);
        if !norm_q.is_empty() {
            sessions.retain(|s| {
                let title_match = normalize_lookup_key(&s.title).contains(&norm_q);
                let proj_match = s
                    .project_id
                    .as_ref()
                    .and_then(|pid| proj_names.get(pid))
                    .map(|name| normalize_lookup_key(name).contains(&norm_q))
                    .unwrap_or(false);
                title_match || proj_match
            });
        }
    }

    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let total_count = sessions.len();
    sessions.truncate(limit);

    let items: Vec<Value> = sessions
        .into_iter()
        .map(|s| {
            let is_running = active.prompt_session_ids.contains(&s.id)
                || active.teamwork_session_ids.contains(&s.id);
            let has_pending_permission = active.pending_permission_session_ids.contains(&s.id);
            let project_name = s
                .project_id
                .as_ref()
                .and_then(|pid| proj_names.get(pid))
                .cloned();
            json!({
                "id": s.id,
                "projectId": s.project_id,
                "projectName": project_name,
                "title": s.title,
                "agentConnectionId": s.agent_connection_id,
                "isRunning": is_running,
                "hasPendingPermission": has_pending_permission,
                "createdAt": s.created_at,
                "updatedAt": s.updated_at,
            })
        })
        .collect();

    let mut data = json!({
        "sessions": items,
        "count": items.len(),
        "totalCount": total_count,
    });
    if let Some(proj_meta) = resolved_project_meta {
        data["project"] = proj_meta;
    }

    Ok(VoiceLiveToolResult::success("list_sessions", data))
}

async fn handle_get_session_status(
    db: &Db,
    acp_manager: &AcpSessionManager,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let session_ref = arg_str(args, &["sessionId", "session_id", "title", "sessionTitle"])
        .ok_or_else(|| "Missing required 'sessionId' for get_session_status".to_string())?;
    let project_hint = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);
    let session = resolve_session(db, session_ref, project_hint).await?;
    let live = service::get_session_live_state(acp_manager, session.id.clone()).await;
    let messages = service::list_messages_for_session(db, session.id.clone()).await?;
    let proj_names = project_name_map(db).await;
    let project_name = session
        .project_id
        .as_ref()
        .and_then(|pid| proj_names.get(pid))
        .cloned();

    let tool_message_count = messages.iter().filter(|m| m.role == "tool").count();
    let conversational: Vec<_> = messages
        .iter()
        .filter(|m| m.role == "user" || m.role == "assistant")
        .collect();
    let source_messages: Vec<_> = if conversational.is_empty() {
        messages.iter().collect()
    } else {
        conversational
    };

    let recent_messages: Vec<Value> = source_messages
        .into_iter()
        .rev()
        .take(6)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .map(|m| {
            json!({
                "id": m.id,
                "role": m.role,
                "content": truncate_for_error(&m.content, 500),
                "createdAt": m.created_at,
            })
        })
        .collect();

    let is_running = live.as_ref().map(|l| l.is_running).unwrap_or(false);
    let pending_permissions = live
        .as_ref()
        .map(|l| l.pending_permissions.clone())
        .unwrap_or_default();
    let streaming_preview = live
        .as_ref()
        .map(|l| truncate_for_error(&l.streaming_text, 400))
        .unwrap_or_default();

    Ok(VoiceLiveToolResult::success(
        "get_session_status",
        json!({
            "session": {
                "id": session.id,
                "projectId": session.project_id,
                "projectName": project_name,
                "title": session.title,
                "agentConnectionId": session.agent_connection_id,
            },
            "isRunning": is_running,
            "pendingPermissions": pending_permissions,
            "streamingPreview": streaming_preview,
            "recentMessages": recent_messages,
            "messageCount": messages.len(),
            "toolMessageCount": tool_message_count,
        }),
    ))
}

async fn handle_create_session(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: Arc<AcpSessionManager>,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let project_ref = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);
    let resolved_project = match project_ref {
        Some(pref) if !is_standalone_project_alias(pref) => Some(resolve_project(db, pref).await?),
        _ => None,
    };
    let project_id = resolved_project.as_ref().map(|p| p.id.clone());
    let project_name = resolved_project.as_ref().map(|p| p.name.clone());

    let initial_prompt = arg_str(args, &["prompt", "initialPrompt", "initial_prompt", "content", "message"])
        .map(str::to_string);

    let raw_title = arg_str(args, &["title"]);
    let title = match raw_title {
        Some(t)
            if !t.eq_ignore_ascii_case("New Voice Chat")
                && !t.eq_ignore_ascii_case("New chat")
                && !t.eq_ignore_ascii_case("Quick chat") =>
        {
            t.to_string()
        }
        _ => initial_prompt
            .as_deref()
            .and_then(derive_session_title_from_prompt)
            .unwrap_or_else(|| raw_title.unwrap_or("New Voice Chat").to_string()),
    };

    let agent_ref = arg_str(
        args,
        &[
            "agentConnectionId",
            "agent_connection_id",
            "agentName",
            "agent_name",
        ],
    );
    let mut agent_connection_id = match agent_ref {
        Some(aref) => Some(resolve_agent_connection(db, aref).await?.id),
        None => None,
    };
    if agent_connection_id.is_none() {
        if let Some(ref proj) = resolved_project {
            agent_connection_id = proj.default_agent_connection_id.clone();
        }
    }

    let session = service::create_session(db, project_id, title, agent_connection_id).await?;

    let mut message_id: Option<String> = None;
    let mut prompt_dispatched = false;
    if let Some(prompt_content) = initial_prompt {
        let msg = service::create_message(
            db,
            session.id.clone(),
            "user".to_string(),
            prompt_content.clone(),
            None,
        )
        .await?;
        message_id = Some(msg.id.clone());
        prompt_dispatched = true;

        if let Some(ref s) = sink {
            s.emit(
                "prompt-update",
                json!({
                    "session_id": session.id,
                    "type": "turnStarted",
                    "messageId": msg.id,
                }),
            );
        }

        let db_clone = db.clone();
        let sid_clone = session.id.clone();
        let sink_clone = sink.clone();
        tokio::spawn(async move {
            if let Err(err) = service::send_prompt(
                sink_clone.clone(),
                &db_clone,
                &acp_manager,
                sid_clone.clone(),
                prompt_content,
                None,
            )
            .await
            {
                if let Some(ref s) = sink_clone {
                    s.emit(
                        "prompt-update",
                        json!({
                            "session_id": sid_clone,
                            "type": "error",
                            "message": err,
                        }),
                    );
                    s.emit(
                        "acp-error",
                        json!({
                            "sessionId": sid_clone,
                            "error": err,
                        }),
                    );
                }
            }
        });
    }

    let mut ui_action = json!({
        "action": "switch_session",
        "sessionId": session.id,
        "projectId": session.project_id,
        "title": session.title,
    });
    if let Some(ref mid) = message_id {
        ui_action["messageId"] = json!(mid);
    }
    emit_ui_action(&sink, &ui_action);

    let mut data = json!({
        "session": {
            "id": session.id,
            "projectId": session.project_id,
            "projectName": project_name,
            "title": session.title,
            "agentConnectionId": session.agent_connection_id,
            "createdAt": session.created_at,
        },
        "promptDispatched": prompt_dispatched,
    });
    if let Some(mid) = message_id {
        data["messageId"] = json!(mid);
    }

    Ok(VoiceLiveToolResult::success_with_ui(
        "create_session",
        data,
        ui_action,
    ))
}

async fn handle_switch_session(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let session_ref = arg_str(args, &["sessionId", "session_id", "title", "sessionTitle"])
        .ok_or_else(|| "Missing required 'sessionId' for switch_session".to_string())?;
    let project_hint = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);
    let session = resolve_session(db, session_ref, project_hint).await?;
    let proj_names = project_name_map(db).await;
    let project_name = session
        .project_id
        .as_ref()
        .and_then(|pid| proj_names.get(pid))
        .cloned();
    let ui_action = json!({
        "action": "switch_session",
        "sessionId": session.id,
        "projectId": session.project_id,
        "title": session.title,
    });
    emit_ui_action(&sink, &ui_action);

    Ok(VoiceLiveToolResult::success_with_ui(
        "switch_session",
        json!({
            "sessionId": session.id,
            "projectId": session.project_id,
            "projectName": project_name,
            "title": session.title,
        }),
        ui_action,
    ))
}

async fn handle_delete_session(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let session_ref = arg_str(args, &["sessionId", "session_id", "title", "sessionTitle"])
        .ok_or_else(|| "Missing required 'sessionId' for delete_session".to_string())?;
    let project_hint = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);
    let session = resolve_session(db, session_ref, project_hint).await?;
    let proj_names = project_name_map(db).await;
    let project_name = session
        .project_id
        .as_ref()
        .and_then(|pid| proj_names.get(pid))
        .cloned();

    if !arg_bool(args, &["confirmed"]) {
        return Ok(VoiceLiveToolResult::confirmation_required(
            "delete_session",
            format!("Delete session '{}' ({})", session.title, session.id),
            json!({
                "sessionId": session.id,
                "title": session.title,
                "projectId": session.project_id,
                "projectName": project_name,
            }),
        ));
    }

    service::delete_session(db, acp_manager, session.id.clone()).await?;
    let ui_action = json!({
        "action": "session_deleted",
        "sessionId": session.id,
        "projectId": session.project_id,
    });
    emit_ui_action(&sink, &ui_action);

    Ok(VoiceLiveToolResult::success_with_ui(
        "delete_session",
        json!({
            "deleted": true,
            "sessionId": session.id,
            "title": session.title,
            "projectId": session.project_id,
            "projectName": project_name,
        }),
        ui_action,
    ))
}

async fn handle_send_prompt(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: Arc<AcpSessionManager>,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let session_ref = arg_str(args, &["sessionId", "session_id", "title", "sessionTitle"])
        .ok_or_else(|| "Missing required 'sessionId' for send_prompt".to_string())?;
    let project_hint = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);
    let content = arg_str(args, &["content", "prompt", "message"])
        .ok_or_else(|| "Missing required 'content' for send_prompt".to_string())?
        .to_string();

    let mut session = resolve_session(db, session_ref, project_hint).await?;

    // Auto-title generic "New Voice Chat" sessions from their first prompt
    if session.title.trim().eq_ignore_ascii_case("New Voice Chat") {
        let is_empty = service::list_messages_for_session(db, session.id.clone())
            .await
            .map(|msgs| msgs.is_empty())
            .unwrap_or(false);
        if is_empty {
            if let Some(derived) = derive_session_title_from_prompt(&content) {
                if let Ok(updated) =
                    service::update_session_title(db, session.id.clone(), derived).await
                {
                    session = updated;
                }
            }
        }
    }

    let msg = service::create_message(
        db,
        session.id.clone(),
        "user".to_string(),
        content.clone(),
        None,
    )
    .await?;

    if let Some(ref s) = sink {
        s.emit(
            "prompt-update",
            json!({
                "session_id": session.id,
                "type": "turnStarted",
                "messageId": msg.id,
            }),
        );
    }

    let db_clone = db.clone();
    let sid_clone = session.id.clone();
    let sink_clone = sink.clone();
    tokio::spawn(async move {
        if let Err(err) = service::send_prompt(
            sink_clone.clone(),
            &db_clone,
            &acp_manager,
            sid_clone.clone(),
            content,
            None,
        )
        .await
        {
            if let Some(ref s) = sink_clone {
                s.emit(
                    "prompt-update",
                    json!({
                        "session_id": sid_clone,
                        "type": "error",
                        "message": err,
                    }),
                );
                s.emit(
                    "acp-error",
                    json!({
                        "sessionId": sid_clone,
                        "error": err,
                    }),
                );
            }
        }
    });

    let ui_action = json!({
        "action": "switch_session",
        "sessionId": session.id,
        "projectId": session.project_id,
        "title": session.title,
        "messageId": msg.id,
    });
    emit_ui_action(&sink, &ui_action);

    Ok(VoiceLiveToolResult::success_with_ui(
        "send_prompt",
        json!({
            "dispatched": true,
            "sessionId": session.id,
            "title": session.title,
            "messageId": msg.id,
        }),
        ui_action,
    ))
}

async fn handle_cancel_session(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: &AcpSessionManager,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let session_ref = arg_str(args, &["sessionId", "session_id", "title", "sessionTitle"])
        .ok_or_else(|| "Missing required 'sessionId' for cancel_session".to_string())?;
    let project_hint = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);
    let session = resolve_session(db, session_ref, project_hint).await?;

    if !arg_bool(args, &["confirmed"]) {
        return Ok(VoiceLiveToolResult::confirmation_required(
            "cancel_session",
            format!("Cancel active turn in session '{}' ({})", session.title, session.id),
            json!({
                "sessionId": session.id,
                "title": session.title,
            }),
        ));
    }

    service::cancel_prompt(sink, acp_manager, session.id.clone()).await?;
    Ok(VoiceLiveToolResult::success(
        "cancel_session",
        json!({
            "cancelled": true,
            "sessionId": session.id,
            "title": session.title,
        }),
    ))
}

async fn handle_respond_permission(
    db: &Db,
    acp_manager: &AcpSessionManager,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let explicit_request_id = arg_str(args, &["requestId", "request_id"]).map(str::to_string);
    let raw_session_hint = arg_str(args, &["sessionId", "session_id", "title", "sessionTitle"]);
    let project_hint = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);
    let session_id_hint = match raw_session_hint {
        Some(raw) => match resolve_session(db, raw, project_hint).await {
            Ok(s) => Some(s.id),
            Err(_) => Some(raw.to_string()),
        },
        None => None,
    };
    let decision = arg_str(args, &["decision", "action"]).map(|s| s.to_ascii_lowercase());
    let explicit_option_id = arg_str(args, &["optionId", "option_id"]).map(str::to_string);
    let scope = arg_str(args, &["scope"]).map(str::to_string);

    // Resolve the target pending permission from requestId or unambiguous sessionId.
    let (request_id, pending_session_id, tool_name, payload) = {
        let map = acp_manager.pending_permissions.lock().await;
        if let Some(ref rid) = explicit_request_id {
            let p = map
                .get(rid)
                .ok_or_else(|| format!("Pending permission request '{}' not found", rid))?;
            (
                rid.clone(),
                p.session_id.clone(),
                p.tool_name.clone(),
                p.event_payload.clone(),
            )
        } else if let Some(ref sid) = session_id_hint {
            let matches: Vec<_> = map
                .iter()
                .filter(|(_, p)| p.session_id == *sid)
                .collect();
            match matches.len() {
                0 => {
                    return Err(format!(
                        "No pending permission request found for session '{}'",
                        sid
                    ));
                }
                1 => {
                    let (rid, p) = matches[0];
                    (
                        rid.clone(),
                        p.session_id.clone(),
                        p.tool_name.clone(),
                        p.event_payload.clone(),
                    )
                }
                n => {
                    return Err(format!(
                        "Session '{}' has {} pending permission requests; specify 'requestId'",
                        sid, n
                    ));
                }
            }
        } else {
            return Err(
                "Missing required 'requestId' (or 'sessionId') for respond_permission".to_string(),
            );
        }
    };

    let resolved_option_id: Option<String> = if let Some(opt_id) = explicit_option_id {
        Some(opt_id)
    } else {
        match decision.as_deref() {
            Some("deny") | Some("reject") | Some("cancel") => None,
            Some("allow") | Some("approve") | None => {
                let options: Vec<PermissionOption> = payload
                    .get("options")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                service::pick_allow_option_id(&options)
                    .or_else(|| options.first().map(|o| o.option_id.clone()))
            }
            Some(other) => {
                return Err(format!(
                    "Invalid permission decision '{}'; expected 'allow' or 'deny' (or provide 'optionId')",
                    other
                ));
            }
        }
    };

    let decision_label = if resolved_option_id.is_some() {
        "allow"
    } else {
        "deny"
    };

    if !arg_bool(args, &["confirmed"]) {
        return Ok(VoiceLiveToolResult::confirmation_required(
            "respond_permission",
            format!(
                "{} permission request '{}' for tool '{}' in session '{}'",
                if decision_label == "allow" {
                    "Approve"
                } else {
                    "Deny"
                },
                request_id,
                tool_name,
                pending_session_id
            ),
            json!({
                "requestId": request_id,
                "sessionId": pending_session_id,
                "toolName": tool_name,
                "decision": decision_label,
                "optionId": resolved_option_id,
                "scope": scope,
            }),
        ));
    }

    service::respond_permission(
        db,
        acp_manager,
        request_id.clone(),
        resolved_option_id.clone(),
        scope.clone(),
    )
    .await?;

    Ok(VoiceLiveToolResult::success(
        "respond_permission",
        json!({
            "resolved": true,
            "requestId": request_id,
            "sessionId": pending_session_id,
            "toolName": tool_name,
            "decision": decision_label,
            "optionId": resolved_option_id,
            "scope": scope,
        }),
    ))
}

async fn handle_answer_question(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    acp_manager: Arc<AcpSessionManager>,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let session_ref = arg_str(args, &["sessionId", "session_id", "title", "sessionTitle"])
        .ok_or_else(|| "Missing required 'sessionId' for answer_question".to_string())?;
    let project_hint = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);

    let answer = if let Some(s) = arg_str(args, &["answer", "response", "content"]) {
        s.to_string()
    } else if let Some(arr) = args.get("answers").and_then(|v| v.as_array()) {
        let joined: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
            .map(str::to_string)
            .collect();
        if joined.is_empty() {
            return Err("Missing required 'answer' for answer_question".to_string());
        }
        joined.join("\n")
    } else {
        return Err("Missing required 'answer' for answer_question".to_string());
    };

    let session = resolve_session(db, session_ref, project_hint).await?;
    let msg = service::create_message(
        db,
        session.id.clone(),
        "user".to_string(),
        answer.clone(),
        None,
    )
    .await?;

    if let Some(ref s) = sink {
        s.emit(
            "prompt-update",
            json!({
                "session_id": session.id,
                "type": "turnStarted",
                "messageId": msg.id,
            }),
        );
    }

    let db_clone = db.clone();
    let sid_clone = session.id.clone();
    let sink_clone = sink.clone();
    tokio::spawn(async move {
        if let Err(err) = service::send_prompt(
            sink_clone.clone(),
            &db_clone,
            &acp_manager,
            sid_clone.clone(),
            answer,
            None,
        )
        .await
        {
            if let Some(ref s) = sink_clone {
                s.emit(
                    "prompt-update",
                    json!({
                        "session_id": sid_clone,
                        "type": "error",
                        "message": err,
                    }),
                );
                s.emit(
                    "acp-error",
                    json!({
                        "sessionId": sid_clone,
                        "error": err,
                    }),
                );
            }
        }
    });

    let ui_action = json!({
        "action": "switch_session",
        "sessionId": session.id,
        "projectId": session.project_id,
        "title": session.title,
        "messageId": msg.id,
    });
    emit_ui_action(&sink, &ui_action);

    Ok(VoiceLiveToolResult::success_with_ui(
        "answer_question",
        json!({
            "answered": true,
            "sessionId": session.id,
            "messageId": msg.id,
        }),
        ui_action,
    ))
}

async fn handle_navigate_ui(
    sink: Option<Arc<dyn EventSink>>,
    db: &Db,
    args: &Value,
) -> Result<VoiceLiveToolResult, String> {
    let target = arg_str(args, &["target", "action", "view"])
        .ok_or_else(|| "Missing required 'target' for navigate_ui".to_string())?;

    let mut ui_action = serde_json::Map::new();
    ui_action.insert("action".to_string(), json!("navigate_ui"));
    ui_action.insert("target".to_string(), json!(target));

    let project_ref = arg_str(args, &["projectId", "project_id", "projectName", "project_name"]);
    let resolved_project = match project_ref {
        Some(pref) if !is_standalone_project_alias(pref) => Some(resolve_project(db, pref).await?),
        _ => None,
    };
    if let Some(ref proj) = resolved_project {
        ui_action.insert("projectId".to_string(), json!(proj.id));
    }

    if let Some(sref) = arg_str(args, &["sessionId", "session_id", "title", "sessionTitle"]) {
        let session =
            resolve_session(db, sref, resolved_project.as_ref().map(|p| p.id.as_str())).await?;
        ui_action.insert("sessionId".to_string(), json!(session.id));
        if resolved_project.is_none() {
            if let Some(ref pid) = session.project_id {
                ui_action.insert("projectId".to_string(), json!(pid));
            }
        }
    }

    if let Some(tab) = arg_str(args, &["settingsTab", "settings_tab", "tab"]) {
        ui_action.insert("settingsTab".to_string(), json!(tab));
    }
    if let Some(panel) = arg_str(args, &["panel"]) {
        ui_action.insert("panel".to_string(), json!(panel));
    }

    let action_val = Value::Object(ui_action);
    emit_ui_action(&sink, &action_val);

    let mut data = json!({ "navigated": true, "target": target });
    if let Some(proj) = resolved_project {
        data["projectId"] = json!(proj.id);
        data["projectName"] = json!(proj.name);
    }

    Ok(VoiceLiveToolResult::success_with_ui(
        "navigate_ui",
        data,
        action_val,
    ))
}

/// Canonical tool schema declarations for Live Voice providers (Gemini Live & OpenAI Realtime).
pub fn voice_live_tool_declarations() -> Value {
    json!([
        {
            "name": "list_projects",
            "description": "List all projects in Helix with their IDs, names, descriptions, and working directories.",
            "parameters": { "type": "object", "properties": {} }
        },
        {
            "name": "list_sessions",
            "description": "List or search chat sessions across Helix or within a specific project (by projectId or projectName), including projectName, running status, and pending permissions.",
            "parameters": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Optional project ID or project name to filter sessions." },
                    "projectName": { "type": "string", "description": "Optional project name (case-insensitive) to filter sessions, or 'standalone' for Quick Chats." },
                    "query": { "type": "string", "description": "Optional search text to filter sessions by title or project name." },
                    "limit": { "type": "integer", "description": "Optional max number of sessions to return (default 25, max 100)." }
                }
            }
        },
        {
            "name": "get_session_status",
            "description": "Get detailed live status, pending permission requests, streaming preview, and recent user/assistant messages for a session.",
            "parameters": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Session ID (preferred) or session title to inspect." },
                    "projectName": { "type": "string", "description": "Optional project name to disambiguate when looking up by title." }
                },
                "required": ["sessionId"]
            }
        },
        {
            "name": "create_session",
            "description": "Create a new chat session (optionally inside a project) and focus it in the UI. Automatically assigns the project or workspace default agent if omitted.",
            "parameters": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string", "description": "Optional project ID (or project name) to create the session under." },
                    "projectName": { "type": "string", "description": "Optional project name to create the session under." },
                    "title": { "type": "string", "description": "Short descriptive title for the new session." },
                    "agentConnectionId": { "type": "string", "description": "Optional agent connection ID or agent name." }
                }
            }
        },
        {
            "name": "switch_session",
            "description": "Switch the active Helix UI view to focus an existing session.",
            "parameters": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Session ID (preferred) or session title to switch to." },
                    "projectName": { "type": "string", "description": "Optional project name to disambiguate when looking up by title." }
                },
                "required": ["sessionId"]
            }
        },
        {
            "name": "delete_session",
            "description": "Delete a session permanently. Requires explicit user confirmation (call with confirmed: false first so the confirmation card appears, then confirmed: true after the user confirms).",
            "parameters": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Session ID (preferred) or session title to delete." },
                    "projectName": { "type": "string", "description": "Optional project name to disambiguate when looking up by title." },
                    "confirmed": { "type": "boolean", "description": "Must be true only after the user explicitly confirms." }
                },
                "required": ["sessionId"]
            }
        },
        {
            "name": "send_prompt",
            "description": "Send a prompt message to a session's coding agent asynchronously and focus the session.",
            "parameters": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Target session ID (preferred) or session title." },
                    "projectName": { "type": "string", "description": "Optional project name to disambiguate when looking up by title." },
                    "content": { "type": "string", "description": "Prompt text to send to the agent." }
                },
                "required": ["sessionId", "content"]
            }
        },
        {
            "name": "cancel_session",
            "description": "Cancel the currently running agent turn in a session. Requires explicit user confirmation (confirmed: true).",
            "parameters": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Session ID (preferred) or session title to cancel." },
                    "projectName": { "type": "string", "description": "Optional project name to disambiguate when looking up by title." },
                    "confirmed": { "type": "boolean", "description": "Must be true only after the user explicitly confirms." }
                },
                "required": ["sessionId"]
            }
        },
        {
            "name": "respond_permission",
            "description": "Approve or deny a pending tool permission request. Requires explicit user confirmation (confirmed: true).",
            "parameters": {
                "type": "object",
                "properties": {
                    "requestId": { "type": "string" },
                    "sessionId": { "type": "string" },
                    "decision": { "type": "string", "enum": ["allow", "deny"] },
                    "optionId": { "type": "string" },
                    "scope": { "type": "string" },
                    "confirmed": { "type": "boolean", "description": "Must be true only after the user explicitly confirms." }
                }
            }
        },
        {
            "name": "answer_question",
            "description": "Answer an agent's ask_question prompt in a session.",
            "parameters": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "description": "Session ID (preferred) or session title waiting for an answer." },
                    "projectName": { "type": "string", "description": "Optional project name to disambiguate when looking up by title." },
                    "answer": { "type": "string" }
                },
                "required": ["sessionId", "answer"]
            }
        },
        {
            "name": "navigate_ui",
            "description": "Navigate the Helix UI (e.g., open settings, select a project, open memory or MCP modal, or switch side panels).",
            "parameters": {
                "type": "object",
                "properties": {
                    "target": { "type": "string" },
                    "sessionId": { "type": "string" },
                    "projectId": { "type": "string", "description": "Optional project ID or project name when selecting a project." },
                    "projectName": { "type": "string", "description": "Optional project name when selecting a project." },
                    "settingsTab": { "type": "string" },
                    "panel": { "type": "string" }
                },
                "required": ["target"]
            }
        }
    ])
}
