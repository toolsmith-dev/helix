use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, TimeZone, Utc};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use tokio::sync::{watch, Mutex as TokioMutex};
use tokio::task::JoinHandle;
use zeroize::Zeroizing;

use crate::db::Db;
use crate::events::EventSink;

use super::{
    patch_connector_config_json, record_connector_event, ConnectorContext, ConnectorRuntimeState,
    ConnectorStatusReporter, ConnectorTestResult, InboundAttachment, InboundCallbackAction,
    InboundHandler, InboundMessage, MessagingConnector, MessagingConnectorRecord,
    OutboundActionButton, OutboundMessage, OutboundSendResult, PLATFORM_TELEGRAM,
};

pub const TELEGRAM_DEFAULT_API_BASE: &str = "https://api.telegram.org";
pub const TELEGRAM_MAX_MESSAGE_LEN: usize = 4096;
pub const TELEGRAM_MAX_CALLBACK_DATA_BYTES: usize = 64;

/// Slash commands registered via Telegram's `setMyCommands` API on startup.
pub const TELEGRAM_BOT_COMMANDS: &[(&str, &str)] = &[
    ("new", "Start a new Captain or project session (optional: project)"),
    ("clear", "Clear chat context and start fresh"),
    ("model", "View or switch the ACP model"),
    ("agent", "View or switch the ACP agent connection"),
    ("acp", "Alias for /agent (switch ACP agent)"),
    ("config", "View or change ACP config options"),
    ("thinking", "View or set reasoning/thought level"),
    ("permissions", "View or change tool permission policy"),
    ("mode", "Switch execution mode (captain/direct/task_queue)"),
    ("project", "View or switch default project / Captain scope"),
    ("tasks", "List active and recent background tasks"),
    ("task", "Enqueue a background task with worktree"),
    ("projects", "List configured Helix projects"),
    ("sessions", "List recent Helix sessions"),
    ("switch", "Switch this chat to an existing session"),
    ("attach", "Alias for /switch (attach chat to a session)"),
    ("status", "Show active sessions, settings, and queue status"),
    ("cancel", "Cancel a running prompt or task"),
    ("help", "Show available Helix bot commands"),
    ("pair", "Pair your Telegram account with Helix"),
];

/// Build the JSON payload for Telegram's `setMyCommands` endpoint.
pub fn telegram_bot_commands_payload() -> Value {
    let commands: Vec<Value> = TELEGRAM_BOT_COMMANDS
        .iter()
        .map(|(command, description)| {
            json!({
                "command": command,
                "description": description,
            })
        })
        .collect();
    json!({ "commands": commands })
}
const DEFAULT_POLL_TIMEOUT_SECS: u64 = 30;
const DEFAULT_RETRY_BASE_MS: u64 = 1000;
const DEFAULT_RETRY_MAX_MS: u64 = 30_000;

#[derive(Debug, Clone)]
pub struct TelegramConfig {
    pub api_base_url: String,
    pub last_update_id: Option<i64>,
    pub poll_timeout_secs: u64,
    pub retry_base_ms: u64,
    pub retry_max_ms: u64,
}

impl TelegramConfig {
    pub fn from_config_json(raw: &str) -> Self {
        let val = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!({}));
        let api_base_url = val
            .get("apiBaseUrl")
            .or_else(|| val.get("api_base_url"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.trim_end_matches('/').to_string())
            .unwrap_or_else(|| TELEGRAM_DEFAULT_API_BASE.to_string());

        let last_update_id = val
            .get("lastUpdateId")
            .or_else(|| val.get("last_update_id"))
            .and_then(|v| v.as_i64());

        let poll_timeout_secs = val
            .get("pollTimeoutSecs")
            .or_else(|| val.get("poll_timeout_secs"))
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_POLL_TIMEOUT_SECS)
            .min(60);

        let retry_base_ms = val
            .get("retryBaseMs")
            .or_else(|| val.get("retry_base_ms"))
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_RETRY_BASE_MS)
            .clamp(10, 60_000);

        let retry_max_ms = val
            .get("retryMaxMs")
            .or_else(|| val.get("retry_max_ms"))
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_RETRY_MAX_MS)
            .clamp(retry_base_ms, 300_000);

        Self {
            api_base_url,
            last_update_id,
            poll_timeout_secs,
            retry_base_ms,
            retry_max_ms,
        }
    }
}

struct PollTaskHandle {
    shutdown_tx: watch::Sender<bool>,
    join_handle: JoinHandle<()>,
}

struct TelegramConnectorInner {
    db: Db,
    record: MessagingConnectorRecord,
    config: TelegramConfig,
    bot_token: Option<Zeroizing<String>>,
    http: reqwest::Client,
    event_sink: Option<Arc<dyn EventSink>>,
    inbound_handler: Option<Arc<dyn InboundHandler>>,
    status_reporter: Option<ConnectorStatusReporter>,
    poll_task: TokioMutex<Option<PollTaskHandle>>,
}

/// Telegram Bot API adapter implementing [`MessagingConnector`].
#[derive(Clone)]
pub struct TelegramConnector {
    inner: Arc<TelegramConnectorInner>,
}

impl TelegramConnector {
    pub fn new(ctx: ConnectorContext) -> Result<Self, String> {
        let config = TelegramConfig::from_config_json(&ctx.record.config_json);
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(config.poll_timeout_secs.saturating_add(15).max(15)))
            .build()
            .map_err(|e| format!("Failed to initialize Telegram HTTP client: {}", e))?;

