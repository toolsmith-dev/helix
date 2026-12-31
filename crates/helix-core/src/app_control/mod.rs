pub mod mcp;
pub mod update;
pub mod workspace;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{query, query_as};
use tokio::sync::{oneshot, Mutex as TokioMutex};
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;
use crate::self_update::{
    SelfUpdateProvider, APP_UPDATE_APPLY_TIMEOUT_MS, APP_UPDATE_JOB_POLL_INTERVAL_MS,
    APP_UPDATE_RESTART_VERIFY_GRACE_MS,
};

pub const APP_CONTROL_CONFIG_KEY: &str = "app_control_config";
pub const APP_CONTROL_REQUEST_EVENT: &str = "app-control-request";
pub const APP_CONTROL_CHANGED_EVENT: &str = "app-control-changed";
pub const APP_CONTROL_TIMEOUT_SECS: u64 = 10;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppControlConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub workspace_actions_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppControlResponse {
    pub ok: bool,
    pub result: Option<Value>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AppControlError {
    pub code: String,
    pub message: String,
    /// Optional structured details (e.g. per-actor binding failures for
    /// `BINDING_UNRESOLVED`), surfaced in `to_json_value()`.
    pub details: Option<Value>,
}

impl AppControlError {
    pub fn from_code(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    pub fn disabled() -> Self {
        Self::from_code(
            "APP_CONTROL_DISABLED",
            "App shell control is disabled in Settings -> Chat.",
        )
    }

    pub fn workspace_actions_disabled() -> Self {
        Self::from_code(
            "WORKSPACE_ACTIONS_DISABLED",
            "Session and workspace actions are disabled in Settings -> Chat -> Shell Control.",
        )
    }

    pub fn self_target_forbidden(action: &str) -> Self {
        Self::from_code(
            "SELF_TARGET_FORBIDDEN",
            format!("Cannot perform '{}' on the calling session itself.", action),
        )
    }

    pub fn permission_denied(message: impl Into<String>) -> Self {
        Self::from_code("PERMISSION_DENIED", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::from_code("NOT_FOUND", message)
    }

    pub fn unknown_tool(name: &str) -> Self {
        Self::from_code("UNKNOWN_TOOL", format!("Unknown app control tool: {}", name))
    }

    pub fn invalid_params(message: impl Into<String>) -> Self {
        Self::from_code("INVALID_PARAMS", message)
    }

    pub fn no_frontend() -> Self {
        Self::from_code(
            "NO_FRONTEND_CONNECTED",
            "No frontend client is connected to handle app control requests.",
        )
    }

    pub fn timeout() -> Self {
        Self::from_code(
            "FRONTEND_TIMEOUT",
            "Timed out waiting for frontend client to respond to app control request.",
        )
    }

    pub fn action_failed(message: impl Into<String>) -> Self {
        Self::from_code("ACTION_FAILED", message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::from_code("INTERNAL_ERROR", message)
    }

    pub fn to_json_value(&self) -> Value {
        let mut error = json!({
            "code": self.code,
            "message": self.message
        });
        if let Some(details) = &self.details {
            error["details"] = details.clone();
        }
        json!({
            "ok": false,
            "error": error
        })
    }
}

pub async fn load_app_control_config(db: &Db) -> AppControlConfig {
    let row: Option<(String,)> = query_as("SELECT value FROM app_settings WHERE key = ?")
        .bind(APP_CONTROL_CONFIG_KEY)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    if let Some((json_str,)) = row {
        if let Ok(cfg) = serde_json::from_str::<AppControlConfig>(&json_str) {
            return cfg;
        }
    }
    AppControlConfig::default()
}

pub async fn save_app_control_config(
    db: &Db,
    config: AppControlConfig,
) -> Result<AppControlConfig, String> {
    let json_str = serde_json::to_string(&config).map_err(|e| e.to_string())?;
    let now = Utc::now().to_rfc3339();
    query(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(APP_CONTROL_CONFIG_KEY)
    .bind(&json_str)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(config)
}

pub struct AppControlManager {
    pending: Arc<TokioMutex<HashMap<String, oneshot::Sender<AppControlResponse>>>>,
    timeout: Duration,
    update_provider: Arc<TokioMutex<Option<Arc<dyn SelfUpdateProvider>>>>,
    update_idle_poll_interval_ms: Arc<AtomicU64>,
    update_apply_timeout_ms: Arc<AtomicU64>,
    update_restart_verify_grace_ms: Arc<AtomicU64>,
}

impl Default for AppControlManager {
    fn default() -> Self {
        Self::with_timeout(Duration::from_secs(APP_CONTROL_TIMEOUT_SECS))
    }
}

impl AppControlManager {
    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            pending: Arc::new(TokioMutex::new(HashMap::new())),
            timeout,
            update_provider: Arc::new(TokioMutex::new(None)),
            update_idle_poll_interval_ms: Arc::new(AtomicU64::new(APP_UPDATE_JOB_POLL_INTERVAL_MS)),
            update_apply_timeout_ms: Arc::new(AtomicU64::new(APP_UPDATE_APPLY_TIMEOUT_MS)),
            update_restart_verify_grace_ms: Arc::new(AtomicU64::new(
                APP_UPDATE_RESTART_VERIFY_GRACE_MS,
            )),
        }
    }

    /// Registers the host-provided self-updater used by the Captain app update
    /// tools. Desktop hosts pass Tauri's updater provider; standalone servers
    /// pass the release-archive provider; tests pass mocks.
    pub async fn set_update_provider(&self, provider: Arc<dyn SelfUpdateProvider>) {
        *self.update_provider.lock().await = Some(provider);
    }

    pub async fn update_provider(&self) -> Option<Arc<dyn SelfUpdateProvider>> {
        self.update_provider.lock().await.clone()
    }

    pub fn set_update_idle_poll_interval(&self, interval: Duration) {
        self.update_idle_poll_interval_ms
            .store(interval.as_millis().min(u64::MAX as u128) as u64, Ordering::SeqCst);
    }

    pub fn update_idle_poll_interval(&self) -> Duration {
        Duration::from_millis(self.update_idle_poll_interval_ms.load(Ordering::SeqCst).max(1))
    }

    pub fn set_update_apply_timeout(&self, timeout: Duration) {
        self.update_apply_timeout_ms
            .store(timeout.as_millis().min(u64::MAX as u128) as u64, Ordering::SeqCst);
    }

    pub fn update_apply_timeout(&self) -> Duration {
        Duration::from_millis(self.update_apply_timeout_ms.load(Ordering::SeqCst).max(1))
    }

    pub fn set_update_restart_verify_grace(&self, grace: Duration) {
        self.update_restart_verify_grace_ms.store(
            grace.as_millis().min(u64::MAX as u128) as u64,
            Ordering::SeqCst,
        );
    }

    pub fn update_restart_verify_grace(&self) -> Duration {
        Duration::from_millis(
            self.update_restart_verify_grace_ms
                .load(Ordering::SeqCst)
                .max(1),
        )
    }

    pub async fn pending_count(&self) -> usize {
        self.pending.lock().await.len()
    }

    pub async fn dispatch(
        &self,
        sink: &Arc<dyn EventSink>,
        session_id: Option<String>,
        action: &str,
        params: Value,
    ) -> Result<Value, AppControlError> {
        let request_id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel::<AppControlResponse>();

        {
            let mut guard = self.pending.lock().await;
            guard.insert(request_id.clone(), tx);
        }

        sink.emit(
            APP_CONTROL_REQUEST_EVENT,
            json!({
                "requestId": request_id,
                "sessionId": session_id,
                "action": action,
                "params": params,
            }),
        );

        match tokio::time::timeout(self.timeout, rx).await {
            Ok(Ok(resp)) => {
                if resp.ok {
                    Ok(resp.result.unwrap_or_else(|| json!({})))
                } else {
                    let code = resp
                        .error_code
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "ACTION_FAILED".to_string());
                    let msg = resp
                        .error_message
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| format!("App control action '{}' failed.", action));
                    Err(AppControlError::from_code(code, msg))
                }
            }
            Ok(Err(_)) => {
                self.pending.lock().await.remove(&request_id);
                Err(AppControlError::internal(
                    "App control response channel closed unexpectedly.",
                ))
            }
            Err(_) => {
                self.pending.lock().await.remove(&request_id);
                Err(AppControlError::timeout())
            }
        }
    }

    pub async fn respond(&self, request_id: &str, response: AppControlResponse) -> bool {
        let sender = self.pending.lock().await.remove(request_id);
        if let Some(tx) = sender {
            tx.send(response).is_ok()
        } else {
            false
        }
    }
}
