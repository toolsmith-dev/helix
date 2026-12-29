use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::Utc;
use serde_json::{json, Value};
use sqlx::{query_as, query_scalar};
use tokio::sync::{broadcast, Mutex as TokioMutex, RwLock};
use tokio::task::JoinHandle;
use zeroize::Zeroizing;

use crate::db::Db;
use crate::events::EventSink;
use crate::notifications::{
    Notification, EVENT_NOTIFICATION_CREATED, NOTIFICATION_KIND_COMPLETION,
    NOTIFICATION_KIND_ERROR, NOTIFICATION_KIND_NOTIFY_USER, NOTIFICATION_URGENCY_ACTION_NEEDED,
};
use crate::secrets::SecretStore;
use crate::teamwork::{
    WorkflowGatePayload, EVENT_WORKFLOW_GATE_AWAITING, EVENT_WORKFLOW_GATE_RESOLVED,
};

use super::telegram::{
    escape_telegram_html, format_workflow_gate_html, format_workflow_gate_resolution_badge,
    markdown_to_telegram_html,
};
use super::{
    build_captain_ask_user_buttons, build_workflow_gate_buttons, create_message_link,
    get_connector, get_thread_binding_by_session, has_message_link_for_message_id,
    list_allowed_senders, list_connectors, list_thread_bindings_for_connector,
    record_connector_event, CallbackTokenStore, ConnectorRuntimeState, ConnectorStatus,
    ConnectorTestResult, CreateMessageLinkInput, InboundHandler, MessagingConnector,
    MessagingConnectorRecord, OutboundActionButton, OutboundMessage,
    CONNECTOR_STATUS_CHANGED_EVENT, MESSAGE_DIRECTION_OUTBOUND,
};

pub const ACP_PERMISSION_REQUEST_EVENT: &str = "acp-permission-request";
pub const ACP_PERMISSION_RESOLVED_EVENT: &str = "acp-permission-resolved";

/// Tracks a Telegram (or other connector) message representing an active interactive
/// permission prompt so it can be edited with the final decision and stripped of buttons
/// regardless of whether Telegram or Desktop/Web UI resolves it first.
#[derive(Debug, Clone)]
pub struct PendingPermissionMessage {
    pub connector_id: String,
    pub external_chat_id: String,
    pub external_message_id: String,
    pub original_html: String,
}

/// Tracks a Telegram (or other connector) message representing an active paused
/// workflow `human_gate` approval card so it can be edited with the final decision
/// and stripped of buttons whether Telegram or Desktop/Web/Mobile resolves it first.
#[derive(Debug, Clone)]
pub struct PendingWorkflowGateMessage {
    pub connector_id: String,
    pub run_id: String,
    pub task_id: String,
    pub external_chat_id: String,
    pub external_thread_id: Option<String>,
    pub external_message_id: String,
    pub original_html: String,
}

/// Tracks an active follow-up prompt waiting for a Telegram user's steering note
/// after tapping `Request Changes` on a workflow `human_gate` approval card.
#[derive(Debug, Clone)]
pub struct PendingWorkflowGateNotePrompt {
    pub connector_id: String,
    pub external_chat_id: String,
    pub external_thread_id: Option<String>,
    pub sender_id: String,
    pub run_id: String,
    pub task_id: String,
    pub gate_title: Option<String>,
    pub gate_message_id: Option<String>,
    pub prompt_message_id: Option<String>,
}

/// Lightweight status reporter passed to platform adapters so background loops
/// (e.g., Telegram long polling) can transition runtime status between
/// `Connected`, `Reconnecting`, and `Error` and emit real-time events.
#[derive(Clone)]
pub struct ConnectorStatusReporter {
    statuses: Arc<RwLock<HashMap<String, ConnectorStatus>>>,
    record: MessagingConnectorRecord,
    event_sink: Option<Arc<dyn EventSink>>,
}

impl ConnectorStatusReporter {
    pub async fn report(
        &self,
        state: ConnectorRuntimeState,
        bot_username: Option<String>,
        last_error: Option<String>,
    ) -> ConnectorStatus {
        let now = Utc::now();
        let mut guard = self.statuses.write().await;
        let prev = guard.get(&self.record.id);
        let connected_at = match state {
            ConnectorRuntimeState::Connected => {
                prev.and_then(|s| s.connected_at).or(Some(now))
            }
            ConnectorRuntimeState::Stopped | ConnectorRuntimeState::Error => None,
            _ => prev.and_then(|s| s.connected_at),
        };
        let resolved_username = bot_username.or_else(|| prev.and_then(|s| s.bot_username.clone()));

        let status = ConnectorStatus {
            connector_id: self.record.id.clone(),
            platform: self.record.platform.clone(),
            name: self.record.name.clone(),
            enabled: self.record.enabled,
            state,
            bot_username: resolved_username,
            last_error,
            connected_at,
            updated_at: now,
        };
        guard.insert(self.record.id.clone(), status.clone());
        drop(guard);

        if let Some(ref s) = self.event_sink {
            s.emit(
                CONNECTOR_STATUS_CHANGED_EVENT,
                serde_json::to_value(&status)
                    .unwrap_or_else(|_| json!({ "connectorId": self.record.id })),
            );
        }

        status
    }
}

/// Context passed to a platform [`ConnectorFactory`] when building a runtime connector instance.
pub struct ConnectorContext {
    pub db: Db,
    pub secret_store: Arc<SecretStore>,
    pub record: MessagingConnectorRecord,
    pub bot_token: Option<Zeroizing<String>>,
    pub event_sink: Option<Arc<dyn EventSink>>,
    pub inbound_handler: Option<Arc<dyn InboundHandler>>,
    pub status_reporter: Option<ConnectorStatusReporter>,
}

pub type ConnectorFactory =
    Arc<dyn Fn(ConnectorContext) -> Result<Arc<dyn MessagingConnector>, String> + Send + Sync>;

/// Manages runtime lifecycle, active adapters, and status map for all configured messaging connectors.
#[derive(Default)]
pub struct ConnectorManager {
    factories: RwLock<HashMap<String, ConnectorFactory>>,
    active: RwLock<HashMap<String, Arc<dyn MessagingConnector>>>,
    statuses: Arc<RwLock<HashMap<String, ConnectorStatus>>>,
    inbound_handler: RwLock<Option<Arc<dyn InboundHandler>>>,
    active_connector_turns: RwLock<HashMap<String, usize>>,
    pending_permission_messages: RwLock<HashMap<String, PendingPermissionMessage>>,
    pending_workflow_gate_messages:
        RwLock<HashMap<(String, String), Vec<PendingWorkflowGateMessage>>>,
    pending_workflow_gate_notes:
        RwLock<HashMap<(String, String, String), PendingWorkflowGateNotePrompt>>,
    callback_tokens: Arc<CallbackTokenStore>,
    answered_captain_questions: RwLock<HashSet<String>>,
    event_listener_handle: TokioMutex<Option<JoinHandle<()>>>,
}