        Ok(Self {
            inner: Arc::new(TelegramConnectorInner {
                db: ctx.db,
                record: ctx.record,
                config,
                bot_token: ctx.bot_token,
                http,
                event_sink: ctx.event_sink,
                inbound_handler: ctx.inbound_handler,
                status_reporter: ctx.status_reporter,
                poll_task: TokioMutex::new(None),
            }),
        })
    }

    fn require_token(&self) -> Result<&str, String> {
        self.inner
            .bot_token
            .as_ref()
            .map(|t| t.trim())
            .filter(|t| !t.is_empty())
            .ok_or_else(|| "No bot token secret is configured for this Telegram connector.".to_string())
    }

    fn endpoint(&self, method: &str) -> Result<String, String> {
        let token = self.require_token()?;
        Ok(format!(
            "{}/bot{}/{}",
            self.inner.config.api_base_url, token, method
        ))
    }

    /// Fetch a Telegram file's path via `getFile` and download its raw bytes.
    pub async fn download_file(&self, file_id: &str) -> Result<(String, Vec<u8>), String> {
        let url = self.endpoint("getFile")?;
        let resp = self
            .inner
            .http
            .post(&url)
            .json(&json!({ "file_id": file_id }))
            .send()
            .await
            .map_err(|e| format!("Telegram getFile network error: {}", e))?;
        let body: TelegramApiResponse<TelegramFile> = resp
            .json()
            .await
            .map_err(|e| format!("Invalid Telegram getFile response: {}", e))?;
        if !body.ok {
            return Err(body
                .description
                .unwrap_or_else(|| "Telegram getFile failed".to_string()));
        }
        let file = body
            .result
            .ok_or_else(|| "Telegram getFile returned no result".to_string())?;
        let file_path = file
            .file_path
            .ok_or_else(|| "Telegram getFile did not include file_path".to_string())?;
        let token = self.require_token()?;
        let download_url = format!(
            "{}/file/bot{}/{}",
            self.inner.config.api_base_url, token, file_path
        );
        let bytes_resp = self
            .inner
            .http
            .get(&download_url)
            .send()
            .await
            .map_err(|e| format!("Telegram file download error: {}", e))?;
        if !bytes_resp.status().is_success() {
            return Err(format!(
                "Telegram file download failed with HTTP {}",
                bytes_resp.status()
            ));
        }
        let bytes = bytes_resp
            .bytes()
            .await
            .map_err(|e| format!("Failed reading Telegram file bytes: {}", e))?;
        Ok((file_path, bytes.to_vec()))
    }

    async fn call_get_me(&self) -> Result<TelegramUser, String> {
        let url = self.endpoint("getMe")?;
        let resp = self
            .inner
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("Telegram getMe network error: {}", e))?;
        let status = resp.status();
        let body: TelegramApiResponse<TelegramUser> = resp
            .json()
            .await
            .map_err(|e| format!("Invalid Telegram getMe response (HTTP {}): {}", status, e))?;
        if !body.ok {
            return Err(body
                .description
                .unwrap_or_else(|| format!("Telegram getMe failed (HTTP {})", status)));
        }
        body.result
            .ok_or_else(|| "Telegram getMe returned empty result".to_string())
    }

    async fn call_set_my_commands(&self) {
        let Ok(url) = self.endpoint("setMyCommands") else {
            return;
        };
        let payload = telegram_bot_commands_payload();
        let _ = self.inner.http.post(&url).json(&payload).send().await;
    }

    async fn send_single_chunk(
        &self,
        chat_id: &str,
        thread_id: Option<&str>,
        reply_to_message_id: Option<&str>,
        text: &str,
        parse_mode: Option<&str>,
        buttons: Option<&[Vec<OutboundActionButton>]>,
    ) -> Result<String, String> {
        let url = self.endpoint("sendMessage")?;

        let build_payload = |pm: Option<&str>| -> Value {
            let mut obj = Map::new();
            obj.insert("chat_id".to_string(), parse_chat_id_value(chat_id));
            obj.insert("text".to_string(), Value::String(text.to_string()));
            if let Some(tid) = thread_id.and_then(parse_optional_i64) {
                obj.insert("message_thread_id".to_string(), Value::Number(tid.into()));
            }
            if let Some(rid) = reply_to_message_id.and_then(parse_optional_i64) {
                obj.insert("reply_to_message_id".to_string(), Value::Number(rid.into()));
            }
            if let Some(mode) = pm.map(str::trim).filter(|s| !s.is_empty()) {
                obj.insert("parse_mode".to_string(), Value::String(mode.to_string()));
            }
            if let Some(rows) = buttons {
                if !rows.is_empty() {
                    obj.insert("reply_markup".to_string(), build_inline_keyboard(rows));
                }
            }
            Value::Object(obj)
        };

        let first_payload = build_payload(parse_mode);
        let resp = self
            .inner
            .http
            .post(&url)
            .json(&first_payload)
            .send()
            .await
            .map_err(|e| format!("Telegram sendMessage network error: {}", e))?;

        let status = resp.status();
        let body: TelegramApiResponse<TelegramSentMessage> = resp
            .json()
            .await
            .map_err(|e| format!("Invalid Telegram sendMessage response (HTTP {}): {}", status, e))?;

        if body.ok {
            if let Some(msg) = body.result {
                return Ok(msg.message_id.to_string());
            }
            return Err("Telegram sendMessage returned ok=true without result".to_string());
        }

        // Plain-text fallback when parse_mode caused a 400 parse/entities error.
        let desc = body.description.unwrap_or_default();
        let should_fallback = parse_mode.is_some()
            && (status.as_u16() == 400 || body.error_code == Some(400));
        if should_fallback {
            let fallback_payload = build_payload(None);
            let fb_resp = self
                .inner
                .http
                .post(&url)
                .json(&fallback_payload)
                .send()
                .await
                .map_err(|e| format!("Telegram sendMessage fallback network error: {}", e))?;
            let fb_status = fb_resp.status();
            let fb_body: TelegramApiResponse<TelegramSentMessage> = fb_resp
                .json()
                .await
                .map_err(|e| {
                    format!(
                        "Invalid Telegram sendMessage fallback response (HTTP {}): {}",
                        fb_status, e
                    )
                })?;
            if fb_body.ok {
                if let Some(msg) = fb_body.result {
                    return Ok(msg.message_id.to_string());
                }
            }
            return Err(fb_body.description.unwrap_or_else(|| {
                format!(
                    "Telegram sendMessage fallback failed (HTTP {}; original error: {})",
                    fb_status, desc
                )
            }));
        }

        Err(if desc.is_empty() {
            format!("Telegram sendMessage failed with HTTP {}", status)
        } else {
            format!("Telegram sendMessage failed: {}", desc)
        })
    }

    async fn run_poll_loop(self, mut shutdown_rx: watch::Receiver<bool>) {
        let mut last_update_id = self.inner.config.last_update_id;
        let mut backoff_attempt: u32 = 0;
        let mut was_reconnecting = false;

        loop {
            if *shutdown_rx.borrow() {
                break;
            }

            let poll_res = tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                    continue;
                }
                res = self.poll_once(last_update_id) => res,
            };

            match poll_res {
                Ok(updates) => {
                    backoff_attempt = 0;
                    if was_reconnecting {
                        was_reconnecting = false;
                        if let Some(ref reporter) = self.inner.status_reporter {
                            reporter
                                .report(ConnectorRuntimeState::Connected, None, None)
                                .await;
                        }
                    }

                    let mut max_id = last_update_id;
                    for update in updates {
                        max_id = Some(match max_id {
                            Some(prev) => prev.max(update.update_id),
                            None => update.update_id,
                        });
                        self.dispatch_update(update);
                    }

                    if max_id != last_update_id {
                        last_update_id = max_id;
                        if let Some(uid) = last_update_id {
                            let mut patch = Map::new();
                            patch.insert("lastUpdateId".to_string(), json!(uid));
                            let _ = patch_connector_config_json(
                                &self.inner.db,
                                &self.inner.record.id,
                                patch,
                            )
                            .await;
                        }
                    }
                }
                Err(PollError::Conflict(msg)) => {
                    was_reconnecting = true;
                    backoff_attempt = backoff_attempt.saturating_add(1);
                    let delay_ms = compute_backoff_ms(
                        self.inner.config.retry_base_ms,
                        self.inner.config.retry_max_ms,
                        backoff_attempt,
                    );
                    let summary = format!(
                        "Telegram 409 Conflict (another bot poller or webhook is active): {}",
                        msg
                    );
                    if let Some(ref reporter) = self.inner.status_reporter {
                        reporter
                            .report(
                                ConnectorRuntimeState::Reconnecting,
                                None,
                                Some(summary.clone()),
                            )
                            .await;
                    }
                    let _ = record_connector_event(
                        &self.inner.db,
                        self.inner.event_sink.as_ref(),
                        &self.inner.record.id,
                        "conflict",
                        "warn",
                        &summary,
                        json!({
                            "httpStatus": 409,
                            "retryInMs": delay_ms,
                            "attempt": backoff_attempt,
                        }),
                    )
                    .await;

                    if sleep_or_shutdown(&mut shutdown_rx, Duration::from_millis(delay_ms)).await {
                        break;
                    }
                }
                Err(PollError::Transient {
                    message,
                    retry_after_secs,
                }) => {
                    was_reconnecting = true;
                    backoff_attempt = backoff_attempt.saturating_add(1);
                    let delay_ms = retry_after_secs
                        .map(|s| s.saturating_mul(1000))
                        .unwrap_or_else(|| {
                            compute_backoff_ms(
                                self.inner.config.retry_base_ms,
                                self.inner.config.retry_max_ms,
                                backoff_attempt,
                            )
                        });
                    if let Some(ref reporter) = self.inner.status_reporter {
                        reporter
                            .report(
                                ConnectorRuntimeState::Reconnecting,
                                None,
                                Some(message.clone()),
                            )
                            .await;
                    }
                    let _ = record_connector_event(
                        &self.inner.db,
                        self.inner.event_sink.as_ref(),
                        &self.inner.record.id,
                        "poll_error",
                        "warn",
                        &message,
                        json!({
                            "retryInMs": delay_ms,
                            "attempt": backoff_attempt,
                        }),
                    )
                    .await;

                    if sleep_or_shutdown(&mut shutdown_rx, Duration::from_millis(delay_ms)).await {
                        break;
                    }
                }
            }
        }
    }

    async fn poll_once(&self, last_update_id: Option<i64>) -> Result<Vec<TelegramUpdate>, PollError> {
        let url = self
            .endpoint("getUpdates")
            .map_err(|message| PollError::Transient {
                message,
                retry_after_secs: None,
            })?;

        let mut payload = Map::new();
        payload.insert(
            "timeout".to_string(),
            json!(self.inner.config.poll_timeout_secs),
        );
        payload.insert(
            "allowed_updates".to_string(),
            json!(["message", "callback_query"]),
        );
        if let Some(uid) = last_update_id {
            payload.insert("offset".to_string(), json!(uid.saturating_add(1)));
        }

        let resp = self
            .inner
            .http
            .post(&url)
            .json(&Value::Object(payload))
            .send()
            .await
            .map_err(|e| PollError::Transient {
                message: format!("Telegram getUpdates network error: {}", e),
                retry_after_secs: None,
            })?;

        let status = resp.status();
        let body_text = resp.text().await.unwrap_or_default();

        if status.as_u16() == 409 {
            let desc = serde_json::from_str::<TelegramApiResponse<Value>>(&body_text)
                .ok()
                .and_then(|r| r.description)
                .unwrap_or_else(|| "Conflict: terminated by other getUpdates request".to_string());
            return Err(PollError::Conflict(desc));
        }

        let parsed: TelegramApiResponse<Vec<TelegramUpdate>> = serde_json::from_str(&body_text)
            .map_err(|e| PollError::Transient {
                message: format!(
                    "Invalid Telegram getUpdates response (HTTP {}): {}",
                    status, e
                ),
                retry_after_secs: None,
            })?;

        if parsed.error_code == Some(409) {
            return Err(PollError::Conflict(
                parsed
                    .description
                    .unwrap_or_else(|| "Conflict: terminated by other getUpdates request".to_string()),
            ));
        }

        if !parsed.ok || !status.is_success() {
            let retry_after_secs = parsed.parameters.and_then(|p| p.retry_after);
            return Err(PollError::Transient {
                message: parsed
                    .description
                    .unwrap_or_else(|| format!("Telegram getUpdates failed with HTTP {}", status)),
                retry_after_secs,
            });
        }

        Ok(parsed.result.unwrap_or_default())
    }

    fn dispatch_update(&self, update: TelegramUpdate) {
        let Some(handler) = self.inner.inbound_handler.clone() else {
            return;
        };
        let connector: Arc<dyn MessagingConnector> = Arc::new(self.clone());
        let connector_id = self.inner.record.id.clone();

        if let Some(msg) = update.message {
            if let Some(inbound) = parse_inbound_message(&connector_id, msg) {
                tokio::spawn(async move {
                    let _ = handler.handle_message(connector, inbound).await;
                });
            }
            return;
        }

        if let Some(cb) = update.callback_query {
            if let Some(inbound_cb) = parse_inbound_callback(&connector_id, cb) {
                tokio::spawn(async move {
                    let _ = handler.handle_callback(connector, inbound_cb).await;
                });
            }
        }
    }
}

#[async_trait]
impl MessagingConnector for TelegramConnector {
    fn connector_id(&self) -> &str {
        &self.inner.record.id
    }

    fn platform(&self) -> &str {
        PLATFORM_TELEGRAM
    }

    async fn start(&self) -> Result<(), String> {
        let _ = self.require_token()?;

        // Validate bot credentials via getMe and capture bot username.
        let me = self.call_get_me().await?;
        // Register native Telegram slash-command autocomplete menu (best-effort).
        self.call_set_my_commands().await;
        if let Some(ref reporter) = self.inner.status_reporter {
            reporter
                .report(ConnectorRuntimeState::Connected, me.username.clone(), None)
                .await;
        }

        let mut task_guard = self.inner.poll_task.lock().await;
        if let Some(existing) = task_guard.take() {
            let _ = existing.shutdown_tx.send(true);
            existing.join_handle.abort();
        }

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let cloned = self.clone();
        let join_handle = tokio::spawn(async move {
            cloned.run_poll_loop(shutdown_rx).await;
        });

        *task_guard = Some(PollTaskHandle {
            shutdown_tx,
            join_handle,
        });

        Ok(())
    }

    async fn stop(&self) -> Result<(), String> {
        let handle = self.inner.poll_task.lock().await.take();
        if let Some(h) = handle {
            let _ = h.shutdown_tx.send(true);
            h.join_handle.abort();
            let _ = h.join_handle.await;
        }
        Ok(())
    }