impl ConnectorManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Shared callback token store used for inline keyboard actions across both
    /// `ConnectorManager` (async EventHub cards) and `ConnectorRouter` (synchronous replies & callbacks).
    pub fn callback_tokens(&self) -> &Arc<CallbackTokenStore> {
        &self.callback_tokens
    }

    /// Mark a `captain_ask_user` card as answered. Returns `true` on the first answer
    /// and `false` if this card was already answered (prevents duplicate submissions on double-tap).
    pub async fn mark_captain_question_answered(&self, question_key: &str) -> bool {
        let key = question_key.trim();
        if key.is_empty() {
            return true;
        }
        let mut guard = self.answered_captain_questions.write().await;
        if guard.len() > 2048 {
            guard.clear();
        }
        guard.insert(key.to_string())
    }

    /// Register a pre-built active connector instance (used in tests and custom adapters).
    pub async fn register_active_connector(
        &self,
        connector_id: &str,
        connector: Arc<dyn MessagingConnector>,
    ) {
        self.active
            .write()
            .await
            .insert(connector_id.to_string(), connector);
    }

    pub async fn mark_connector_turn_active(&self, session_id: &str) {
        let mut guard = self.active_connector_turns.write().await;
        *guard.entry(session_id.to_string()).or_insert(0) += 1;
    }

    pub async fn unmark_connector_turn_active(&self, session_id: &str) {
        let mut guard = self.active_connector_turns.write().await;
        if let Some(count) = guard.get_mut(session_id) {
            if *count <= 1 {
                guard.remove(session_id);
            } else {
                *count -= 1;
            }
        }
    }

    pub async fn is_connector_turn_active(&self, session_id: &str) -> bool {
        self.active_connector_turns
            .read()
            .await
            .get(session_id)
            .copied()
            .unwrap_or(0)
            > 0
    }

    pub async fn register_pending_permission_message(
        &self,
        request_id: String,
        msg: PendingPermissionMessage,
    ) {
        self.pending_permission_messages
            .write()
            .await
            .insert(request_id, msg);
    }

    pub async fn take_pending_permission_message(
        &self,
        request_id: &str,
    ) -> Option<PendingPermissionMessage> {
        self.pending_permission_messages
            .write()
            .await
            .remove(request_id)
    }

    /// Update any Telegram/connector permission card for `request_id` after Desktop/Web UI
    /// resolves the permission first (idempotent if Telegram already resolved and removed it).
    pub async fn on_permission_resolved(
        &self,
        request_id: &str,
        is_allow: bool,
        scope: Option<&str>,
        resolved_by: &str,
    ) {
        let Some(tracked) = self.take_pending_permission_message(request_id).await else {
            return;
        };
        let Some(connector) = self.get_active_connector(&tracked.connector_id).await else {
            return;
        };

        let decision_label = if !is_allow {
            format!("❌ <b>Denied</b> (resolved in {})", escape_telegram_html(resolved_by))
        } else if scope.is_some() {
            format!(
                "✅ <b>Allowed Always</b> (resolved in {})",
                escape_telegram_html(resolved_by)
            )
        } else {
            format!(
                "✅ <b>Allowed</b> (resolved in {})",
                escape_telegram_html(resolved_by)
            )
        };
        let updated_html = format!("{}\n\n{}", tracked.original_html, decision_label);
        let _ = connector
            .edit_message(
                &tracked.external_chat_id,
                &tracked.external_message_id,
                &updated_html,
                Some(vec![]),
            )
            .await;
    }

    pub async fn register_pending_workflow_gate_message(&self, msg: PendingWorkflowGateMessage) {
        let key = (msg.run_id.clone(), msg.task_id.clone());
        let mut guard = self.pending_workflow_gate_messages.write().await;
        let list = guard.entry(key).or_default();
        if let Some(existing) = list.iter_mut().find(|m| {
            m.connector_id == msg.connector_id && m.external_chat_id == msg.external_chat_id
        }) {
            *existing = msg;
        } else {
            list.push(msg);
        }
    }

    pub async fn has_pending_workflow_gate_message(
        &self,
        run_id: &str,
        task_id: &str,
        connector_id: &str,
        external_chat_id: &str,
    ) -> bool {
        let guard = self.pending_workflow_gate_messages.read().await;
        guard
            .get(&(run_id.to_string(), task_id.to_string()))
            .map(|list| {
                list.iter().any(|m| {
                    m.connector_id == connector_id && m.external_chat_id == external_chat_id
                })
            })
            .unwrap_or(false)
    }

    pub async fn get_pending_workflow_gate_messages(
        &self,
        run_id: &str,
        task_id: &str,
    ) -> Vec<PendingWorkflowGateMessage> {
        self.pending_workflow_gate_messages
            .read()
            .await
            .get(&(run_id.to_string(), task_id.to_string()))
            .cloned()
            .unwrap_or_default()
    }

    pub async fn take_pending_workflow_gate_messages(
        &self,
        run_id: &str,
        task_id: &str,
    ) -> Vec<PendingWorkflowGateMessage> {
        self.pending_workflow_gate_messages
            .write()
            .await
            .remove(&(run_id.to_string(), task_id.to_string()))
            .unwrap_or_default()
    }

    pub async fn restore_pending_workflow_gate_messages(
        &self,
        run_id: &str,
        task_id: &str,
        msgs: Vec<PendingWorkflowGateMessage>,
    ) {
        if msgs.is_empty() {
            return;
        }
        let mut guard = self.pending_workflow_gate_messages.write().await;
        let entry = guard
            .entry((run_id.to_string(), task_id.to_string()))
            .or_default();
        for msg in msgs {
            if !entry.iter().any(|m| {
                m.connector_id == msg.connector_id
                    && m.external_chat_id == msg.external_chat_id
                    && m.external_message_id == msg.external_message_id
            }) {
                entry.push(msg);
            }
        }
    }

    pub async fn set_pending_workflow_gate_note(&self, prompt: PendingWorkflowGateNotePrompt) {
        let key = (
            prompt.connector_id.clone(),
            prompt.external_chat_id.clone(),
            prompt.sender_id.clone(),
        );
        self.pending_workflow_gate_notes
            .write()
            .await
            .insert(key, prompt);
    }

    pub async fn peek_pending_workflow_gate_note(
        &self,
        connector_id: &str,
        external_chat_id: &str,
        sender_id: &str,
    ) -> Option<PendingWorkflowGateNotePrompt> {
        self.pending_workflow_gate_notes
            .read()
            .await
            .get(&(
                connector_id.to_string(),
                external_chat_id.to_string(),
                sender_id.to_string(),
            ))
            .cloned()
    }

    pub async fn take_pending_workflow_gate_note(
        &self,
        connector_id: &str,
        external_chat_id: &str,
        sender_id: &str,
    ) -> Option<PendingWorkflowGateNotePrompt> {
        self.pending_workflow_gate_notes
            .write()
            .await
            .remove(&(
                connector_id.to_string(),
                external_chat_id.to_string(),
                sender_id.to_string(),
            ))
    }

    pub async fn clear_pending_workflow_gate_notes_for_gate(&self, run_id: &str, task_id: &str) {
        self.pending_workflow_gate_notes
            .write()
            .await
            .retain(|_, p| !(p.run_id == run_id && p.task_id == task_id));
    }

    /// Update any tracked Telegram/connector workflow gate cards for `(run_id, task_id)` after
    /// Desktop/Web/Mobile resolves the gate first (idempotent if Telegram already resolved and
    /// removed the tracked entries).
    pub async fn on_workflow_gate_resolved(
        &self,
        run_id: &str,
        task_id: &str,
        decision: &str,
        note: Option<&str>,
        routed_to_task_key: Option<&str>,
        resolved_by: &str,
    ) {
        self.clear_pending_workflow_gate_notes_for_gate(run_id, task_id)
            .await;
        let tracked_list = self
            .take_pending_workflow_gate_messages(run_id, task_id)
            .await;
        if tracked_list.is_empty() {
            return;
        }

        let badge = format_workflow_gate_resolution_badge(
            decision,
            note,
            routed_to_task_key,
            resolved_by,
        );
        for tracked in tracked_list {
            let Some(connector) = self.get_active_connector(&tracked.connector_id).await else {
                continue;
            };
            let updated_html = format!("{}\n\n{}", tracked.original_html, badge);
            let _ = connector
                .edit_message(
                    &tracked.external_chat_id,
                    &tracked.external_message_id,
                    &updated_html,
                    Some(vec![]),
                )
                .await;
        }
    }

    /// Start the background [`EventHub`](crate::events::EventHub) subscriber that handles:
    /// - Dual-surface interactive permission prompts (`acp-permission-request` / `acp-permission-resolved`)
    /// - Proactive notification forwarding (`notification:created`)
    /// - Desktop-to-Telegram reply mirroring (`prompt-update` stop events)
    pub async fn start_event_listener(
        self: &Arc<Self>,
        db: Db,
        mut event_rx: broadcast::Receiver<String>,
        event_sink: Option<Arc<dyn EventSink>>,
    ) {
        let mut handle_guard = self.event_listener_handle.lock().await;
        if let Some(prev) = handle_guard.take() {
            prev.abort();
        }
        let mgr = Arc::clone(self);
        let handle = tokio::spawn(async move {
            loop {
                match event_rx.recv().await {
                    Ok(raw) => {
                        let Ok(envelope) = serde_json::from_str::<Value>(&raw) else {
                            continue;
                        };
                        let Some(event_name) = envelope.get("event").and_then(|v| v.as_str()) else {
                            continue;
                        };
                        let payload = envelope.get("payload").cloned().unwrap_or(Value::Null);
                        mgr.handle_hub_event(&db, event_sink.as_ref(), event_name, &payload)
                            .await;
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
        *handle_guard = Some(handle);
    }

    /// Process a single [`EventHub`](crate::events::EventHub) event envelope.
    pub async fn handle_hub_event(
        &self,
        db: &Db,
        event_sink: Option<&Arc<dyn EventSink>>,
        event_name: &str,
        payload: &Value,
    ) {
        match event_name {
            ACP_PERMISSION_REQUEST_EVENT => {
                self.handle_permission_request_event(db, event_sink, payload)
                    .await;
            }
            ACP_PERMISSION_RESOLVED_EVENT => {
                let request_id = payload
                    .get("requestId")
                    .or_else(|| payload.get("request_id"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if !request_id.is_empty() {
                    let is_allow = payload
                        .get("isAllow")
                        .or_else(|| payload.get("is_allow"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    let scope = payload.get("scope").and_then(|v| v.as_str());
                    let resolved_by = payload
                        .get("resolvedBy")
                        .or_else(|| payload.get("resolved_by"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("Helix");
                    self.on_permission_resolved(request_id, is_allow, scope, resolved_by)
                        .await;
                }
            }
            EVENT_NOTIFICATION_CREATED => {
                self.handle_notification_created_event(db, event_sink, payload)
                    .await;
            }
            EVENT_WORKFLOW_GATE_AWAITING => {
                self.handle_workflow_gate_awaiting_event(db, event_sink, payload)
                    .await;
            }
            EVENT_WORKFLOW_GATE_RESOLVED => {
                self.handle_workflow_gate_resolved_event(payload).await;
            }
            "captain-message" => {
                self.handle_captain_message_event(db, event_sink, payload)
                    .await;
            }
            "prompt-update" => {
                let kind = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if kind == "stop" {
                    if let Some(session_id) = payload
                        .get("session_id")
                        .or_else(|| payload.get("sessionId"))
                        .and_then(|v| v.as_str())
                    {
                        self.handle_desktop_turn_stop(db, event_sink, session_id)
                            .await;
                    }
                }
            }
            _ => {}
        }
    }

    async fn handle_permission_request_event(
        &self,
        db: &Db,
        event_sink: Option<&Arc<dyn EventSink>>,
        payload: &Value,
    ) {
        let Some(request_id) = payload
            .get("requestId")
            .or_else(|| payload.get("request_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let Some(session_id) = payload
            .get("sessionId")
            .or_else(|| payload.get("session_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };

        let target = match self.resolve_session_target(db, session_id).await {
            Some(t) => Some(t),
            None => {
                let parent_sid = match payload
                    .get("parentSessionId")
                    .or_else(|| payload.get("parent_session_id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                {
                    Some(pid) => Some(pid),
                    None => query_scalar::<_, Option<String>>(
                        "SELECT parent_session_id FROM sessions WHERE id = ? LIMIT 1",
                    )
                    .bind(session_id)
                    .fetch_optional(db)
                    .await
                    .ok()
                    .flatten()
                    .flatten()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                };
                match parent_sid.as_deref() {
                    Some(pid) => self.resolve_session_target(db, pid).await,
                    None => None,
                }
            }
        };
        let Some((connector_id, chat_id, thread_id)) = target else {
            return;
        };
        let Some(connector) = self.get_active_connector(&connector_id).await else {
            return;
        };

        let title = payload
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Permission required");
        let tool_name = payload
            .get("toolName")
            .or_else(|| payload.get("tool_name"))
            .and_then(|v| v.as_str())
            .unwrap_or(title);
        let session_title: Option<String> =
            query_scalar("SELECT title FROM sessions WHERE id = ? LIMIT 1")
                .bind(session_id)
                .fetch_optional(db)
                .await
                .ok()
                .flatten();

        let mut html = format!(
            "🔐 <b>Permission Required</b>\nTool: <code>{}</code>",
            escape_telegram_html(tool_name)
        );
        if title != tool_name {
            html.push_str(&format!("\nAction: {}", escape_telegram_html(title)));
        }
        if let Some(st) = session_title.as_deref().filter(|s| !s.trim().is_empty()) {
            html.push_str(&format!("\nSession: <i>{}</i>", escape_telegram_html(st)));
        }
        if let Some(raw_input) = payload.get("rawInput").or_else(|| payload.get("raw_input")) {
            if !raw_input.is_null() {
                let raw_str = serde_json::to_string(raw_input).unwrap_or_default();
                if !raw_str.is_empty() && raw_str != "{}" {
                    let preview: String = raw_str.chars().take(280).collect();
                    let suffix = if raw_str.chars().count() > 280 { "…" } else { "" };
                    html.push_str(&format!(
                        "\n<pre>{}{}</pre>",
                        escape_telegram_html(&preview),
                        suffix
                    ));
                }
            }
        }

        let buttons = vec![vec![
            OutboundActionButton {
                label: "✅ Allow Once".to_string(),
                callback_data: format!("perm:{}:once", request_id),
            },
            OutboundActionButton {
                label: "🔓 Allow Always".to_string(),
                callback_data: format!("perm:{}:always", request_id),
            },
            OutboundActionButton {
                label: "❌ Deny".to_string(),
                callback_data: format!("perm:{}:deny", request_id),
            },
        ]];

        if let Ok(sent) = connector
            .send_message(OutboundMessage {
                external_chat_id: chat_id.clone(),
                external_thread_id: thread_id,
                reply_to_message_id: None,
                text: html.clone(),
                parse_mode: Some("HTML".to_string()),
                buttons,
            })
            .await
        {
            self.register_pending_permission_message(
                request_id.to_string(),
                PendingPermissionMessage {
                    connector_id: connector_id.clone(),
                    external_chat_id: chat_id.clone(),
                    external_message_id: sent.external_message_id.clone(),
                    original_html: html,
                },
            )
            .await;
            let _ = record_connector_event(
                db,
                event_sink,
                &connector_id,
                "permission_prompt_sent",
                "info",
                &format!("Sent permission prompt for tool '{}'", tool_name),
                json!({
                    "requestId": request_id,
                    "sessionId": session_id,
                    "toolName": tool_name,
                    "chatId": chat_id,
                    "externalMessageId": sent.external_message_id,
                }),
            )
            .await;
        }
    }

    async fn handle_workflow_gate_awaiting_event(
        &self,
        db: &Db,
        event_sink: Option<&Arc<dyn EventSink>>,
        payload: &Value,
    ) {
        let Ok(gate) = serde_json::from_value::<WorkflowGatePayload>(payload.clone()) else {
            return;
        };
        if gate.run_id.trim().is_empty() || gate.task_id.trim().is_empty() {
            return;
        }

        // Collect target (connector_id -> (chat_id, thread_id)) entries, deduped by connector_id.
        let mut targets: HashMap<String, (String, Option<String>)> = HashMap::new();

        // 1. Bound session target (or parent session target, e.g. Captain session bound to Telegram)
        if let Some(session_id) = gate
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let target = match self.resolve_session_target(db, session_id).await {
                Some(t) => Some(t),
                None => {
                    let parent_sid = query_scalar::<_, Option<String>>(
                        "SELECT parent_session_id FROM sessions WHERE id = ? LIMIT 1",
                    )
                    .bind(session_id)
                    .fetch_optional(db)
                    .await
                    .ok()
                    .flatten()
                    .flatten()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                    match parent_sid.as_deref() {
                        Some(pid) => self.resolve_session_target(db, pid).await,
                        None => None,
                    }
                }
            };
            if let Some((cid, chat_id, thread_id)) = target {
                targets.insert(cid, (chat_id, thread_id));
            }
        }

        // 2. Any active enabled connector with `forward_all_notifications = true`
        let active_ids: HashSet<String> = self.active.read().await.keys().cloned().collect();
        if let Ok(connectors) = list_connectors(db).await {
            for rec in connectors {
                if !rec.enabled || !rec.forward_all_notifications || !active_ids.contains(&rec.id) {
                    continue;
                }
                if !targets.contains_key(&rec.id) {
                    if let Some((chat_id, thread_id)) =
                        self.resolve_default_chat_for_connector(db, &rec.id).await
                    {
                        targets.insert(rec.id, (chat_id, thread_id));
                    }
                }
            }
        }

        if targets.is_empty() {
            return;
        }

        let html = format_workflow_gate_html(&gate);

        for (connector_id, (chat_id, thread_id)) in targets {
            let Some(connector) = self.get_active_connector(&connector_id).await else {
                continue;
            };
            if self
                .has_pending_workflow_gate_message(&gate.run_id, &gate.task_id, &connector_id, &chat_id)
                .await
            {
                continue;
            }

            let buttons = build_workflow_gate_buttons(&self.callback_tokens, &connector_id, &gate);
            if let Ok(sent) = connector
                .send_message(OutboundMessage {
                    external_chat_id: chat_id.clone(),
                    external_thread_id: thread_id.clone(),
                    reply_to_message_id: None,
                    text: html.clone(),
                    parse_mode: Some("HTML".to_string()),
                    buttons,
                })
                .await
            {
                self.register_pending_workflow_gate_message(PendingWorkflowGateMessage {
                    connector_id: connector_id.clone(),
                    run_id: gate.run_id.clone(),
                    task_id: gate.task_id.clone(),
                    external_chat_id: chat_id.clone(),
                    external_thread_id: thread_id.clone(),
                    external_message_id: sent.external_message_id.clone(),
                    original_html: html.clone(),
                })
                .await;
                let _ = record_connector_event(
                    db,
                    event_sink,
                    &connector_id,
                    "workflow_gate_sent",
                    "info",
                    &format!("Sent workflow approval gate '{}'", gate.title),
                    json!({
                        "runId": gate.run_id,
                        "taskId": gate.task_id,
                        "taskKey": gate.task_key,
                        "workflowName": gate.workflow_name,
                        "stageName": gate.stage_name,
                        "title": gate.title,
                        "chatId": chat_id,
                        "externalMessageId": sent.external_message_id,
                    }),
                )
                .await;
            }
        }
    }

    async fn handle_workflow_gate_resolved_event(&self, payload: &Value) {
        let Some(run_id) = payload
            .get("runId")
            .or_else(|| payload.get("run_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let Some(task_id) = payload
            .get("taskId")
            .or_else(|| payload.get("task_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let decision = payload
            .get("decision")
            .and_then(|v| v.as_str())
            .unwrap_or("resolved");
        let note = payload.get("note").and_then(|v| v.as_str());
        let routed_to_task_key = payload
            .get("routedToTaskKey")
            .or_else(|| payload.get("routed_to_task_key"))
            .and_then(|v| v.as_str());
        let resolved_by = payload
            .get("resolvedBy")
            .or_else(|| payload.get("resolved_by"))
            .and_then(|v| v.as_str())
            .unwrap_or("Helix");

        self.on_workflow_gate_resolved(
            run_id,
            task_id,
            decision,
            note,
            routed_to_task_key,
            resolved_by,
        )
        .await;
    }

    async fn handle_notification_created_event(
        &self,
        db: &Db,
        event_sink: Option<&Arc<dyn EventSink>>,
        payload: &Value,
    ) {
        let Ok(notif) = serde_json::from_value::<Notification>(payload.clone()) else {
            return;
        };

        let is_forwardable = matches!(
            notif.kind.as_str(),
            NOTIFICATION_KIND_COMPLETION | NOTIFICATION_KIND_ERROR | NOTIFICATION_KIND_NOTIFY_USER
        ) || notif.urgency == NOTIFICATION_URGENCY_ACTION_NEEDED;
        if !is_forwardable {
            return;
        }

        // Collect target (connector_id, chat_id, thread_id) entries, deduped by connector_id.
        let mut targets: HashMap<String, (String, Option<String>)> = HashMap::new();

        // 1. Linked session target (thread binding or session origin_connector_id)
        if let Some(ref sid) = notif.session_id {
            if let Some((cid, chat_id, thread_id)) = self.resolve_session_target(db, sid).await {
                targets.insert(cid, (chat_id, thread_id));
            }
        }

        // 2. Linked task target (via action_payload_json.taskId -> queued_tasks.origin_connector_id)
        if let Some(ref raw_payload) = notif.action_payload_json {
            if let Ok(parsed) = serde_json::from_str::<Value>(raw_payload) {
                if let Some(task_id) = parsed
                    .get("taskId")
                    .or_else(|| parsed.get("task_id"))
                    .and_then(|v| v.as_str())
                {
                    if let Ok(Some(Some(origin_cid))) = query_scalar::<_, Option<String>>(
                        "SELECT origin_connector_id FROM queued_tasks WHERE id = ? LIMIT 1",
                    )
                    .bind(task_id)
                    .fetch_optional(db)
                    .await
                    {
                        if !targets.contains_key(&origin_cid) {
                            if let Some((chat_id, thread_id)) =
                                self.resolve_default_chat_for_connector(db, &origin_cid).await
                            {
                                targets.insert(origin_cid, (chat_id, thread_id));
                            }
                        }
                    }
                }
            }
        }

        // 3. Any active connector with `forward_all_notifications = true`
        let active_ids: HashSet<String> = self.active.read().await.keys().cloned().collect();
        if let Ok(connectors) = list_connectors(db).await {
            for rec in connectors {
                if !rec.enabled || !rec.forward_all_notifications || !active_ids.contains(&rec.id) {
                    continue;
                }
                if !targets.contains_key(&rec.id) {
                    if let Some((chat_id, thread_id)) =
                        self.resolve_default_chat_for_connector(db, &rec.id).await
                    {
                        targets.insert(rec.id, (chat_id, thread_id));
                    }
                }
            }
        }

        if targets.is_empty() {
            return;
        }

        let badge = if notif.urgency == NOTIFICATION_URGENCY_ACTION_NEEDED {
            "🔔 <b>Action Needed</b>"
        } else {
            match notif.kind.as_str() {
                NOTIFICATION_KIND_COMPLETION => "✅ <b>Completed</b>",
                NOTIFICATION_KIND_ERROR => "❌ <b>Error</b>",
                NOTIFICATION_KIND_NOTIFY_USER => "💬 <b>Agent Notification</b>",
                _ => "🔔 <b>Notification</b>",
            }
        };

        let mut html = format!("{}\n<b>{}</b>", badge, escape_telegram_html(&notif.title));
        if !notif.body.trim().is_empty() {
            html.push_str(&format!("\n{}", markdown_to_telegram_html(notif.body.trim())));
        }

        for (connector_id, (chat_id, thread_id)) in targets {
            let Some(connector) = self.get_active_connector(&connector_id).await else {
                continue;
            };
            if let Ok(sent) = connector
                .send_message(OutboundMessage {
                    external_chat_id: chat_id.clone(),
                    external_thread_id: thread_id,
                    reply_to_message_id: None,
                    text: html.clone(),
                    parse_mode: Some("HTML".to_string()),
                    buttons: vec![],
                })
                .await
            {
                if let Some(ref sid) = notif.session_id {
                    let _ = create_message_link(
                        db,
                        CreateMessageLinkInput {
                            connector_id: connector_id.clone(),
                            session_id: Some(sid.clone()),
                            message_id: None,
                            external_chat_id: chat_id.clone(),
                            external_message_id: sent.external_message_id.clone(),
                            direction: MESSAGE_DIRECTION_OUTBOUND.to_string(),
                        },
                    )
                    .await;
                }
                let _ = record_connector_event(
                    db,
                    event_sink,
                    &connector_id,
                    "notification_forwarded",
                    "info",
                    &format!("Forwarded {} notification: {}", notif.kind, notif.title),
                    json!({
                        "notificationId": notif.id,
                        "kind": notif.kind,
                        "urgency": notif.urgency,
                        "sessionId": notif.session_id,
                        "chatId": chat_id,
                    }),
                )
                .await;
            }
        }
    }

    async fn handle_captain_message_event(
        &self,
        db: &Db,
        event_sink: Option<&Arc<dyn EventSink>>,
        payload: &Value,
    ) {
        let Some(session_id) = payload
            .get("sessionId")
            .or_else(|| payload.get("session_id"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            return;
        };

        if self.is_connector_turn_active(session_id).await {
            return;
        }

        let Some(msg_val) = payload.get("message") else {
            return;
        };
        let Ok(msg) = serde_json::from_value::<crate::models::Message>(msg_val.clone()) else {
            return;
        };
        let Some(formatted) = crate::captain::format_captain_message_for_connector_with_options(&msg)
        else {
            return;
        };

        let Some((connector_id, chat_id, thread_id)) =
            self.resolve_session_target(db, session_id).await
        else {
            return;
        };
        let Ok(record) = get_connector(db, &connector_id).await else {
            return;
        };
        if !record.enabled || !record.mirror_desktop_updates {
            return;
        }
        let Some(connector) = self.get_active_connector(&connector_id).await else {
            return;
        };
        if has_message_link_for_message_id(db, &connector_id, &msg.id).await {
            return;
        }

        let html = markdown_to_telegram_html(formatted.markdown.trim());
        let buttons = build_captain_ask_user_buttons(
            &self.callback_tokens,
            &connector_id,
            session_id,
            Some(&msg.id),
            &html,
            thread_id.as_deref(),
            &formatted.options,
        );
        if let Ok(sent) = connector
            .send_message(OutboundMessage {
                external_chat_id: chat_id.clone(),
                external_thread_id: thread_id,
                reply_to_message_id: None,
                text: html,
                parse_mode: Some("HTML".to_string()),
                buttons,
            })
            .await
        {
            let _ = create_message_link(
                db,
                CreateMessageLinkInput {
                    connector_id: connector_id.clone(),
                    session_id: Some(session_id.to_string()),
                    message_id: Some(msg.id.clone()),
                    external_chat_id: chat_id.clone(),
                    external_message_id: sent.external_message_id,
                    direction: MESSAGE_DIRECTION_OUTBOUND.to_string(),
                },
            )
            .await;
            let _ = record_connector_event(
                db,
                event_sink,
                &connector_id,
                "captain_message_mirrored",
                "info",
                &format!("Mirrored Captain message for session {}", session_id),
                json!({
                    "sessionId": session_id,
                    "messageId": msg.id,
                    "chatId": chat_id,
                }),
            )
            .await;
        }
    }

    async fn handle_desktop_turn_stop(
        &self,
        db: &Db,
        event_sink: Option<&Arc<dyn EventSink>>,
        session_id: &str,
    ) {
        if self.is_connector_turn_active(session_id).await {
            return;
        }
        if crate::captain::is_captain_session(db, session_id).await {
            return;
        }

        let Some((connector_id, chat_id, thread_id)) =
            self.resolve_session_target(db, session_id).await
        else {
            return;
        };
        let Ok(record) = get_connector(db, &connector_id).await else {
            return;
        };
        if !record.enabled || !record.mirror_desktop_updates {
            return;
        }
        let Some(connector) = self.get_active_connector(&connector_id).await else {
            return;
        };

        let latest: Option<(String, String)> = query_as(
            "SELECT id, content FROM messages
             WHERE session_id = ? AND role = 'assistant' AND visibility = 'visible'
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();

        let Some((msg_id, content)) = latest else {
            return;
        };
        if content.trim().is_empty() {
            return;
        }
        if has_message_link_for_message_id(db, &connector_id, &msg_id).await {
            return;
        }

        let html = markdown_to_telegram_html(content.trim());
        if let Ok(sent) = connector
            .send_message(OutboundMessage {
                external_chat_id: chat_id.clone(),
                external_thread_id: thread_id,
                reply_to_message_id: None,
                text: html,
                parse_mode: Some("HTML".to_string()),
                buttons: vec![],
            })
            .await
        {
            let _ = create_message_link(
                db,
                CreateMessageLinkInput {
                    connector_id: connector_id.clone(),
                    session_id: Some(session_id.to_string()),
                    message_id: Some(msg_id.clone()),
                    external_chat_id: chat_id.clone(),
                    external_message_id: sent.external_message_id,
                    direction: MESSAGE_DIRECTION_OUTBOUND.to_string(),
                },
            )
            .await;
            let _ = record_connector_event(
                db,
                event_sink,
                &connector_id,
                "desktop_reply_mirrored",
                "info",
                &format!("Mirrored desktop reply for session {}", session_id),
                json!({
                    "sessionId": session_id,
                    "messageId": msg_id,
                    "chatId": chat_id,
                }),
            )
            .await;
        }
    }

    async fn resolve_session_target(
        &self,
        db: &Db,
        session_id: &str,
    ) -> Option<(String, String, Option<String>)> {
        if let Ok(Some(binding)) = get_thread_binding_by_session(db, session_id).await {
            let thread_id = if binding.external_thread_id.trim().is_empty() {
                None
            } else {
                Some(binding.external_thread_id)
            };
            return Some((binding.connector_id, binding.external_chat_id, thread_id));
        }

        let origin_cid: Option<String> = query_scalar::<_, Option<String>>(
            "SELECT origin_connector_id FROM sessions WHERE id = ? LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(db)
        .await
        .ok()
        .flatten()
        .flatten();

        let cid = origin_cid?;
        let (chat_id, thread_id) = self.resolve_default_chat_for_connector(db, &cid).await?;
        Some((cid, chat_id, thread_id))
    }

    async fn resolve_default_chat_for_connector(
        &self,
        db: &Db,
        connector_id: &str,
    ) -> Option<(String, Option<String>)> {
        if let Ok(bindings) = list_thread_bindings_for_connector(db, connector_id).await {
            if let Some(first) = bindings.into_iter().next() {
                let thread_id = if first.external_thread_id.trim().is_empty() {
                    None
                } else {
                    Some(first.external_thread_id)
                };
                return Some((first.external_chat_id, thread_id));
            }
        }

        if let Ok(rec) = get_connector(db, connector_id).await {
            if let Ok(cfg) = serde_json::from_str::<Value>(&rec.config_json) {
                if let Some(chat_id) = cfg
                    .get("notificationChatId")
                    .or_else(|| cfg.get("notification_chat_id"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some((chat_id.to_string(), None));
                }
            }
        }

        if let Ok(senders) = list_allowed_senders(db, connector_id).await {
            if let Some(sender) = senders.into_iter().next() {
                return Some((sender.platform_user_id, None));
            }
        }

        None
    }

    pub async fn set_inbound_handler(&self, handler: Arc<dyn InboundHandler>) {
        *self.inbound_handler.write().await = Some(handler);
    }

    pub async fn get_inbound_handler(&self) -> Option<Arc<dyn InboundHandler>> {
        self.inbound_handler.read().await.clone()
    }

    pub async fn register_factory(&self, platform: &str, factory: ConnectorFactory) {
        let key = platform.trim().to_ascii_lowercase();
        let mut guard = self.factories.write().await;
        guard.insert(key, factory);
    }

    pub async fn has_factory(&self, platform: &str) -> bool {
        let key = platform.trim().to_ascii_lowercase();
        self.factories.read().await.contains_key(&key)
    }

    /// Resolve the bot token secret referenced by `record.token_secret_id`.
    /// Supports both secret ID (UUID) and secret name lookup for convenience.
    pub async fn resolve_bot_token(
        &self,
        db: &Db,
        secret_store: &SecretStore,
        record: &MessagingConnectorRecord,
    ) -> Result<Option<Zeroizing<String>>, String> {
        let Some(ref secret_ref) = record.token_secret_id else {
            return Ok(None);
        };
        let trimmed = secret_ref.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }

        if let Some(val) = secret_store.get_secret_value_by_id(db, trimmed).await? {
            return Ok(Some(val));
        }
        if let Some(val) = secret_store.get_secret_value_by_name(db, trimmed).await? {
            return Ok(Some(val));
        }

        Err(format!(
            "Bot token secret '{}' referenced by connector '{}' was not found in the vault",
            trimmed, record.name
        ))
    }

    pub async fn get_active_connector(
        &self,
        connector_id: &str,
    ) -> Option<Arc<dyn MessagingConnector>> {
        self.active.read().await.get(connector_id).cloned()
    }

    pub async fn get_status(&self, connector_id: &str) -> Option<ConnectorStatus> {
        self.statuses.read().await.get(connector_id).cloned()
    }

    pub async fn update_status(
        &self,
        record: &MessagingConnectorRecord,
        state: ConnectorRuntimeState,
        bot_username: Option<String>,
        last_error: Option<String>,
        sink: Option<&Arc<dyn EventSink>>,
    ) -> ConnectorStatus {
        let now = Utc::now();
        let mut guard = self.statuses.write().await;
        let prev = guard.get(&record.id);
        let connected_at = match state {
            ConnectorRuntimeState::Connected => {
                prev.and_then(|s| s.connected_at).or(Some(now))
            }
            ConnectorRuntimeState::Stopped | ConnectorRuntimeState::Error => None,
            _ => prev.and_then(|s| s.connected_at),
        };
        let resolved_username = bot_username.or_else(|| prev.and_then(|s| s.bot_username.clone()));

        let status = ConnectorStatus {
            connector_id: record.id.clone(),
            platform: record.platform.clone(),
            name: record.name.clone(),
            enabled: record.enabled,
            state,
            bot_username: resolved_username,
            last_error,
            connected_at,
            updated_at: now,
        };
        guard.insert(record.id.clone(), status.clone());
        drop(guard);

        if let Some(s) = sink {
            s.emit(
                CONNECTOR_STATUS_CHANGED_EVENT,
                serde_json::to_value(&status)
                    .unwrap_or_else(|_| json!({ "connectorId": record.id })),
            );
        }

        status
    }

    pub async fn list_statuses(&self, db: &Db) -> Result<Vec<ConnectorStatus>, String> {
        let records = list_connectors(db).await?;
        let status_map = self.statuses.read().await;
        let mut out = Vec::with_capacity(records.len());
        for rec in records {
            if let Some(mut st) = status_map.get(&rec.id).cloned() {
                st.name = rec.name;
                st.platform = rec.platform;
                st.enabled = rec.enabled;
                out.push(st);
            } else {
                out.push(ConnectorStatus {
                    connector_id: rec.id,
                    platform: rec.platform,
                    name: rec.name,
                    enabled: rec.enabled,
                    state: ConnectorRuntimeState::Stopped,
                    bot_username: None,
                    last_error: None,
                    connected_at: None,
                    updated_at: rec.updated_at,
                });
            }
        }
        Ok(out)
    }

    pub async fn start_connector(
        &self,
        db: &Db,
        secret_store: Arc<SecretStore>,
        connector_id: &str,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Result<ConnectorStatus, String> {
        let record = get_connector(db, connector_id).await?;
        if !record.enabled {
            return Err(format!(
                "Connector '{}' is disabled; enable it before starting",
                record.name
            ));
        }

        let factory = {
            let guard = self.factories.read().await;
            guard.get(&record.platform).cloned()
        };
        let Some(factory) = factory else {
            let err = format!(
                "No runtime adapter registered for connector platform '{}'",
                record.platform
            );
            let status = self
                .update_status(
                    &record,
                    ConnectorRuntimeState::Error,
                    None,
                    Some(err.clone()),
                    sink.as_ref(),
                )
                .await;
            let _ = record_connector_event(
                db,
                sink.as_ref(),
                &record.id,
                "error",
                "error",
                &err,
                json!({ "platform": record.platform }),
            )
            .await;
            return Ok(status);
        };

        // Stop any existing instance for this connector ID first.
        if let Some(prev) = self.active.write().await.remove(&record.id) {
            let _ = prev.stop().await;
        }

        let _ = self
            .update_status(
                &record,
                ConnectorRuntimeState::Starting,
                None,
                None,
                sink.as_ref(),
            )
            .await;

        let bot_token = match self.resolve_bot_token(db, &secret_store, &record).await {
            Ok(tok) => tok,
            Err(err) => {
                let status = self
                    .update_status(
                        &record,
                        ConnectorRuntimeState::Error,
                        None,
                        Some(err.clone()),
                        sink.as_ref(),
                    )
                    .await;
                let _ = record_connector_event(
                    db,
                    sink.as_ref(),
                    &record.id,
                    "error",
                    "error",
                    &err,
                    json!({ "stage": "resolve_bot_token" }),
                )
                .await;
                return Ok(status);
            }
        };

        let inbound_handler = self.get_inbound_handler().await;
        let status_reporter = ConnectorStatusReporter {
            statuses: Arc::clone(&self.statuses),
            record: record.clone(),
            event_sink: sink.clone(),
        };

        let ctx = ConnectorContext {
            db: db.clone(),
            secret_store,
            record: record.clone(),
            bot_token,
            event_sink: sink.clone(),
            inbound_handler,
            status_reporter: Some(status_reporter),
        };

        let instance = match factory(ctx) {
            Ok(inst) => inst,
            Err(err) => {
                let status = self
                    .update_status(
                        &record,
                        ConnectorRuntimeState::Error,
                        None,
                        Some(err.clone()),
                        sink.as_ref(),
                    )
                    .await;
                let _ = record_connector_event(
                    db,
                    sink.as_ref(),
                    &record.id,
                    "error",
                    "error",
                    &err,
                    json!({ "stage": "init" }),
                )
                .await;
                return Ok(status);
            }
        };

        if let Err(err) = instance.start().await {
            let status = self
                .update_status(
                    &record,
                    ConnectorRuntimeState::Error,
                    None,
                    Some(err.clone()),
                    sink.as_ref(),
                )
                .await;
            let _ = record_connector_event(
                db,
                sink.as_ref(),
                &record.id,
                "error",
                "error",
                &err,
                json!({ "stage": "start" }),
            )
            .await;
            return Ok(status);
        }

        self.active
            .write()
            .await
            .insert(record.id.clone(), Arc::clone(&instance));

        let status = self
            .update_status(
                &record,
                ConnectorRuntimeState::Connected,
                None,
                None,
                sink.as_ref(),
            )
            .await;

        let _ = record_connector_event(
            db,
            sink.as_ref(),
            &record.id,
            "started",
            "info",
            &format!("Connector '{}' started", record.name),
            json!({ "platform": record.platform }),
        )
        .await;

        Ok(status)
    }

    pub async fn stop_connector(
        &self,
        db: &Db,
        connector_id: &str,
        sink: Option<&Arc<dyn EventSink>>,
    ) -> Result<ConnectorStatus, String> {
        let record = get_connector(db, connector_id).await?;
        if let Some(instance) = self.active.write().await.remove(connector_id) {
            let _ = instance.stop().await;
        }
        let status = self
            .update_status(&record, ConnectorRuntimeState::Stopped, None, None, sink)
            .await;
        let _ = record_connector_event(
            db,
            sink,
            &record.id,
            "stopped",
            "info",
            &format!("Connector '{}' stopped", record.name),
            json!({ "platform": record.platform }),
        )
        .await;
        Ok(status)
    }

    pub async fn restart_connector(
        &self,
        db: &Db,
        secret_store: Arc<SecretStore>,
        connector_id: &str,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Result<ConnectorStatus, String> {
        let _ = self.stop_connector(db, connector_id, sink.as_ref()).await;
        self.start_connector(db, secret_store, connector_id, sink)
            .await
    }

    pub async fn remove_connector_state(&self, connector_id: &str) {
        if let Some(instance) = self.active.write().await.remove(connector_id) {
            let _ = instance.stop().await;
        }
        self.statuses.write().await.remove(connector_id);
    }

    pub async fn start_enabled_connectors(
        &self,
        db: &Db,
        secret_store: Arc<SecretStore>,
        sink: Option<Arc<dyn EventSink>>,
    ) {
        let Ok(records) = list_connectors(db).await else {
            return;
        };
        for rec in records {
            if !rec.enabled {
                continue;
            }
            if !self.has_factory(&rec.platform).await {
                continue;
            }
            let _ = self
                .start_connector(db, Arc::clone(&secret_store), &rec.id, sink.clone())
                .await;
        }
    }

    pub async fn test_connector(
        &self,
        db: &Db,
        secret_store: Arc<SecretStore>,
        connector_id: &str,
        sink: Option<Arc<dyn EventSink>>,
    ) -> Result<ConnectorTestResult, String> {
        let record = get_connector(db, connector_id).await?;
        let bot_token = self.resolve_bot_token(db, &secret_store, &record).await?;

        if let Some(active) = self.get_active_connector(connector_id).await {
            let res = active.test_connection().await?;
            if res.ok && res.bot_username.is_some() {
                let _ = self
                    .update_status(
                        &record,
                        ConnectorRuntimeState::Connected,
                        res.bot_username.clone(),
                        None,
                        sink.as_ref(),
                    )
                    .await;
            }
            return Ok(res);
        }

        let factory = {
            let guard = self.factories.read().await;
            guard.get(&record.platform).cloned()
        };

        if let Some(factory) = factory {
            let inbound_handler = self.get_inbound_handler().await;
            let status_reporter = ConnectorStatusReporter {
                statuses: Arc::clone(&self.statuses),
                record: record.clone(),
                event_sink: sink.clone(),
            };
            let ctx = ConnectorContext {
                db: db.clone(),
                secret_store,
                record: record.clone(),
                bot_token,
                event_sink: sink.clone(),
                inbound_handler,
                status_reporter: Some(status_reporter),
            };
            let instance = factory(ctx)?;
            let res = instance.test_connection().await?;
            if res.ok && res.bot_username.is_some() {
                let state = self
                    .get_status(&record.id)
                    .await
                    .map(|s| s.state)
                    .unwrap_or(ConnectorRuntimeState::Stopped);
                let _ = self
                    .update_status(&record, state, res.bot_username.clone(), None, sink.as_ref())
                    .await;
            }
            return Ok(res);
        }

        // No platform adapter registered yet: verify token presence and return a clear result.
        let has_token = bot_token
            .as_ref()
            .map(|t| !t.trim().is_empty())
            .unwrap_or(false);
        if has_token {
            Ok(ConnectorTestResult {
                ok: true,
                platform: record.platform,
                bot_id: None,
                bot_username: None,
                display_name: Some(record.name),
                message: "Configuration and bot token secret resolved successfully (no live adapter registered for this platform).".to_string(),
            })
        } else {
            Ok(ConnectorTestResult {
                ok: false,
                platform: record.platform,
                bot_id: None,
                bot_username: None,
                display_name: Some(record.name),
                message: "No bot token secret is configured for this connector.".to_string(),
            })
        }
    }
}