    async fn test_connection(&self) -> Result<ConnectorTestResult, String> {
        if self.require_token().is_err() {
            return Ok(ConnectorTestResult {
                ok: false,
                platform: PLATFORM_TELEGRAM.to_string(),
                bot_id: None,
                bot_username: None,
                display_name: Some(self.inner.record.name.clone()),
                message: "No bot token secret is configured for this connector.".to_string(),
            });
        }

        match self.call_get_me().await {
            Ok(me) => {
                let message = match me.username.as_deref().filter(|u| !u.is_empty()) {
                    Some(username) => format!("Connected as @{}", username),
                    None => format!("Connected as {}", me.first_name),
                };
                Ok(ConnectorTestResult {
                    ok: true,
                    platform: PLATFORM_TELEGRAM.to_string(),
                    bot_id: Some(me.id.to_string()),
                    bot_username: me.username,
                    display_name: Some(me.first_name),
                    message,
                })
            }
            Err(err) => Ok(ConnectorTestResult {
                ok: false,
                platform: PLATFORM_TELEGRAM.to_string(),
                bot_id: None,
                bot_username: None,
                display_name: Some(self.inner.record.name.clone()),
                message: err,
            }),
        }
    }

    async fn send_message(&self, msg: OutboundMessage) -> Result<OutboundSendResult, String> {
        let chunks = chunk_telegram_text(&msg.text, TELEGRAM_MAX_MESSAGE_LEN);
        if chunks.is_empty() {
            return Err("Cannot send an empty Telegram message".to_string());
        }

        let total = chunks.len();
        let mut last_message_id = String::new();
        for (idx, chunk) in chunks.iter().enumerate() {
            let reply_to = if idx == 0 {
                msg.reply_to_message_id.as_deref()
            } else {
                None
            };
            let buttons = if idx + 1 == total && !msg.buttons.is_empty() {
                Some(msg.buttons.as_slice())
            } else {
                None
            };
            last_message_id = self
                .send_single_chunk(
                    &msg.external_chat_id,
                    msg.external_thread_id.as_deref(),
                    reply_to,
                    chunk,
                    msg.parse_mode.as_deref(),
                    buttons,
                )
                .await?;
        }

        Ok(OutboundSendResult {
            external_message_id: last_message_id,
        })
    }

    async fn edit_message(
        &self,
        chat_id: &str,
        message_id: &str,
        text: &str,
        buttons: Option<Vec<Vec<OutboundActionButton>>>,
    ) -> Result<(), String> {
        let url = self.endpoint("editMessageText")?;
        let clamped = clamp_telegram_text(text, TELEGRAM_MAX_MESSAGE_LEN);
        let msg_id_num = parse_optional_i64(message_id)
            .ok_or_else(|| format!("Invalid Telegram message_id '{}'", message_id))?;

        let build_payload = |parse_mode: Option<&str>| -> Value {
            let mut obj = Map::new();
            obj.insert("chat_id".to_string(), parse_chat_id_value(chat_id));
            obj.insert("message_id".to_string(), Value::Number(msg_id_num.into()));
            obj.insert("text".to_string(), Value::String(clamped.clone()));
            if let Some(pm) = parse_mode {
                obj.insert("parse_mode".to_string(), Value::String(pm.to_string()));
            }
            if let Some(ref rows) = buttons {
                obj.insert("reply_markup".to_string(), build_inline_keyboard(rows));
            }
            Value::Object(obj)
        };

        let resp = self
            .inner
            .http
            .post(&url)
            .json(&build_payload(Some("HTML")))
            .send()
            .await
            .map_err(|e| format!("Telegram editMessageText network error: {}", e))?;
        let status = resp.status();
        let body: TelegramApiResponse<Value> = resp
            .json()
            .await
            .map_err(|e| format!("Invalid Telegram editMessageText response: {}", e))?;

        if body.ok {
            return Ok(());
        }

        let desc = body.description.unwrap_or_default();
        if desc.to_ascii_lowercase().contains("message is not modified") {
            return Ok(());
        }

        if status.as_u16() == 400 || body.error_code == Some(400) {
            let fb_resp = self
                .inner
                .http
                .post(&url)
                .json(&build_payload(None))
                .send()
                .await
                .map_err(|e| format!("Telegram editMessageText fallback network error: {}", e))?;
            let fb_body: TelegramApiResponse<Value> = fb_resp
                .json()
                .await
                .map_err(|e| format!("Invalid Telegram editMessageText fallback response: {}", e))?;
            if fb_body.ok {
                return Ok(());
            }
            let fb_desc = fb_body.description.unwrap_or_default();
            if fb_desc.to_ascii_lowercase().contains("message is not modified") {
                return Ok(());
            }
            return Err(format!("Telegram editMessageText failed: {}", fb_desc));
        }

        Err(format!("Telegram editMessageText failed: {}", desc))
    }

    async fn send_typing(&self, chat_id: &str, thread_id: Option<&str>) -> Result<(), String> {
        let url = self.endpoint("sendChatAction")?;
        let mut obj = Map::new();
        obj.insert("chat_id".to_string(), parse_chat_id_value(chat_id));
        obj.insert("action".to_string(), Value::String("typing".to_string()));
        if let Some(tid) = thread_id.and_then(parse_optional_i64) {
            obj.insert("message_thread_id".to_string(), Value::Number(tid.into()));
        }

        let resp = self
            .inner
            .http
            .post(&url)
            .json(&Value::Object(obj))
            .send()
            .await
            .map_err(|e| format!("Telegram sendChatAction network error: {}", e))?;
        if !resp.status().is_success() {
            return Err(format!(
                "Telegram sendChatAction failed with HTTP {}",
                resp.status()
            ));
        }
        Ok(())
    }

    async fn answer_callback(
        &self,
        callback_id: &str,
        text: Option<&str>,
    ) -> Result<(), String> {
        let url = self.endpoint("answerCallbackQuery")?;
        let mut obj = Map::new();
        obj.insert(
            "callback_query_id".to_string(),
            Value::String(callback_id.to_string()),
        );
        if let Some(t) = text.map(str::trim).filter(|s| !s.is_empty()) {
            let truncated = clamp_telegram_text(t, 200);
            obj.insert("text".to_string(), Value::String(truncated));
        }

        let resp = self
            .inner
            .http
            .post(&url)
            .json(&Value::Object(obj))
            .send()
            .await
            .map_err(|e| format!("Telegram answerCallbackQuery network error: {}", e))?;
        let body: TelegramApiResponse<Value> = resp
            .json()
            .await
            .map_err(|e| format!("Invalid Telegram answerCallbackQuery response: {}", e))?;
        if !body.ok {
            return Err(body
                .description
                .unwrap_or_else(|| "Telegram answerCallbackQuery failed".to_string()));
        }
        Ok(())
    }

    async fn download_file(&self, file_id: &str) -> Result<(String, Vec<u8>), String> {
        TelegramConnector::download_file(self, file_id).await
    }
}

// ---------------------------------------------------------------------------
// Formatting, Chunking & Inline Keyboard Helpers
// ---------------------------------------------------------------------------

pub fn escape_telegram_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Convert common Markdown formatting into Telegram-compatible HTML (`<b>`, `<i>`,
/// `<code>`, `<pre>`, `<a href="...">`), safely escaping raw HTML entities.
pub fn markdown_to_telegram_html(markdown: &str) -> String {
    let mut out = String::with_capacity(markdown.len() + 32);
    let mut rest = markdown;

    while let Some(fence_start) = rest.find("```") {
        out.push_str(&format_inline_markdown(&rest[..fence_start]));
        let after_open = &rest[fence_start + 3..];
        if let Some(fence_end) = after_open.find("```") {
            let block = &after_open[..fence_end];
            // Strip optional language tag on the first line (e.g. ```rust\n...)
            let code = match block.find('\n') {
                Some(nl) if !block[..nl].trim().contains(' ') => &block[nl + 1..],
                _ => block,
            };
            out.push_str("<pre><code>");
            out.push_str(&escape_telegram_html(code));
            out.push_str("</code></pre>");
            rest = &after_open[fence_end + 3..];
        } else {
            // Unclosed fence: treat literally
            out.push_str(&format_inline_markdown(&rest[fence_start..]));
            rest = "";
            break;
        }
    }

    if !rest.is_empty() {
        out.push_str(&format_inline_markdown(rest));
    }

    out
}

fn format_inline_markdown(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    let bytes = text.as_bytes();
    let mut i = 0;

    while i < text.len() {
        let slice = &text[i..];

        // Inline code: `code`
        if bytes[i] == b'`' {
            if let Some(end) = slice[1..].find('`') {
                out.push_str("<code>");
                out.push_str(&escape_telegram_html(&slice[1..1 + end]));
                out.push_str("</code>");
                i += end + 2;
                continue;
            }
        }

        // Bold: **text**
        if slice.starts_with("**") {
            if let Some(end) = slice[2..].find("**") {
                if end > 0 {
                    out.push_str("<b>");
                    out.push_str(&escape_telegram_html(&slice[2..2 + end]));
                    out.push_str("</b>");
                    i += end + 4;
                    continue;
                }
            }
        }

        // Link: [label](https://...)
        if bytes[i] == b'[' {
            if let Some(close_bracket) = slice[1..].find(']') {
                let after_bracket = &slice[1 + close_bracket + 1..];
                if after_bracket.starts_with('(') {
                    if let Some(close_paren) = after_bracket[1..].find(')') {
                        let label = &slice[1..1 + close_bracket];
                        let href = &after_bracket[1..1 + close_paren];
                        if href.starts_with("http://") || href.starts_with("https://") {
                            out.push_str("<a href=\"");
                            out.push_str(&escape_telegram_html(href).replace('"', "&quot;"));
                            out.push_str("\">");
                            out.push_str(&escape_telegram_html(label));
                            out.push_str("</a>");
                            i += 1 + close_bracket + 1 + 1 + close_paren + 1;
                            continue;
                        }
                    }
                }
            }
        }

        // Default: advance one char and HTML-escape
        let ch = slice.chars().next().unwrap();
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
        i += ch.len_utf8();
    }

    out
}

/// Split a message into chunks of at most `max_chars` Unicode characters,
/// preferring paragraph (`\n\n`), line (`\n`), or word (` `) boundaries.
pub fn chunk_telegram_text(text: &str, max_chars: usize) -> Vec<String> {
    let limit = max_chars.max(1);
    if text.is_empty() {
        return Vec::new();
    }
    if text.chars().count() <= limit {
        return vec![text.to_string()];
    }

    let mut chunks = Vec::new();
    let mut remaining = text;

    while !remaining.is_empty() {
        let char_count = remaining.chars().count();
        if char_count <= limit {
            chunks.push(remaining.to_string());
            break;
        }

        // Byte index of the `limit`-th character.
        let hard_byte_end = remaining
            .char_indices()
            .nth(limit)
            .map(|(idx, _)| idx)
            .unwrap_or(remaining.len());
        let window = &remaining[..hard_byte_end];

        let split_at = window
            .rfind("\n\n")
            .filter(|&pos| pos > 0)
            .map(|pos| (pos, 2))
            .or_else(|| window.rfind('\n').filter(|&pos| pos > 0).map(|pos| (pos, 1)))
            .or_else(|| window.rfind(' ').filter(|&pos| pos > 0).map(|pos| (pos, 1)))
            .unwrap_or((hard_byte_end, 0));

        let (end_idx, skip_delim) = split_at;
        let part = remaining[..end_idx].trim_end();
        if !part.is_empty() {
            chunks.push(part.to_string());
        } else {
            chunks.push(remaining[..hard_byte_end].to_string());
            remaining = &remaining[hard_byte_end..];
            continue;
        }
        remaining = &remaining[end_idx + skip_delim..];
    }

    chunks
}

const TELEGRAM_WORKFLOW_GATE_HTML_MAX_CHARS: usize = 3600;

fn clamp_telegram_text(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let keep = max_chars.saturating_sub(3);
    let prefix: String = text.chars().take(keep).collect();
    format!("{}...", prefix)
}

/// Clamp raw plain text BEFORE passing it through an HTML renderer (`escape_telegram_html` or
/// `markdown_to_telegram_html`) so the resulting HTML string never exceeds `max_rendered_chars`
/// and is never sliced mid-tag or mid-entity.
fn render_plain_within_html_budget<F>(
    raw: &str,
    max_plain_chars: usize,
    max_rendered_chars: usize,
    render: F,
) -> String
where
    F: Fn(&str) -> String,
{
    if max_rendered_chars == 0 {
        return String::new();
    }
    let initial_plain = clamp_telegram_text(raw, max_plain_chars);
    let initial_rendered = render(&initial_plain);
    if initial_rendered.chars().count() <= max_rendered_chars {
        return initial_rendered;
    }

    let plain_len = initial_plain.chars().count();
    let mut lo: usize = 0;
    let mut hi: usize = plain_len;
    let mut best = String::new();

    while lo <= hi {
        let mid = lo + (hi - lo) / 2;
        let candidate_plain = if mid == 0 {
            String::new()
        } else {
            clamp_telegram_text(&initial_plain, mid)
        };
        let rendered = if candidate_plain.is_empty() {
            String::new()
        } else {
            render(&candidate_plain)
        };
        if rendered.chars().count() <= max_rendered_chars {
            best = rendered;
            lo = mid + 1;
        } else if mid == 0 {
            break;
        } else {
            hi = mid - 1;
        }
    }

    best
}

pub fn build_inline_keyboard(rows: &[Vec<OutboundActionButton>]) -> Value {
    let keyboard: Vec<Vec<Value>> = rows
        .iter()
        .map(|row| {
            row.iter()
                .map(|btn| {
                    let cb_data = truncate_utf8_bytes(&btn.callback_data, TELEGRAM_MAX_CALLBACK_DATA_BYTES);
                    json!({
                        "text": btn.label,
                        "callback_data": cb_data,
                    })
                })
                .collect()
        })
        .collect();
    json!({ "inline_keyboard": keyboard })
}

/// Format a paused workflow `human_gate` approval card as crisp, HTML-escaped Telegram HTML
/// containing workflow/stage context, gate title/prompt, check/review summary pills, and artifacts.
/// Every plain-text field is clamped before escaping/wrapping, and total length is enforced strictly
/// at complete block/line boundaries (never slicing rendered HTML mid-tag or mid-entity).
pub fn format_workflow_gate_html(payload: &crate::teamwork::WorkflowGatePayload) -> String {
    let mut header_blocks: Vec<String> = Vec::new();
    header_blocks.push("🛡️ <b>Approval Needed</b>".to_string());

    let workflow_label = payload
        .workflow_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            payload
                .workflow_slug
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });
    let stage_label = payload
        .stage_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            payload
                .stage_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        });

    match (workflow_label, stage_label) {
        (Some(wf), Some(st)) => {
            let wf_html = render_plain_within_html_budget(wf, 120, 180, escape_telegram_html);
            let st_html = render_plain_within_html_budget(st, 80, 120, escape_telegram_html);
            if !wf_html.is_empty() && !st_html.is_empty() {
                header_blocks.push(format!("<b>{}</b> · <i>{}</i>", wf_html, st_html));
            } else if !wf_html.is_empty() {
                header_blocks.push(format!("<b>{}</b>", wf_html));
            } else if !st_html.is_empty() {
                header_blocks.push(format!("<i>Stage: {}</i>", st_html));
            }
        }
        (Some(wf), None) => {
            let wf_html = render_plain_within_html_budget(wf, 120, 220, escape_telegram_html);
            if !wf_html.is_empty() {
                header_blocks.push(format!("<b>{}</b>", wf_html));
            }
        }
        (None, Some(st)) => {
            let st_html = render_plain_within_html_budget(st, 80, 160, escape_telegram_html);
            if !st_html.is_empty() {
                header_blocks.push(format!("<i>Stage: {}</i>", st_html));
            }
        }
        (None, None) => {}
    }

    let title = payload.title.trim();
    if !title.is_empty() {
        let title_html = render_plain_within_html_budget(title, 200, 320, escape_telegram_html);
        if !title_html.is_empty() {
            header_blocks.push(format!("<b>{}</b>", title_html));
        }
    }

    let mut footer_blocks: Vec<String> = Vec::new();
    if !payload.summary_pills.is_empty() {
        let mut pill_lines: Vec<String> = Vec::new();
        for pill in payload.summary_pills.iter().take(6) {
            let raw_label = pill.label.trim();
            if raw_label.is_empty() {
                continue;
            }
            let icon = match pill.tone.as_str() {
                "passed" => "✅",
                "failed" => "❌",
                "warning" => "⚠️",
                _ => "ℹ️",
            };
            let label_html =
                render_plain_within_html_budget(raw_label, 120, 160, escape_telegram_html);
            if !label_html.is_empty() {
                pill_lines.push(format!("{} <code>{}</code>", icon, label_html));
            }
        }
        if payload.summary_pills.len() > 6 {
            pill_lines.push(format!(
                "<i>…and {} more check(s)</i>",
                payload.summary_pills.len() - 6
            ));
        }
        if !pill_lines.is_empty() {
            footer_blocks.push(String::new());
            footer_blocks.extend(pill_lines);
        }
    }

    let existing_artifacts: Vec<&str> = payload
        .preview_artifacts
        .iter()
        .filter(|a| a.exists && !a.name.trim().is_empty())
        .map(|a| a.name.trim())
        .take(5)
        .collect();
    if !existing_artifacts.is_empty() {
        let formatted_names = existing_artifacts
            .into_iter()
            .filter_map(|n| {
                let escaped = render_plain_within_html_budget(n, 80, 110, escape_telegram_html);
                if escaped.is_empty() {
                    None
                } else {
                    Some(format!("<code>{}</code>", escaped))
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        if !formatted_names.is_empty() {
            footer_blocks.push(format!("📎 <i>Artifacts:</i> {}", formatted_names));
        }
    }

    let blocks_char_len = |blocks: &[String]| -> usize {
        if blocks.is_empty() {
            0
        } else {
            blocks.iter().map(|b| b.chars().count()).sum::<usize>() + (blocks.len() - 1)
        }
    };

    let header_len = blocks_char_len(&header_blocks);
    let footer_len = blocks_char_len(&footer_blocks);
    // Reserve space for header + footer + joining newlines (2 newlines around prompt body).
    let fixed_len = header_len
        + if footer_blocks.is_empty() {
            0
        } else {
            1 + footer_len
        };
    let prompt_budget = TELEGRAM_WORKFLOW_GATE_HTML_MAX_CHARS
        .saturating_sub(fixed_len)
        .saturating_sub(2)
        .min(1800);

    let prompt_body = if !payload.prompt.trim().is_empty() {
        Some(payload.prompt.trim())
    } else {
        payload
            .summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };

    let mut all_blocks = header_blocks;
    if let Some(body) = prompt_body {
        if prompt_budget > 0 {
            let rendered_body =
                render_plain_within_html_budget(body, 1200, prompt_budget, markdown_to_telegram_html);
            if !rendered_body.is_empty() {
                all_blocks.push(String::new());
                all_blocks.push(rendered_body);
            }
        }
    }
    all_blocks.extend(footer_blocks);

    // Enforce the 3600-char limit strictly at complete block/line boundaries (never slicing inside HTML).
    let mut assembled: Vec<String> = Vec::with_capacity(all_blocks.len());
    let mut total_chars: usize = 0;
    for block in all_blocks {
        let sep = usize::from(!assembled.is_empty());
        let block_chars = block.chars().count();
        if total_chars + sep + block_chars > TELEGRAM_WORKFLOW_GATE_HTML_MAX_CHARS {
            break;
        }
        total_chars += sep + block_chars;
        assembled.push(block);
    }

    // Drop trailing blank separator line if overflow occurred right before a section.
    while assembled.last().is_some_and(|s| s.is_empty()) {
        assembled.pop();
    }

    assembled.join("\n")
}

/// Format the final resolution footer appended to a workflow gate card when resolved
/// from Telegram or synced from Desktop/Web/Mobile.
pub fn format_workflow_gate_resolution_badge(
    decision: &str,
    note: Option<&str>,
    routed_to_task_key: Option<&str>,
    resolved_by: &str,
) -> String {
    let source = resolved_by.trim();
    let source_label = if source.eq_ignore_ascii_case("telegram") {
        "via Telegram".to_string()
    } else if source.is_empty() {
        "resolved in Helix".to_string()
    } else {
        format!(
            "resolved in {}",
            render_plain_within_html_budget(source, 32, 48, escape_telegram_html)
        )
    };

    let mut out = match decision.trim().to_ascii_lowercase().as_str() {
        "approve" | "approved" => format!("✅ <b>Approved</b> ({})", source_label),
        "request_changes" | "request-changes" | "rework" | "steer" => {
            if let Some(target) = routed_to_task_key
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                format!(
                    "✎ <b>Changes Requested</b> → <code>{}</code> ({})",
                    render_plain_within_html_budget(target, 48, 64, escape_telegram_html),
                    source_label
                )
            } else {
                format!("✎ <b>Changes Requested</b> ({})", source_label)
            }
        }
        "abort" | "reject" | "rejected" | "cancel" | "cancelled" | "canceled" => {
            format!("❌ <b>Aborted</b> ({})", source_label)
        }
        other => format!(
            "ℹ️ <b>Resolved ({})</b> ({})",
            render_plain_within_html_budget(other, 32, 48, escape_telegram_html),
            source_label
        ),
    };

    if let Some(n) = note.map(str::trim).filter(|s| !s.is_empty()) {
        let escaped_note = render_plain_within_html_budget(n, 240, 280, escape_telegram_html);
        if !escaped_note.is_empty() {
            out.push_str(&format!("\n💬 <i>{}</i>", escaped_note));
        }
    }
    out
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn parse_chat_id_value(chat_id: &str) -> Value {
    if let Ok(num) = chat_id.trim().parse::<i64>() {
        Value::Number(num.into())
    } else {
        Value::String(chat_id.trim().to_string())
    }
}

fn parse_optional_i64(raw: &str) -> Option<i64> {
    raw.trim().parse::<i64>().ok()
}

fn compute_backoff_ms(base_ms: u64, max_ms: u64, attempt: u32) -> u64 {
    let shift = attempt.saturating_sub(1).min(10);
    let factor = 1u64 << shift;
    base_ms.saturating_mul(factor).min(max_ms)
}

async fn sleep_or_shutdown(shutdown_rx: &mut watch::Receiver<bool>, duration: Duration) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(duration) => *shutdown_rx.borrow(),
        _ = shutdown_rx.changed() => *shutdown_rx.borrow(),
    }
}

// ---------------------------------------------------------------------------
// Telegram Bot API Deserialization Types
// ---------------------------------------------------------------------------

#[derive(Debug)]
enum PollError {
    Conflict(String),
    Transient {
        message: String,
        retry_after_secs: Option<u64>,
    },
}

#[derive(Debug, Deserialize)]
struct TelegramApiResponse<T> {
    ok: bool,
    result: Option<T>,
    description: Option<String>,
    error_code: Option<i64>,
    parameters: Option<TelegramResponseParameters>,
}

#[derive(Debug, Deserialize)]
struct TelegramResponseParameters {
    retry_after: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct TelegramUser {
    id: i64,
    first_name: String,
    last_name: Option<String>,
    username: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TelegramChat {
    id: i64,
}

#[derive(Debug, Deserialize)]
struct TelegramFile {
    file_path: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TelegramSentMessage {
    message_id: i64,
}

#[derive(Debug, Deserialize)]
struct TelegramUpdate {
    update_id: i64,
    message: Option<TelegramMessage>,
    callback_query: Option<TelegramCallbackQuery>,
}

#[derive(Debug, Deserialize)]
struct TelegramReplyMessage {
    message_id: i64,
}

#[derive(Debug, Deserialize)]
struct TelegramVoice {
    file_id: String,
    mime_type: Option<String>,
    file_size: Option<u64>,
    duration: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct TelegramAudio {
    file_id: String,
    file_name: Option<String>,
    mime_type: Option<String>,
    file_size: Option<u64>,
    duration: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct TelegramPhotoSize {
    file_id: String,
    file_size: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct TelegramDocument {
    file_id: String,
    file_name: Option<String>,
    mime_type: Option<String>,
    file_size: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct TelegramMessage {
    message_id: i64,
    message_thread_id: Option<i64>,
    from: Option<TelegramUser>,
    chat: TelegramChat,
    date: Option<i64>,
    text: Option<String>,
    caption: Option<String>,
    reply_to_message: Option<Box<TelegramReplyMessage>>,
    voice: Option<TelegramVoice>,
    audio: Option<TelegramAudio>,
    photo: Option<Vec<TelegramPhotoSize>>,
    document: Option<TelegramDocument>,
}

#[derive(Debug, Deserialize)]
struct TelegramCallbackMessage {
    message_id: i64,
    chat: TelegramChat,
}

#[derive(Debug, Deserialize)]
struct TelegramCallbackQuery {
    id: String,
    from: TelegramUser,
    message: Option<TelegramCallbackMessage>,
    data: Option<String>,
}

fn parse_inbound_message(connector_id: &str, msg: TelegramMessage) -> Option<InboundMessage> {
    let from = msg.from?;
    let display_name = match from.last_name.as_deref().filter(|s| !s.is_empty()) {
        Some(last) => format!("{} {}", from.first_name, last),
        None => from.first_name,
    };

    let text = msg.text.or(msg.caption).unwrap_or_default();
    let mut attachments = Vec::new();
    if let Some(voice) = msg.voice {
        attachments.push(InboundAttachment {
            kind: "voice".to_string(),
            file_id: voice.file_id,
            file_name: Some("voice.ogg".to_string()),
            mime_type: voice.mime_type.or_else(|| Some("audio/ogg".to_string())),
            file_size: voice.file_size,
            duration_secs: voice.duration,
        });
    }
    if let Some(audio) = msg.audio {
        attachments.push(InboundAttachment {
            kind: "audio".to_string(),
            file_id: audio.file_id,
            file_name: audio.file_name,
            mime_type: audio.mime_type,
            file_size: audio.file_size,
            duration_secs: audio.duration,
        });
    }
    if let Some(photos) = msg.photo {
        if let Some(largest) = photos.into_iter().last() {
            attachments.push(InboundAttachment {
                kind: "photo".to_string(),
                file_id: largest.file_id,
                file_name: Some("photo.jpg".to_string()),
                mime_type: Some("image/jpeg".to_string()),
                file_size: largest.file_size,
                duration_secs: None,
            });
        }
    }
    if let Some(doc) = msg.document {
        attachments.push(InboundAttachment {
            kind: "document".to_string(),
            file_id: doc.file_id,
            file_name: doc.file_name,
            mime_type: doc.mime_type,
            file_size: doc.file_size,
            duration_secs: None,
        });
    }

    if text.trim().is_empty() && attachments.is_empty() {
        return None;
    }

    let received_at: DateTime<Utc> = msg
        .date
        .and_then(|ts| Utc.timestamp_opt(ts, 0).single())
        .unwrap_or_else(Utc::now);

    Some(InboundMessage {
        connector_id: connector_id.to_string(),
        platform: PLATFORM_TELEGRAM.to_string(),
        external_chat_id: msg.chat.id.to_string(),
        external_thread_id: msg.message_thread_id.map(|id| id.to_string()),
        external_message_id: msg.message_id.to_string(),
        sender_id: from.id.to_string(),
        sender_username: from.username,
        sender_display_name: Some(display_name),
        text,
        reply_to_message_id: msg.reply_to_message.map(|r| r.message_id.to_string()),
        attachments,
        received_at,
    })
}

fn parse_inbound_callback(
    connector_id: &str,
    cb: TelegramCallbackQuery,
) -> Option<InboundCallbackAction> {
    let data = cb.data.unwrap_or_default();
    let (external_chat_id, external_message_id) = match cb.message {
        Some(m) => (m.chat.id.to_string(), Some(m.message_id.to_string())),
        None => (cb.from.id.to_string(), None),
    };

    Some(InboundCallbackAction {
        connector_id: connector_id.to_string(),
        platform: PLATFORM_TELEGRAM.to_string(),
        callback_id: cb.id,
        external_chat_id,
        external_message_id,
        sender_id: cb.from.id.to_string(),
        data,
    })
}
