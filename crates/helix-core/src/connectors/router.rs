use std::collections::HashMap;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::{json, Value};
use sqlx::{query_as, query_scalar};
use tokio::sync::{mpsc, watch};

use crate::acp::protocol::SessionConfigOption;
use crate::activity;
use crate::attachments;
use crate::automations::EXECUTION_MODE_PROMPT;
use crate::db::Db;
use crate::events::EventSink;
use crate::models::{AgentConnection, Project, Session};
use crate::service::{self, AcpSessionManager, PromptAttachment};
use crate::task_queue::{
    self, CreateQueuedTaskInput, QueuedTask, TASK_STATUS_CANCELLED, TASK_STATUS_DONE,
    TASK_STATUS_FAILED, TASK_STATUS_NEEDS_REVIEW, TASK_STATUS_QUEUED, TASK_STATUS_RUNNING,
};
use crate::teamwork::{self, ResolveWorkflowGateInput, WorkflowGatePayload};

use super::audio::{
    decode_audio_to_pcm16_16khz, ParakeetVoiceTranscriber, VoiceTranscribeError, VoiceTranscriber,
    TARGET_SAMPLE_RATE_HZ,
};
use super::telegram::{
    escape_telegram_html, format_workflow_gate_resolution_badge, markdown_to_telegram_html,
    TELEGRAM_MAX_MESSAGE_LEN,
};
use super::{
    build_captain_ask_user_buttons, clear_connector_default_config_options_in_config_json,
    consume_pairing_code, create_message_link, emit_connector_updated,
    find_message_link_by_external_id, get_connector, get_thread_binding,
    is_sender_allowed, normalize_binding_kind, normalize_connector_mode,
    normalize_permission_policy, parse_connector_default_config_options, parse_connector_mode,
    record_connector_event, set_connector_default_config_option_in_config_json,
    set_connector_mode_in_config_json, set_session_origin, touch_allowed_sender,
    update_connector_with_sink, upsert_thread_binding, CallbackTokenStore, ConnectorCallbackAction,
    CreateMessageLinkInput, InboundAttachment, InboundCallbackAction, InboundHandler,
    InboundMessage, MessagingConnector, MessagingConnectorRecord, OutboundActionButton,
    OutboundMessage, PendingWorkflowGateNotePrompt, UpdateMessagingConnectorInput,
    UpsertThreadBindingInput, BINDING_KIND_CAPTAIN, BINDING_KIND_SESSION, CONNECTOR_MODE_CAPTAIN,
    CONNECTOR_MODE_DIRECT, CONNECTOR_MODE_TASK_QUEUE, MESSAGE_DIRECTION_INBOUND,
    MESSAGE_DIRECTION_OUTBOUND, PERMISSION_POLICY_ALLOW_ALL, PERMISSION_POLICY_DENY_ALL,
    PERMISSION_POLICY_INTERACTIVE, PERMISSION_POLICY_SAFE,
};

const DEFAULT_TYPING_INTERVAL_MS: u64 = 4_000;
const DEFAULT_MILESTONE_THROTTLE_MS: u64 = 3_000;

/// Result returned by [`PromptExecutor::execute_prompt`].
#[derive(Debug, Clone)]
pub struct PromptExecutionOutcome {
    pub response_text: String,
    pub message_id: Option<String>,
}

/// Pluggable execution strategy for running a prompt on a Helix session.
/// Production uses [`ServicePromptExecutor`]; tests can inject a deterministic mock.
#[async_trait]
pub trait PromptExecutor: Send + Sync {
    async fn execute_prompt(
        &self,
        db: &Db,
        acp_manager: &Arc<AcpSessionManager>,
        sink: Option<Arc<dyn EventSink>>,
        session_id: &str,
        prompt: &str,
        attachments: Option<Vec<PromptAttachment>>,
        milestone_tx: mpsc::UnboundedSender<String>,
    ) -> Result<PromptExecutionOutcome, String>;
}

/// Default [`PromptExecutor`] backed by [`service::send_prompt`].
pub struct ServicePromptExecutor;

struct MilestoneForwardingSink {
    session_id: String,
    inner: Option<Arc<dyn EventSink>>,
    milestone_tx: mpsc::UnboundedSender<String>,
}

impl EventSink for MilestoneForwardingSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Some(ref inner) = self.inner {
            inner.emit(event, payload.clone());
        }
        let matches_session = payload
            .get("sessionId")
            .or_else(|| payload.get("session_id"))
            .and_then(|v| v.as_str())
            .map(|s| s == self.session_id)
            .unwrap_or(false);
        if !matches_session {
            return;
        }
        if let Some(milestone) = extract_milestone_from_event(event, &payload) {
            let _ = self.milestone_tx.send(milestone);
        }
    }
}

fn extract_milestone_from_event(event: &str, payload: &Value) -> Option<String> {
    match event {
        "prompt-update" | "acp-session-update" | "session-update" => {
            let update = payload.get("update").unwrap_or(payload);
            let kind = update
                .get("sessionUpdate")
                .or_else(|| update.get("type"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            match kind {
                "tool_call" | "toolCall" => {
                    let title = update
                        .get("title")
                        .or_else(|| update.get("toolName"))
                        .or_else(|| update.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("tool");
                    Some(format!("Running tool: {}", title))
                }
                "tool_call_update" | "toolCallUpdate" => {
                    let status = update.get("status").and_then(|v| v.as_str()).unwrap_or("");
                    let title = update
                        .get("title")
                        .or_else(|| update.get("toolName"))
                        .or_else(|| update.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("tool");
                    if !status.is_empty() {
                        Some(format!("Tool {} ({})", title, status))
                    } else {
                        None
                    }
                }
                "plan" => Some("Updating execution plan...".to_string()),
                _ => None,
            }
        }
        "acp-permission-request" | "permission-request" => {
            let tool = payload
                .get("toolName")
                .or_else(|| payload.get("tool_name"))
                .or_else(|| payload.get("title"))
                .and_then(|v| v.as_str())
                .unwrap_or("action");
            Some(format!("Waiting for approval: {}", tool))
        }
        _ => None,
    }
}

#[async_trait]
impl PromptExecutor for ServicePromptExecutor {
    async fn execute_prompt(
        &self,
        db: &Db,
        acp_manager: &Arc<AcpSessionManager>,
        sink: Option<Arc<dyn EventSink>>,
        session_id: &str,
        prompt: &str,
        attachments: Option<Vec<PromptAttachment>>,
        milestone_tx: mpsc::UnboundedSender<String>,
    ) -> Result<PromptExecutionOutcome, String> {
        let is_captain = crate::captain::is_captain_session(db, session_id).await;
        // Captain sessions stay quiet in external connectors (native typing indicators only,
        // no raw tool/plan/status milestone edits).
        let effective_sink: Option<Arc<dyn EventSink>> = if is_captain {
            sink
        } else {
            Some(Arc::new(MilestoneForwardingSink {
                session_id: session_id.to_string(),
                inner: sink,
                milestone_tx,
            }))
        };

        let before_rowid: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(rowid), 0) FROM messages WHERE session_id = ?",
        )
        .bind(session_id)
        .fetch_one(db)
        .await
        .unwrap_or(0);

        service::send_prompt(
            effective_sink,
            db,
            acp_manager,
            session_id.to_string(),
            prompt.to_string(),
            attachments,
        )
        .await?;

        if is_captain {
            let curated_msgs: Vec<crate::models::Message> = sqlx::query_as(
                "SELECT * FROM messages
                 WHERE session_id = ? AND rowid > ? AND visibility = 'visible' AND role IN ('assistant', 'tool')
                 ORDER BY created_at ASC, rowid ASC",
            )
            .bind(session_id)
            .bind(before_rowid)
            .fetch_all(db)
            .await
            .map_err(|e| e.to_string())?;

            let mut parts: Vec<String> = Vec::new();
            let mut last_msg_id: Option<String> = None;
            for msg in &curated_msgs {
                if let Some(formatted) = crate::captain::format_captain_message_for_connector(msg) {
                    parts.push(formatted);
                    last_msg_id = Some(msg.id.clone());
                }
            }
            return Ok(PromptExecutionOutcome {
                response_text: parts.join("\n\n"),
                message_id: last_msg_id,
            });
        }

        let latest: Option<(String, String)> = sqlx::query_as(
            "SELECT id, content FROM messages
             WHERE session_id = ? AND role = 'assistant' AND visibility = 'visible'
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1",
        )
        .bind(session_id)
        .fetch_optional(db)
        .await
        .map_err(|e| e.to_string())?;

        match latest {
            Some((msg_id, content)) => Ok(PromptExecutionOutcome {
                response_text: content,
                message_id: Some(msg_id),
            }),
            None => Ok(PromptExecutionOutcome {
                response_text: String::new(),
                message_id: None,
            }),
        }
    }
}

/// Execution mode resolved from a connector's configuration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectorExecutionMode {
    /// Long-lived visible Captain ACP session with workspace/task-queue MCP tools.
    /// `project_id: None` => Workspace Captain; `Some(pid)` => Project-scoped Captain.
    Captain { project_id: Option<String> },
    /// Interactive ACP session bound to a specific Helix project.
    DirectSession { project_id: String },
    /// Task Queue mode bound to a specific Helix project (with git worktree isolation).
    DirectTaskQueue { project_id: String, use_worktree: bool },
}

#[derive(Debug, Clone)]
struct RouterConnectorConfig {
    execution_mode_override: Option<String>,
    direct_task_queue: bool,
    use_worktree: bool,
    topic_project_bindings: HashMap<String, String>,
}

impl RouterConnectorConfig {
    fn from_json(raw: &str) -> Self {
        let val = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!({}));
        let execution_mode_override = val
            .get("executionMode")
            .or_else(|| val.get("execution_mode"))
            .or_else(|| val.get("mode"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        let direct_task_queue = val
            .get("directTaskQueue")
            .or_else(|| val.get("direct_task_queue"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let use_worktree = val
            .get("useWorktree")
            .or_else(|| val.get("use_worktree"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

        let mut topic_project_bindings = HashMap::new();
        if let Some(map) = val
            .get("topicProjectBindings")
            .or_else(|| val.get("topic_project_bindings"))
            .and_then(|v| v.as_object())
        {
            for (k, v) in map {
                if let Some(pid) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    topic_project_bindings.insert(k.trim().to_string(), pid.to_string());
                }
            }
        }

        Self {
            execution_mode_override,
            direct_task_queue,
            use_worktree,
            topic_project_bindings,
        }
    }
}

/// Platform-agnostic inbound router enforcing pairing/allowlist security,
/// slash commands, reply-to-message linking, Forum Topic thread routing,
/// Captain & Direct Project Binding modes, and interactive turn updates.
pub struct ConnectorRouter {
    db: Db,
    acp_manager: Weak<AcpSessionManager>,
    event_sink: Option<Arc<dyn EventSink>>,
    executor: Arc<dyn PromptExecutor>,
    voice_transcriber: Option<Arc<dyn VoiceTranscriber>>,
    callback_tokens: Arc<CallbackTokenStore>,
    typing_interval_ms: u64,
    milestone_throttle_ms: u64,
}

impl ConnectorRouter {
    pub fn new(
        db: Db,
        acp_manager: Weak<AcpSessionManager>,
        event_sink: Option<Arc<dyn EventSink>>,
    ) -> Self {
        let callback_tokens = acp_manager
            .upgrade()
            .map(|acp| Arc::clone(acp.connector_manager.callback_tokens()))
            .unwrap_or_else(|| Arc::new(CallbackTokenStore::new()));
        Self {
            db,
            acp_manager,
            event_sink,
            executor: Arc::new(ServicePromptExecutor),
            voice_transcriber: None,
            callback_tokens,
            typing_interval_ms: DEFAULT_TYPING_INTERVAL_MS,
            milestone_throttle_ms: DEFAULT_MILESTONE_THROTTLE_MS,
        }
    }

    pub fn with_callback_tokens(mut self, callback_tokens: Arc<CallbackTokenStore>) -> Self {
        self.callback_tokens = callback_tokens;
        self
    }

    pub fn callback_tokens(&self) -> &Arc<CallbackTokenStore> {
        &self.callback_tokens
    }

    pub fn register_callback_action(
        &self,
        connector_id: &str,
        action: ConnectorCallbackAction,
    ) -> String {
        self.callback_tokens.register(connector_id, action)
    }

    pub fn resolve_callback_action(
        &self,
        connector_id: &str,
        callback_data: &str,
    ) -> Option<ConnectorCallbackAction> {
        self.callback_tokens.resolve(connector_id, callback_data)
    }

    pub fn emit_connector_updated(&self, connector_id: &str) {
        emit_connector_updated(self.event_sink.as_ref(), connector_id);
    }

    pub fn with_executor(mut self, executor: Arc<dyn PromptExecutor>) -> Self {
        self.executor = executor;
        self
    }

    pub fn with_voice_transcriber(mut self, transcriber: Arc<dyn VoiceTranscriber>) -> Self {
        self.voice_transcriber = Some(transcriber);
        self
    }

    fn resolve_voice_transcriber(
        &self,
        acp_manager: &Arc<AcpSessionManager>,
    ) -> Arc<dyn VoiceTranscriber> {
        if let Some(ref custom) = self.voice_transcriber {
            Arc::clone(custom)
        } else {
            Arc::new(ParakeetVoiceTranscriber::new(Arc::clone(
                &acp_manager.voice_manager,
            )))
        }
    }

    pub fn with_timings(mut self, typing_interval_ms: u64, milestone_throttle_ms: u64) -> Self {
        self.typing_interval_ms = typing_interval_ms.max(10);
        self.milestone_throttle_ms = milestone_throttle_ms.max(10);
        self
    }

    fn acp_manager(&self) -> Result<Arc<AcpSessionManager>, String> {
        self.acp_manager
            .upgrade()
            .ok_or_else(|| "Helix runtime is shutting down".to_string())
    }

    async fn send_reply(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        msg: &InboundMessage,
        html_text: String,
        buttons: Vec<Vec<OutboundActionButton>>,
    ) -> Result<String, String> {
        let res = connector
            .send_message(OutboundMessage {
                external_chat_id: msg.external_chat_id.clone(),
                external_thread_id: msg.external_thread_id.clone(),
                reply_to_message_id: Some(msg.external_message_id.clone()),
                text: html_text,
                parse_mode: Some("HTML".to_string()),
                buttons,
            })
            .await?;
        Ok(res.external_message_id)
    }

    async fn handle_pair_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let code = args.split_whitespace().next().unwrap_or("").trim();
        if code.is_empty() {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    "Usage: <code>/pair &lt;code&gt;</code>\nGenerate a pairing code in Helix Settings &rarr; Connectors.".to_string(),
                    vec![],
                )
                .await;
            return Ok(());
        }

        match consume_pairing_code(
            &self.db,
            self.event_sink.as_ref(),
            &msg.connector_id,
            code,
            &msg.sender_id,
            msg.sender_username.clone(),
            msg.sender_display_name.clone(),
        )
        .await
        {
            Ok(sender) => {
                let label = sender
                    .platform_username
                    .as_deref()
                    .map(|u| format!("@{}", escape_telegram_html(u)))
                    .or_else(|| sender.display_name.as_deref().map(escape_telegram_html))
                    .unwrap_or_else(|| escape_telegram_html(&sender.platform_user_id));
                let _ = self
                    .send_reply(
                        connector,
                        msg,
                        format!(
                            "<b>Paired successfully!</b> Welcome, {}.\nSend any message to start, or use <code>/help</code> to see available commands.",
                            label
                        ),
                        vec![],
                    )
                    .await;
            }
            Err(err) => {
                let _ = record_connector_event(
                    &self.db,
                    self.event_sink.as_ref(),
                    &msg.connector_id,
                    "pairing_failed",
                    "warn",
                    &format!("Pairing failed for sender '{}': {}", msg.sender_id, err),
                    json!({
                        "senderId": msg.sender_id,
                        "senderUsername": msg.sender_username,
                        "chatId": msg.external_chat_id,
                        "error": err,
                    }),
                )
                .await;
                let _ = self
                    .send_reply(
                        connector,
                        msg,
                        format!("<b>Pairing failed:</b> {}", escape_telegram_html(&err)),
                        vec![],
                    )
                    .await;
            }
        }
        Ok(())
    }

    async fn handle_help_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
    ) -> Result<(), String> {
        let mode = resolve_execution_mode(record, msg.external_thread_id.as_deref());
        let mode_label = match mode {
            ConnectorExecutionMode::Captain { project_id: Some(_) } => "Captain (Project)",
            ConnectorExecutionMode::Captain { project_id: None } => "Captain (Workspace)",
            ConnectorExecutionMode::DirectSession { .. } => "Direct Project Session",
            ConnectorExecutionMode::DirectTaskQueue { .. } => "Direct Project Task Queue",
        };
        let text = format!(
            "<b>Helix Bot Commands</b>\n\
             Mode: <code>{}</code>\n\n\
             <b>Sessions &amp; Tasks</b>\n\
             <code>/new [project]</code> — Start a new Captain or project session in this chat/topic\n\
             <code>/clear</code> — Clear context and start a fresh session\n\
             <code>/sessions [project]</code> — List recent sessions\n\
             <code>/attach &lt;id&gt;</code> (<code>/switch</code>) — Attach this chat/topic to a session\n\
             <code>/task [project] &lt;prompt&gt;</code> — Enqueue a background task (with worktree)\n\
             <code>/tasks</code> — List active and recent background tasks\n\
             <code>/cancel [id]</code> — Cancel a running prompt or queued task\n\
             <code>/projects</code> — List Helix projects\n\
             <code>/status</code> — Show active sessions, settings, and task queue status\n\n\
             <b>Agent &amp; Connector Settings</b>\n\
             <code>/model [value]</code> — View or switch the ACP model\n\
             <code>/agent [name|id]</code> (<code>/acp</code>) — View or switch the ACP agent\n\
             <code>/config [option] [value]</code> — View or change ACP config options\n\
             <code>/thinking [value]</code> — View or set reasoning/thought level\n\
             <code>/permissions [policy]</code> — View or change tool permission policy\n\
             <code>/mode [captain|direct|task_queue]</code> — Switch execution mode\n\
             <code>/project [name|id|none]</code> — View or switch default project / Captain scope\n\n\
             <b>Account &amp; Help</b>\n\
             <code>/pair &lt;code&gt;</code> — Pair your account with Helix\n\
             <code>/help</code> — Show this help message",
            escape_telegram_html(mode_label)
        );
        let _ = self.send_reply(connector, msg, text, vec![]).await;
        Ok(())
    }

    async fn handle_projects_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
    ) -> Result<(), String> {
        let projects = service::list_projects(&self.db).await?;
        if projects.is_empty() {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    "No projects configured in Helix yet.".to_string(),
                    vec![],
                )
                .await;
            return Ok(());
        }

        let mut lines = vec!["<b>Helix Projects</b>".to_string()];
        for p in &projects {
            let is_default = record.default_project_id.as_deref() == Some(p.id.as_str());
            let default_badge = if is_default { " <i>(default)</i>" } else { "" };
            let dir = if p.working_dir.trim().is_empty() {
                "—"
            } else {
                p.working_dir.as_str()
            };
            lines.push(format!(
                "• <b>{}</b>{} [<code>{}</code>]\n  <code>{}</code>",
                escape_telegram_html(&p.name),
                default_badge,
                short_id(&p.id),
                escape_telegram_html(dir),
            ));
        }
        let _ = self.send_reply(connector, msg, lines.join("\n"), vec![]).await;
        Ok(())
    }

    async fn handle_sessions_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let projects = service::list_projects(&self.db).await?;
        let project_names: HashMap<String, String> = projects
            .iter()
            .map(|p| (p.id.clone(), p.name.clone()))
            .collect();

        let filter_project = if !args.trim().is_empty() {
            match find_project_by_selector(&projects, args.trim()) {
                Some(p) => Some(p.id.clone()),
                None => {
                    let _ = self
                        .send_reply(
                            connector,
                            msg,
                            format!(
                                "No project matched <code>{}</code>. Run <code>/projects</code> to list projects.",
                                escape_telegram_html(args.trim())
                            ),
                            vec![],
                        )
                        .await;
                    return Ok(());
                }
            }
        } else {
            None
        };

        let sessions: Vec<Session> = match filter_project {
            Some(ref pid) => query_as::<_, Session>(
                "SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC LIMIT 15",
            )
            .bind(pid)
            .fetch_all(&self.db)
            .await
            .map_err(|e| e.to_string())?,
            None => query_as::<_, Session>(
                "SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 15",
            )
            .fetch_all(&self.db)
            .await
            .map_err(|e| e.to_string())?,
        };

        if sessions.is_empty() {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    "No sessions found. Use <code>/new [project]</code> to start one.".to_string(),
                    vec![],
                )
                .await;
            return Ok(());
        }

        let current_binding = get_thread_binding(
            &self.db,
            &msg.connector_id,
            &msg.external_chat_id,
            msg.external_thread_id.as_deref(),
        )
        .await?;
        let active_ids: Vec<String> = match self.acp_manager() {
            Ok(m) => service::list_active_sessions(&self.db, &m)
                .await
                .map(|s| s.prompt_session_ids)
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        };

        let mut lines = vec!["<b>Recent Sessions</b>".to_string()];
        for s in &sessions {
            let bound = current_binding
                .as_ref()
                .map(|b| b.session_id == s.id)
                .unwrap_or(false);
            let is_captain = s
                .session_kind
                .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN);
            let running = active_ids.iter().any(|id| id == &s.id);
            let proj = s
                .project_id
                .as_deref()
                .and_then(|pid| project_names.get(pid))
                .map(|n| format!(" ({})", escape_telegram_html(n)))
                .unwrap_or_default();
            let mut tags = Vec::new();
            if bound {
                tags.push("bound");
            }
            if is_captain {
                tags.push("captain");
            }
            if running {
                tags.push("running");
            }
            let tag_str = if tags.is_empty() {
                String::new()
            } else {
                format!(" [{}]", tags.join(", "))
            };
            lines.push(format!(
                "• <code>{}</code> — <b>{}</b>{}{}",
                short_id(&s.id),
                escape_telegram_html(&s.title),
                proj,
                tag_str
            ));
        }
        lines.push(
            "\nUse <code>/attach &lt;id&gt;</code> (or <code>/switch &lt;id&gt;</code>) to bind this chat/topic."
                .to_string(),
        );
        let _ = self.send_reply(connector, msg, lines.join("\n"), vec![]).await;
        Ok(())
    }

    async fn handle_switch_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let selector = args.split_whitespace().next().unwrap_or("").trim();
        if selector.is_empty() {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    "Usage: <code>/attach &lt;session-id&gt;</code> (or <code>/switch &lt;session-id&gt;</code>)\nRun <code>/sessions</code> to list available session IDs.".to_string(),
                    vec![],
                )
                .await;
            return Ok(());
        }

        let session = match find_session_by_id_or_prefix(&self.db, selector).await? {
            Ok(s) => s,
            Err(err) => {
                let _ = self
                    .send_reply(connector, msg, escape_telegram_html(&err), vec![])
                    .await;
                return Ok(());
            }
        };

        let binding_kind = self.binding_kind_for_session(&session).await;

        upsert_thread_binding(
            &self.db,
            UpsertThreadBindingInput {
                connector_id: msg.connector_id.clone(),
                external_chat_id: msg.external_chat_id.clone(),
                external_thread_id: msg.external_thread_id.clone(),
                session_id: session.id.clone(),
                binding_kind: Some(binding_kind.to_string()),
            },
        )
        .await?;

        let _ = self
            .send_reply(
                connector,
                msg,
                format!(
                    "Switched to session <b>{}</b> (<code>{}</code>).",
                    escape_telegram_html(&session.title),
                    short_id(&session.id)
                ),
                vec![],
            )
            .await;
        Ok(())
    }

    async fn handle_new_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let projects = service::list_projects(&self.db).await?;
        let mode = resolve_execution_mode(record, msg.external_thread_id.as_deref());
        let trimmed = args.trim();
        let (project_id, project_name) = if !trimmed.is_empty() {
            match find_project_by_selector(&projects, trimmed) {
                Some(p) => (Some(p.id.clone()), Some(p.name.clone())),
                None => {
                    let _ = self
                        .send_reply(
                            connector,
                            msg,
                            format!(
                                "No project matched <code>{}</code>. Run <code>/projects</code> to list projects.",
                                escape_telegram_html(trimmed)
                            ),
                            vec![],
                        )
                        .await;
                    return Ok(());
                }
            }
        } else {
            let resolved_pid = match &mode {
                ConnectorExecutionMode::Captain { project_id } => project_id.clone(),
                ConnectorExecutionMode::DirectSession { project_id }
                | ConnectorExecutionMode::DirectTaskQueue { project_id, .. } => {
                    Some(project_id.clone())
                }
            };
            match resolved_pid {
                Some(pid) => {
                    let name = projects
                        .iter()
                        .find(|p| p.id == pid)
                        .map(|p| p.name.clone());
                    (Some(pid), name)
                }
                None => (None, None),
            }
        };

        let is_captain_mode = matches!(mode, ConnectorExecutionMode::Captain { .. });

        let session = if is_captain_mode {
            self.create_captain_session(
                record,
                &msg.external_chat_id,
                msg.external_thread_id.as_deref(),
                project_id,
                true,
            )
            .await?
        } else {
            let base_title = match project_name.as_deref() {
                Some(name) => format!("Telegram — {}", name),
                None => format!("Telegram — {}", record.name),
            };
            let title = self.disambiguate_session_title(&base_title).await;

            let session = service::create_session(
                &self.db,
                project_id,
                title,
                record.default_agent_connection_id.clone(),
            )
            .await?;
            set_session_origin(&self.db, &session.id, &record.id, &record.platform).await?;

            upsert_thread_binding(
                &self.db,
                UpsertThreadBindingInput {
                    connector_id: record.id.clone(),
                    external_chat_id: msg.external_chat_id.clone(),
                    external_thread_id: msg.external_thread_id.clone(),
                    session_id: session.id.clone(),
                    binding_kind: Some(BINDING_KIND_SESSION.to_string()),
                },
            )
            .await?;
            self.emit_session_updated(&session.id).await;
            session
        };

        let proj_suffix = project_name
            .as_deref()
            .map(|n| format!(" in project <b>{}</b>", escape_telegram_html(n)))
            .unwrap_or_default();
        let kind_label = if is_captain_mode {
            "Captain session"
        } else {
            "session"
        };
        let _ = self
            .send_reply(
                connector,
                msg,
                format!(
                    "Started new {} <b>{}</b> (<code>{}</code>){}.",
                    kind_label,
                    escape_telegram_html(&session.title),
                    short_id(&session.id),
                    proj_suffix
                ),
                vec![],
            )
            .await;
        Ok(())
    }

    async fn handle_clear_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
    ) -> Result<(), String> {
        let current_binding = get_thread_binding(
            &self.db,
            &msg.connector_id,
            &msg.external_chat_id,
            msg.external_thread_id.as_deref(),
        )
        .await?;

        // If this chat/topic is already bound to an existing session, reset its AI context in-place
        // and insert a visual divider so the open Helix session tab stays live.
        if let Some(binding) = current_binding {
            if service::get_session(&self.db, binding.session_id.clone())
                .await
                .is_ok()
            {
                let acp_manager = self.acp_manager()?;
                let session = service::reset_session_context(
                    self.event_sink.clone(),
                    &self.db,
                    &acp_manager,
                    &binding.session_id,
                    "Context cleared via Telegram — fresh AI session",
                )
                .await?;
                let _ = self
                    .send_reply(
                        connector,
                        msg,
                        format!(
                            "Cleared AI context in <b>{}</b> (<code>{}</code>). Your next message will start with a fresh context window.",
                            escape_telegram_html(&session.title),
                            short_id(&session.id),
                        ),
                        vec![],
                    )
                    .await;
                return Ok(());
            }
        }

        // No existing binding (or bound session was deleted) — create an initial session matching the connector's mode.
        let session = match resolve_execution_mode(record, msg.external_thread_id.as_deref()) {
            ConnectorExecutionMode::Captain { project_id } => {
                self.create_captain_session(
                    record,
                    &msg.external_chat_id,
                    msg.external_thread_id.as_deref(),
                    project_id,
                    false,
                )
                .await?
            }
            ConnectorExecutionMode::DirectSession { project_id }
            | ConnectorExecutionMode::DirectTaskQueue { project_id, .. } => {
                let projects = service::list_projects(&self.db).await?;
                let proj_name = projects
                    .iter()
                    .find(|p| p.id == project_id)
                    .map(|p| p.name.clone());
                let title = match proj_name.as_deref() {
                    Some(name) => format!("Telegram — {}", name),
                    None => format!("Telegram — {}", record.name),
                };
                let session = service::create_session(
                    &self.db,
                    Some(project_id),
                    title,
                    record.default_agent_connection_id.clone(),
                )
                .await?;
                set_session_origin(&self.db, &session.id, &record.id, &record.platform).await?;
                upsert_thread_binding(
                    &self.db,
                    UpsertThreadBindingInput {
                        connector_id: record.id.clone(),
                        external_chat_id: msg.external_chat_id.clone(),
                        external_thread_id: msg.external_thread_id.clone(),
                        session_id: session.id.clone(),
                        binding_kind: Some(BINDING_KIND_SESSION.to_string()),
                    },
                )
                .await?;
                self.emit_session_updated(&session.id).await;
                session
            }
        };

        let _ = self
            .send_reply(
                connector,
                msg,
                format!(
                    "Started fresh session <b>{}</b> (<code>{}</code>).",
                    escape_telegram_html(&session.title),
                    short_id(&session.id),
                ),
                vec![],
            )
            .await;
        Ok(())
    }

    async fn handle_task_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let trimmed = args.trim();
        if trimmed.is_empty() {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    "Usage: <code>/task [project] &lt;prompt&gt;</code>".to_string(),
                    vec![],
                )
                .await;
            return Ok(());
        }

        let projects = service::list_projects(&self.db).await?;
        let cfg = RouterConnectorConfig::from_json(&record.config_json);

        // Try matching the first token as a project selector if there is remaining prompt text.
        let (resolved_project, prompt_text) = match split_first_token(trimmed) {
            (first, rest) if !rest.is_empty() => {
                if let Some(p) = find_project_by_selector(&projects, first) {
                    (Some(p.clone()), rest.to_string())
                } else {
                    (
                        resolve_default_project(&projects, record, msg.external_thread_id.as_deref()),
                        trimmed.to_string(),
                    )
                }
            }
            _ => (
                resolve_default_project(&projects, record, msg.external_thread_id.as_deref()),
                trimmed.to_string(),
            ),
        };

        let Some(project) = resolved_project else {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    "Could not determine a target project. Specify one with <code>/task &lt;project&gt; &lt;prompt&gt;</code> or set a default project in connector settings.".to_string(),
                    vec![],
                )
                .await;
            return Ok(());
        };

        self.enqueue_connector_task(connector, record, msg, &project, &prompt_text, cfg.use_worktree)
            .await
    }

    async fn enqueue_connector_task(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        project: &Project,
        prompt_text: &str,
        use_worktree: bool,
    ) -> Result<(), String> {
        let title = summarize_title(prompt_text, 72);
        let connector_cfg_opts = parse_connector_default_config_options(&record.config_json);
        let config_options_json = if connector_cfg_opts.is_empty() {
            "{}".to_string()
        } else {
            serde_json::to_string(&connector_cfg_opts).unwrap_or_else(|_| "{}".to_string())
        };
        let task = task_queue::create_queued_task(
            &self.db,
            self.event_sink.as_ref(),
            CreateQueuedTaskInput {
                project_id: project.id.clone(),
                title,
                description: format!("Enqueued from {} ({})", record.platform, record.name),
                prompt: prompt_text.to_string(),
                priority: 0,
                execution_mode: EXECUTION_MODE_PROMPT.to_string(),
                agent_connection_id: record.default_agent_connection_id.clone(),
                config_options_json,
                team_preset_id: None,
                target_node_id: None,
                use_worktree: Some(use_worktree),
                max_retries: 1,
                source_provider: Some(record.platform.clone()),
                source_issue_key: None,
                source_issue_url: None,
                source_issue_title: None,
                origin_connector_id: Some(record.id.clone()),
                origin_platform: Some(record.platform.clone()),
                render_markdown: false,
            },
        )
        .await?;

        let _ = record_connector_event(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            "task_enqueued",
            "info",
            &format!("Enqueued task '{}' ({})", task.title, short_id(&task.id)),
            json!({
                "taskId": task.id,
                "projectId": project.id,
                "useWorktree": task.use_worktree,
                "chatId": msg.external_chat_id,
            }),
        )
        .await;

        let wt_label = if task.use_worktree { "yes" } else { "no" };
        let buttons = vec![vec![OutboundActionButton {
            label: "Cancel Task".to_string(),
            callback_data: format!("cancel:{}", task.id),
        }]];

        let _ = self
            .send_reply(
                connector,
                msg,
                format!(
                    "<b>Task queued</b> [<code>{}</code>]\nProject: <b>{}</b>\nTitle: {}\nWorktree: <code>{}</code>\nStatus: <code>{}</code>",
                    short_id(&task.id),
                    escape_telegram_html(&project.name),
                    escape_telegram_html(&task.title),
                    wt_label,
                    escape_telegram_html(&task.status),
                ),
                buttons,
            )
            .await;

        Ok(())
    }

    async fn handle_status_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
    ) -> Result<(), String> {
        let binding = get_thread_binding(
            &self.db,
            &record.id,
            &msg.external_chat_id,
            msg.external_thread_id.as_deref(),
        )
        .await?;

        let bound_session = match binding.as_ref() {
            Some(b) => service::get_session(&self.db, b.session_id.clone())
                .await
                .ok(),
            None => None,
        };

        let binding_line = match binding.as_ref() {
            Some(b) => {
                let title = bound_session
                    .as_ref()
                    .map(|s| s.title.clone())
                    .unwrap_or_else(|| "(deleted)".to_string());
                let display_kind =
                    normalize_binding_kind(&b.binding_kind).unwrap_or_else(|_| b.binding_kind.clone());
                format!(
                    "Bound session: <b>{}</b> (<code>{}</code>, <i>{}</i>)",
                    escape_telegram_html(&title),
                    short_id(&b.session_id),
                    escape_telegram_html(&display_kind)
                )
            }
            None => "Bound session: <i>none (will auto-bind on next message)</i>".to_string(),
        };

        let (active_agent, _, _) = self
            .resolve_active_agent_and_cwd(
                record,
                &msg.external_chat_id,
                msg.external_thread_id.as_deref(),
            )
            .await?;

        let agent_line = match active_agent.as_ref() {
            Some(agent) => {
                let scope = if bound_session
                    .as_ref()
                    .and_then(|s| s.agent_connection_id.as_deref())
                    == Some(agent.id.as_str())
                {
                    "session"
                } else if record.default_agent_connection_id.as_deref() == Some(agent.id.as_str()) {
                    "connector default"
                } else {
                    "system default"
                };
                format!(
                    "ACP Agent: <b>{}</b> (<i>{}</i>)",
                    escape_telegram_html(&agent.name),
                    scope
                )
            }
            None => "ACP Agent: <i>none configured</i>".to_string(),
        };

        let saved_opts = parse_connector_default_config_options(&record.config_json);
        let session_overrides: HashMap<String, String> = match (bound_session.as_ref(), self.acp_manager()) {
            (Some(sess), Ok(acp)) => {
                service::get_session_config_overrides(&self.db, &acp, &sess.id).await
            }
            _ => HashMap::new(),
        };
        let cached_probed: Vec<SessionConfigOption> = match (active_agent.as_ref(), self.acp_manager()) {
            (Some(agent), Ok(acp)) => acp
                .probed_options
                .lock()
                .await
                .get(&agent.id)
                .cloned()
                .unwrap_or_default(),
            _ => Vec::new(),
        };

        let model_opt = find_model_config_option(&cached_probed);
        let model_key = model_opt.map(|o| o.id.as_str()).unwrap_or("model");
        let resolved_model = session_overrides
            .get(model_key)
            .or_else(|| saved_opts.get(model_key))
            .or_else(|| saved_opts.get("model"))
            .cloned()
            .or_else(|| {
                model_opt
                    .map(|o| o.current_value.clone())
                    .filter(|v| !v.is_empty())
            });
        let model_display = match resolved_model {
            Some(ref val) => {
                let label = model_opt
                    .and_then(|o| o.options.iter().find(|c| c.value == *val))
                    .map(|c| c.name.as_str())
                    .unwrap_or(val.as_str());
                format!("<code>{}</code>", escape_telegram_html(label))
            }
            None => "<i>(agent default)</i>".to_string(),
        };

        let mut sorted_opts: Vec<(&String, &String)> = saved_opts.iter().collect();
        sorted_opts.sort_by(|a, b| a.0.cmp(b.0));
        let config_opts_display = if sorted_opts.is_empty() {
            "<i>none</i>".to_string()
        } else {
            sorted_opts
                .into_iter()
                .map(|(k, v)| {
                    format!(
                        "<code>{}={}</code>",
                        escape_telegram_html(k),
                        escape_telegram_html(v)
                    )
                })
                .collect::<Vec<_>>()
                .join(", ")
        };

        let mode_slug = effective_connector_mode_slug(record, msg.external_thread_id.as_deref());
        let default_project_display = match record.default_project_id.as_deref() {
            Some(pid) => match service::get_project(&self.db, pid.to_string()).await {
                Ok(p) => format!(
                    "<b>{}</b> (<code>{}</code>)",
                    escape_telegram_html(&p.name),
                    short_id(&p.id)
                ),
                Err(_) => format!("<code>{}</code> <i>(missing)</i>", short_id(pid)),
            },
            None => "<i>none</i>".to_string(),
        };

        let active_summary = match self.acp_manager() {
            Ok(m) => service::list_active_sessions(&self.db, &m).await.ok(),
            Err(_) => None,
        };
        let active_prompts = active_summary
            .as_ref()
            .map(|s| s.prompt_session_ids.len())
            .unwrap_or(0);
        let pending_perms = active_summary
            .as_ref()
            .map(|s| s.pending_permission_session_ids.len())
            .unwrap_or(0);

        let queued_count: i64 =
            query_scalar("SELECT COUNT(*) FROM queued_tasks WHERE status = ?")
                .bind(TASK_STATUS_QUEUED)
                .fetch_one(&self.db)
                .await
                .unwrap_or(0);
        let running_count: i64 =
            query_scalar("SELECT COUNT(*) FROM queued_tasks WHERE status = ?")
                .bind(TASK_STATUS_RUNNING)
                .fetch_one(&self.db)
                .await
                .unwrap_or(0);
        let review_count: i64 =
            query_scalar("SELECT COUNT(*) FROM queued_tasks WHERE status = ?")
                .bind(TASK_STATUS_NEEDS_REVIEW)
                .fetch_one(&self.db)
                .await
                .unwrap_or(0);
        let failed_count: i64 =
            query_scalar("SELECT COUNT(*) FROM queued_tasks WHERE status = ?")
                .bind(TASK_STATUS_FAILED)
                .fetch_one(&self.db)
                .await
                .unwrap_or(0);

        let text = format!(
            "<b>Helix Status</b>\n\
             Connector: <b>{}</b> (<code>{}</code>)\n\
             {}\n\
             {}\n\
             Model: {}\n\
             Saved Config Options: {}\n\
             Permission Policy: <code>{}</code>\n\
             Execution Mode: <code>{}</code>\n\
             Default Project: {}\n\
             Active prompts: <code>{}</code> | Pending approvals: <code>{}</code>\n\
             Task Queue: <code>{}</code> queued, <code>{}</code> running, <code>{}</code> needs review, <code>{}</code> failed",
            escape_telegram_html(&record.name),
            escape_telegram_html(&record.platform),
            binding_line,
            agent_line,
            model_display,
            config_opts_display,
            escape_telegram_html(&record.permission_policy),
            escape_telegram_html(mode_slug),
            default_project_display,
            active_prompts,
            pending_perms,
            queued_count,
            running_count,
            review_count,
            failed_count,
        );
        let _ = self.send_reply(connector, msg, text, vec![]).await;
        Ok(())
    }

    async fn resolve_active_agent_and_cwd(
        &self,
        record: &MessagingConnectorRecord,
        chat_id: &str,
        thread_id: Option<&str>,
    ) -> Result<(Option<AgentConnection>, Option<String>, Option<Session>), String> {
        let binding = get_thread_binding(&self.db, &record.id, chat_id, thread_id).await?;
        let bound_session = match binding {
            Some(b) => service::get_session(&self.db, b.session_id).await.ok(),
            None => None,
        };

        let explicit_agent_id = bound_session
            .as_ref()
            .and_then(|s| s.agent_connection_id.clone())
            .or_else(|| record.default_agent_connection_id.clone());

        let agent = match explicit_agent_id {
            Some(aid) => match service::get_agent_connection(&self.db, aid).await {
                Ok(a) => Some(a),
                Err(_) => service::resolve_agent_by_id_or_name(&self.db, None)
                    .await
                    .ok(),
            },
            None => service::resolve_agent_by_id_or_name(&self.db, None)
                .await
                .ok(),
        };

        let project_id = bound_session
            .as_ref()
            .and_then(|s| s.project_id.clone())
            .or_else(|| record.default_project_id.clone());

        let working_dir = match project_id {
            Some(pid) => service::get_project(&self.db, pid)
                .await
                .ok()
                .map(|p| p.working_dir)
                .filter(|d| !d.trim().is_empty()),
            None => None,
        };

        Ok((agent, working_dir, bound_session))
    }

    async fn probe_active_config_options(
        &self,
        record: &MessagingConnectorRecord,
        chat_id: &str,
        thread_id: Option<&str>,
    ) -> Result<(AgentConnection, Vec<SessionConfigOption>, Option<Session>), String> {
        let (agent_opt, working_dir, bound_session) = self
            .resolve_active_agent_and_cwd(record, chat_id, thread_id)
            .await?;
        let Some(agent) = agent_opt else {
            return Err(
                "No ACP agent connection is configured. Add one in Helix Settings -> Agents or select one with /agent."
                    .to_string(),
            );
        };

        let acp_manager = self.acp_manager()?;
        let mut options = service::probe_agent_config_options(
            &self.db,
            &acp_manager,
            agent.id.clone(),
            working_dir,
        )
        .await?;

        let saved_defaults = parse_connector_default_config_options(&record.config_json);
        let session_overrides: HashMap<String, String> = match bound_session.as_ref() {
            Some(sess) => {
                service::get_session_config_overrides(&self.db, &acp_manager, &sess.id).await
            }
            None => HashMap::new(),
        };

        for opt in &mut options {
            if let Some(val) = session_overrides
                .get(&opt.id)
                .or_else(|| saved_defaults.get(&opt.id))
            {
                opt.current_value = val.clone();
            }
        }

        Ok((agent, options, bound_session))
    }

    fn build_config_choice_buttons(
        &self,
        connector_id: &str,
        opt: &SessionConfigOption,
        current_value: &str,
        thread_id: Option<String>,
    ) -> Vec<Vec<OutboundActionButton>> {
        let use_two_cols = opt
            .options
            .iter()
            .all(|c| c.name.chars().count() <= 20);
        let mut rows: Vec<Vec<OutboundActionButton>> = Vec::new();
        let mut current_row: Vec<OutboundActionButton> = Vec::new();

        for choice in &opt.options {
            let label = if choice.value == current_value {
                format!("✓ {}", choice.name)
            } else {
                choice.name.clone()
            };
            let token = self.register_callback_action(
                connector_id,
                ConnectorCallbackAction::SetConfigOption {
                    option_id: opt.id.clone(),
                    value: choice.value.clone(),
                    thread_id: thread_id.clone(),
                },
            );
            let btn = OutboundActionButton {
                label,
                callback_data: token,
            };
            if use_two_cols {
                current_row.push(btn);
                if current_row.len() >= 2 {
                    rows.push(std::mem::take(&mut current_row));
                }
            } else {
                rows.push(vec![btn]);
            }
        }
        if !current_row.is_empty() {
            rows.push(current_row);
        }
        rows
    }

    #[allow(clippy::too_many_arguments)]
    async fn apply_config_option_change(
        &self,
        record: &MessagingConnectorRecord,
        chat_id: &str,
        thread_id: Option<&str>,
        sender_id: &str,
        option_id: &str,
        option_name: &str,
        value: &str,
        value_label: &str,
        source: &str,
    ) -> Result<String, String> {
        let next_cfg =
            set_connector_default_config_option_in_config_json(&record.config_json, option_id, value)?;
        let _updated = update_connector_with_sink(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            UpdateMessagingConnectorInput {
                config_json: Some(next_cfg),
                ..Default::default()
            },
        )
        .await?;

        let mut applied_session_id: Option<String> = None;
        let mut session_apply_note = String::new();
        if let Some(binding) = get_thread_binding(&self.db, &record.id, chat_id, thread_id).await? {
            if let Ok(acp_manager) = self.acp_manager() {
                match service::set_session_config_option(
                    self.event_sink.clone(),
                    &self.db,
                    &acp_manager,
                    binding.session_id.clone(),
                    option_id.to_string(),
                    value.to_string(),
                )
                .await
                {
                    Ok(_) => {
                        applied_session_id = Some(binding.session_id.clone());
                        session_apply_note = format!(
                            "\nApplied immediately to bound session <code>{}</code>.",
                            short_id(&binding.session_id)
                        );
                    }
                    Err(err) => {
                        session_apply_note = format!(
                            "\nSaved as connector default (could not apply to bound session: {}).",
                            escape_telegram_html(&err)
                        );
                    }
                }
            }
        }

        let _ = record_connector_event(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            "config_option_updated",
            "info",
            &format!("Updated ACP config option '{}' to '{}'", option_id, value),
            json!({
                "optionId": option_id,
                "optionName": option_name,
                "value": value,
                "valueLabel": value_label,
                "appliedSessionId": applied_session_id,
                "senderId": sender_id,
                "chatId": chat_id,
                "threadId": thread_id,
                "source": source,
            }),
        )
        .await;

        let display = if value_label != value {
            format!(
                "<b>{}</b> (<code>{}</code>)",
                escape_telegram_html(value_label),
                escape_telegram_html(value)
            )
        } else {
            format!("<code>{}</code>", escape_telegram_html(value))
        };

        Ok(format!(
            "✅ Updated <b>{}</b> to {}.{}",
            escape_telegram_html(option_name),
            display,
            session_apply_note
        ))
    }

    async fn apply_agent_change(
        &self,
        record: &MessagingConnectorRecord,
        chat_id: &str,
        thread_id: Option<&str>,
        sender_id: &str,
        agent: &AgentConnection,
        source: &str,
    ) -> Result<String, String> {
        let cleared_cfg = clear_connector_default_config_options_in_config_json(&record.config_json)?;
        let _updated = update_connector_with_sink(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            UpdateMessagingConnectorInput {
                default_agent_connection_id: Some(Some(agent.id.clone())),
                config_json: Some(cleared_cfg),
                ..Default::default()
            },
        )
        .await?;

        let mut updated_session_id: Option<String> = None;
        let mut session_note = String::new();
        if let Some(binding) = get_thread_binding(&self.db, &record.id, chat_id, thread_id).await? {
            if let Ok(acp_manager) = self.acp_manager() {
                match service::update_session_agent(
                    &self.db,
                    &acp_manager,
                    binding.session_id.clone(),
                    Some(agent.id.clone()),
                )
                .await
                {
                    Ok(sess) => {
                        updated_session_id = Some(sess.id.clone());
                        self.emit_session_updated(&sess.id).await;
                        session_note = format!(
                            "\nUpdated bound session <b>{}</b> (<code>{}</code>) in-place.",
                            escape_telegram_html(&sess.title),
                            short_id(&sess.id)
                        );
                    }
                    Err(err) => {
                        session_note = format!(
                            "\nSaved as connector default (could not update bound session: {}).",
                            escape_telegram_html(&err)
                        );
                    }
                }
            }
        }

        let _ = record_connector_event(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            "agent_updated",
            "info",
            &format!("Switched ACP agent to '{}' ({})", agent.name, short_id(&agent.id)),
            json!({
                "agentConnectionId": agent.id,
                "agentName": agent.name,
                "clearedDefaultConfigOptions": true,
                "updatedSessionId": updated_session_id,
                "senderId": sender_id,
                "chatId": chat_id,
                "threadId": thread_id,
                "source": source,
            }),
        )
        .await;

        Ok(format!(
            "✅ Switched ACP agent to <b>{}</b> (<code>{}</code>).\nCleared previous saved config options.{}",
            escape_telegram_html(&agent.name),
            short_id(&agent.id),
            session_note
        ))
    }

    async fn apply_permission_policy_change(
        &self,
        record: &MessagingConnectorRecord,
        chat_id: &str,
        sender_id: &str,
        policy: &str,
        source: &str,
    ) -> Result<String, String> {
        let normalized = normalize_permission_policy(policy)?;
        let _updated = update_connector_with_sink(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            UpdateMessagingConnectorInput {
                permission_policy: Some(normalized.clone()),
                ..Default::default()
            },
        )
        .await?;

        let _ = record_connector_event(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            "permission_policy_updated",
            "info",
            &format!("Updated permission policy to '{}'", normalized),
            json!({
                "permissionPolicy": normalized,
                "senderId": sender_id,
                "chatId": chat_id,
                "source": source,
            }),
        )
        .await;

        Ok(format!(
            "✅ Permission policy set to <code>{}</code>.",
            escape_telegram_html(&normalized)
        ))
    }

    async fn apply_mode_change(
        &self,
        record: &MessagingConnectorRecord,
        chat_id: &str,
        sender_id: &str,
        mode: &str,
        source: &str,
    ) -> Result<String, String> {
        let canonical = normalize_connector_mode(mode)?;
        let next_cfg = set_connector_mode_in_config_json(&record.config_json, &canonical)?;
        let _updated = update_connector_with_sink(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            UpdateMessagingConnectorInput {
                config_json: Some(next_cfg),
                ..Default::default()
            },
        )
        .await?;

        let _ = record_connector_event(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            "mode_updated",
            "info",
            &format!("Updated execution mode to '{}'", canonical),
            json!({
                "mode": canonical,
                "senderId": sender_id,
                "chatId": chat_id,
                "source": source,
            }),
        )
        .await;

        Ok(format!(
            "✅ Execution mode set to <code>{}</code>.\nYour current bound session was left unchanged — send <code>/new</code> to start a fresh session in this mode.",
            escape_telegram_html(&canonical)
        ))
    }

    async fn apply_project_change(
        &self,
        record: &MessagingConnectorRecord,
        chat_id: &str,
        thread_id: Option<&str>,
        sender_id: &str,
        project: Option<&Project>,
        source: &str,
    ) -> Result<String, String> {
        let project_id = project.map(|p| p.id.clone());
        let updated = update_connector_with_sink(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            UpdateMessagingConnectorInput {
                default_project_id: Some(project_id.clone()),
                ..Default::default()
            },
        )
        .await?;

        let summary = match project {
            Some(p) => format!("Updated default project to '{}' ({})", p.name, short_id(&p.id)),
            None => "Cleared default project".to_string(),
        };
        let _ = record_connector_event(
            &self.db,
            self.event_sink.as_ref(),
            &record.id,
            "project_updated",
            "info",
            &summary,
            json!({
                "defaultProjectId": project_id,
                "projectName": project.map(|p| p.name.as_str()),
                "senderId": sender_id,
                "chatId": chat_id,
                "source": source,
            }),
        )
        .await;

        if effective_connector_mode_slug(&updated, thread_id) == CONNECTOR_MODE_CAPTAIN {
            let captain = self
                .resolve_or_create_captain_session(&updated, chat_id, thread_id, project_id)
                .await?;
            let confirmation = match project {
                Some(p) => format!(
                    "✅ Default project set to <b>{}</b> (<code>{}</code>).\nBound to Captain <b>{}</b> (<code>{}</code>).",
                    escape_telegram_html(&p.name),
                    short_id(&p.id),
                    escape_telegram_html(&captain.title),
                    short_id(&captain.id)
                ),
                None => format!(
                    "✅ Default project cleared (<code>none</code> — Workspace scope).\nBound to Captain <b>{}</b> (<code>{}</code>).",
                    escape_telegram_html(&captain.title),
                    short_id(&captain.id)
                ),
            };
            return Ok(confirmation);
        }

        let confirmation = match project {
            Some(p) => format!(
                "✅ Default project set to <b>{}</b> (<code>{}</code>).\nYour current bound session was left unchanged — send <code>/new</code> to start a fresh session in this project.",
                escape_telegram_html(&p.name),
                short_id(&p.id)
            ),
            None => "✅ Default project cleared (<code>none</code>).\nYour current bound session was left unchanged — send <code>/new</code> to start a fresh session.".to_string(),
        };
        Ok(confirmation)
    }

    async fn handle_model_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let (agent, options, _) = match self
            .probe_active_config_options(
                record,
                &msg.external_chat_id,
                msg.external_thread_id.as_deref(),
            )
            .await
        {
            Ok(res) => res,
            Err(err) => {
                let _ = self
                    .send_reply(
                        connector,
                        msg,
                        format!("<b>Could not load models:</b> {}", escape_telegram_html(&err)),
                        vec![],
                    )
                    .await;
                return Ok(());
            }
        };

        let Some(model_opt) = find_model_config_option(&options) else {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    format!(
                        "Agent <b>{}</b> does not expose a configurable model option.",
                        escape_telegram_html(&agent.name)
                    ),
                    vec![],
                )
                .await;
            return Ok(());
        };

        let trimmed = args.trim();
        if trimmed.is_empty() {
            let buttons = self.build_config_choice_buttons(
                &record.id,
                model_opt,
                &model_opt.current_value,
                msg.external_thread_id.clone(),
            );
            let current_display = config_option_current_label(model_opt);
            let text = if buttons.is_empty() {
                format!(
                    "<b>ACP Model</b> (Agent: <b>{}</b>)\nCurrent: <code>{}</code>\nUse <code>/model &lt;value&gt;</code> to set a model.",
                    escape_telegram_html(&agent.name),
                    escape_telegram_html(&current_display)
                )
            } else {
                format!(
                    "<b>Select ACP Model</b> (Agent: <b>{}</b>)\nCurrent: <code>{}</code>",
                    escape_telegram_html(&agent.name),
                    escape_telegram_html(&current_display)
                )
            };
            let _ = self.send_reply(connector, msg, text, buttons).await;
            return Ok(());
        }

        match resolve_config_option_choice(model_opt, trimmed) {
            Ok((canonical, label)) => {
                let confirmation = self
                    .apply_config_option_change(
                        record,
                        &msg.external_chat_id,
                        msg.external_thread_id.as_deref(),
                        &msg.sender_id,
                        &model_opt.id,
                        &model_opt.name,
                        &canonical,
                        &label,
                        "command",
                    )
                    .await?;
                let _ = self.send_reply(connector, msg, confirmation, vec![]).await;
            }
            Err(err) => {
                let buttons = self.build_config_choice_buttons(
                    &record.id,
                    model_opt,
                    &model_opt.current_value,
                    msg.external_thread_id.clone(),
                );
                let _ = self
                    .send_reply(connector, msg, escape_telegram_html(&err), buttons)
                    .await;
            }
        }
        Ok(())
    }

    async fn handle_agent_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let agents = service::list_agent_connections(&self.db).await?;
        if agents.is_empty() {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    "No ACP agents are configured in Helix yet. Add one in Settings &rarr; Agents."
                        .to_string(),
                    vec![],
                )
                .await;
            return Ok(());
        }

        let (active_agent, _, _) = self
            .resolve_active_agent_and_cwd(
                record,
                &msg.external_chat_id,
                msg.external_thread_id.as_deref(),
            )
            .await?;
        let current_agent_id = active_agent.as_ref().map(|a| a.id.as_str());

        let build_agent_buttons = || -> Vec<Vec<OutboundActionButton>> {
            agents
                .iter()
                .map(|a| {
                    let is_current = current_agent_id == Some(a.id.as_str());
                    let label = if is_current {
                        format!("✓ {}", a.name)
                    } else {
                        a.name.clone()
                    };
                    let token = self.register_callback_action(
                        &record.id,
                        ConnectorCallbackAction::SetAgent {
                            agent_connection_id: a.id.clone(),
                            thread_id: msg.external_thread_id.clone(),
                        },
                    );
                    vec![OutboundActionButton {
                        label,
                        callback_data: token,
                    }]
                })
                .collect()
        };

        let trimmed = args.trim();
        if trimmed.is_empty() {
            let current_label = active_agent
                .as_ref()
                .map(|a| format!("<b>{}</b> (<code>{}</code>)", escape_telegram_html(&a.name), short_id(&a.id)))
                .unwrap_or_else(|| "<i>none</i>".to_string());
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    format!(
                        "<b>Select ACP Agent</b>\nCurrent: {}",
                        current_label
                    ),
                    build_agent_buttons(),
                )
                .await;
            return Ok(());
        }

        let Some(matched) = find_agent_by_selector(&agents, trimmed) else {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    format!(
                        "No ACP agent matched <code>{}</code>. Pick one below:",
                        escape_telegram_html(trimmed)
                    ),
                    build_agent_buttons(),
                )
                .await;
            return Ok(());
        };

        let confirmation = self
            .apply_agent_change(
                record,
                &msg.external_chat_id,
                msg.external_thread_id.as_deref(),
                &msg.sender_id,
                matched,
                "command",
            )
            .await?;
        let _ = self.send_reply(connector, msg, confirmation, vec![]).await;
        Ok(())
    }

    async fn handle_config_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let (agent, options, _) = match self
            .probe_active_config_options(
                record,
                &msg.external_chat_id,
                msg.external_thread_id.as_deref(),
            )
            .await
        {
            Ok(res) => res,
            Err(err) => {
                let _ = self
                    .send_reply(
                        connector,
                        msg,
                        format!(
                            "<b>Could not load ACP config options:</b> {}",
                            escape_telegram_html(&err)
                        ),
                        vec![],
                    )
                    .await;
                return Ok(());
            }
        };

        let non_model: Vec<SessionConfigOption> = options
            .into_iter()
            .filter(|o| !is_model_config_option(o))
            .collect();

        if non_model.is_empty() {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    format!(
                        "Agent <b>{}</b> does not expose any non-model config options.",
                        escape_telegram_html(&agent.name)
                    ),
                    vec![],
                )
                .await;
            return Ok(());
        }

        let trimmed = args.trim();
        if trimmed.is_empty() {
            let mut lines = vec![format!(
                "<b>ACP Config Options</b> (Agent: <b>{}</b>)",
                escape_telegram_html(&agent.name)
            )];
            let mut buttons = Vec::new();
            for opt in &non_model {
                let current_label = config_option_current_label(opt);
                lines.push(format!(
                    "• <b>{}</b> (<code>{}</code>): <code>{}</code>",
                    escape_telegram_html(&opt.name),
                    escape_telegram_html(&opt.id),
                    escape_telegram_html(&current_label),
                ));
                let token = self.register_callback_action(
                    &record.id,
                    ConnectorCallbackAction::PickConfigOption {
                        option_id: opt.id.clone(),
                        thread_id: msg.external_thread_id.clone(),
                    },
                );
                buttons.push(vec![OutboundActionButton {
                    label: format!("{}: {}", opt.name, current_label),
                    callback_data: token,
                }]);
            }
            lines.push("\nSelect an option below or run <code>/config &lt;option&gt; &lt;value&gt;</code>.".to_string());
            let _ = self.send_reply(connector, msg, lines.join("\n"), buttons).await;
            return Ok(());
        }

        let (opt_selector, value_arg) = split_first_token(trimmed);
        let Some(opt) = find_config_option_by_selector(&non_model, opt_selector) else {
            let available = non_model
                .iter()
                .map(|o| format!("<code>{}</code>", escape_telegram_html(&o.id)))
                .collect::<Vec<_>>()
                .join(", ");
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    format!(
                        "No config option matched <code>{}</code>.\nAvailable options: {}",
                        escape_telegram_html(opt_selector),
                        available
                    ),
                    vec![],
                )
                .await;
            return Ok(());
        };

        if value_arg.is_empty() {
            let buttons = self.build_config_choice_buttons(
                &record.id,
                opt,
                &opt.current_value,
                msg.external_thread_id.clone(),
            );
            let current_label = config_option_current_label(opt);
            let text = format!(
                "<b>{}</b> (<code>{}</code>)\nCurrent: <code>{}</code>",
                escape_telegram_html(&opt.name),
                escape_telegram_html(&opt.id),
                escape_telegram_html(&current_label)
            );
            let _ = self.send_reply(connector, msg, text, buttons).await;
            return Ok(());
        }

        match resolve_config_option_choice(opt, value_arg) {
            Ok((canonical, label)) => {
                let confirmation = self
                    .apply_config_option_change(
                        record,
                        &msg.external_chat_id,
                        msg.external_thread_id.as_deref(),
                        &msg.sender_id,
                        &opt.id,
                        &opt.name,
                        &canonical,
                        &label,
                        "command",
                    )
                    .await?;
                let _ = self.send_reply(connector, msg, confirmation, vec![]).await;
            }
            Err(err) => {
                let buttons = self.build_config_choice_buttons(
                    &record.id,
                    opt,
                    &opt.current_value,
                    msg.external_thread_id.clone(),
                );
                let _ = self
                    .send_reply(connector, msg, escape_telegram_html(&err), buttons)
                    .await;
            }
        }
        Ok(())
    }

    async fn handle_thinking_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let (agent, options, _) = match self
            .probe_active_config_options(
                record,
                &msg.external_chat_id,
                msg.external_thread_id.as_deref(),
            )
            .await
        {
            Ok(res) => res,
            Err(err) => {
                let _ = self
                    .send_reply(
                        connector,
                        msg,
                        format!(
                            "<b>Could not load thinking options:</b> {}",
                            escape_telegram_html(&err)
                        ),
                        vec![],
                    )
                    .await;
                return Ok(());
            }
        };

        let Some(opt) = find_thinking_config_option(&options) else {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    format!(
                        "Agent <b>{}</b> does not expose a thinking/reasoning config option.",
                        escape_telegram_html(&agent.name)
                    ),
                    vec![],
                )
                .await;
            return Ok(());
        };

        let trimmed = args.trim();
        if trimmed.is_empty() {
            let buttons = self.build_config_choice_buttons(
                &record.id,
                opt,
                &opt.current_value,
                msg.external_thread_id.clone(),
            );
            let current_label = config_option_current_label(opt);
            let text = format!(
                "<b>Select {}</b> (Agent: <b>{}</b>)\nCurrent: <code>{}</code>",
                escape_telegram_html(&opt.name),
                escape_telegram_html(&agent.name),
                escape_telegram_html(&current_label)
            );
            let _ = self.send_reply(connector, msg, text, buttons).await;
            return Ok(());
        }

        match resolve_config_option_choice(opt, trimmed) {
            Ok((canonical, label)) => {
                let confirmation = self
                    .apply_config_option_change(
                        record,
                        &msg.external_chat_id,
                        msg.external_thread_id.as_deref(),
                        &msg.sender_id,
                        &opt.id,
                        &opt.name,
                        &canonical,
                        &label,
                        "command",
                    )
                    .await?;
                let _ = self.send_reply(connector, msg, confirmation, vec![]).await;
            }
            Err(err) => {
                let buttons = self.build_config_choice_buttons(
                    &record.id,
                    opt,
                    &opt.current_value,
                    msg.external_thread_id.clone(),
                );
                let _ = self
                    .send_reply(connector, msg, escape_telegram_html(&err), buttons)
                    .await;
            }
        }
        Ok(())
    }

    async fn handle_permissions_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let policies = [
            (PERMISSION_POLICY_INTERACTIVE, "Interactive"),
            (PERMISSION_POLICY_SAFE, "Safe"),
            (PERMISSION_POLICY_ALLOW_ALL, "Allow All"),
            (PERMISSION_POLICY_DENY_ALL, "Deny All"),
        ];

        let build_buttons = || -> Vec<Vec<OutboundActionButton>> {
            let mut rows = Vec::new();
            let mut row = Vec::new();
            for (policy_id, label) in policies {
                let btn_label = if record.permission_policy == policy_id {
                    format!("✓ {}", label)
                } else {
                    label.to_string()
                };
                let token = self.register_callback_action(
                    &record.id,
                    ConnectorCallbackAction::SetPermissionPolicy {
                        policy: policy_id.to_string(),
                    },
                );
                row.push(OutboundActionButton {
                    label: btn_label,
                    callback_data: token,
                });
                if row.len() == 2 {
                    rows.push(std::mem::take(&mut row));
                }
            }
            if !row.is_empty() {
                rows.push(row);
            }
            rows
        };

        let trimmed = args.trim();
        if trimmed.is_empty() {
            let text = format!(
                "<b>Tool Permission Policy</b>\nCurrent: <code>{}</code>",
                escape_telegram_html(&record.permission_policy)
            );
            let _ = self.send_reply(connector, msg, text, build_buttons()).await;
            return Ok(());
        }

        match self
            .apply_permission_policy_change(
                record,
                &msg.external_chat_id,
                &msg.sender_id,
                trimmed,
                "command",
            )
            .await
        {
            Ok(confirmation) => {
                let _ = self.send_reply(connector, msg, confirmation, vec![]).await;
            }
            Err(err) => {
                let _ = self
                    .send_reply(connector, msg, escape_telegram_html(&err), build_buttons())
                    .await;
            }
        }
        Ok(())
    }

    async fn handle_mode_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let current_mode =
            effective_connector_mode_slug(record, msg.external_thread_id.as_deref());
        let modes = [
            (CONNECTOR_MODE_CAPTAIN, "Captain"),
            (CONNECTOR_MODE_DIRECT, "Direct Session"),
            (CONNECTOR_MODE_TASK_QUEUE, "Task Queue"),
        ];

        let build_buttons = || -> Vec<Vec<OutboundActionButton>> {
            modes
                .iter()
                .map(|(mode_id, label)| {
                    let btn_label = if current_mode == *mode_id {
                        format!("✓ {}", label)
                    } else {
                        (*label).to_string()
                    };
                    let token = self.register_callback_action(
                        &record.id,
                        ConnectorCallbackAction::SetMode {
                            mode: (*mode_id).to_string(),
                        },
                    );
                    vec![OutboundActionButton {
                        label: btn_label,
                        callback_data: token,
                    }]
                })
                .collect()
        };

        let trimmed = args.trim();
        if trimmed.is_empty() {
            let text = format!(
                "<b>Execution Mode</b>\nCurrent: <code>{}</code>\n<i>Changing mode affects new sessions; send <code>/new</code> to start one.</i>",
                escape_telegram_html(current_mode)
            );
            let _ = self.send_reply(connector, msg, text, build_buttons()).await;
            return Ok(());
        }

        match self
            .apply_mode_change(
                record,
                &msg.external_chat_id,
                &msg.sender_id,
                trimmed,
                "command",
            )
            .await
        {
            Ok(confirmation) => {
                let _ = self.send_reply(connector, msg, confirmation, vec![]).await;
            }
            Err(err) => {
                let _ = self
                    .send_reply(connector, msg, escape_telegram_html(&err), build_buttons())
                    .await;
            }
        }
        Ok(())
    }

    async fn handle_project_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let projects = service::list_projects(&self.db).await?;

        let build_buttons = || -> Vec<Vec<OutboundActionButton>> {
            let mut rows: Vec<Vec<OutboundActionButton>> = projects
                .iter()
                .map(|p| {
                    let is_current = record.default_project_id.as_deref() == Some(p.id.as_str());
                    let label = if is_current {
                        format!("✓ {}", p.name)
                    } else {
                        p.name.clone()
                    };
                    let token = self.register_callback_action(
                        &record.id,
                        ConnectorCallbackAction::SetProject {
                            project_id: Some(p.id.clone()),
                            thread_id: msg.external_thread_id.clone(),
                        },
                    );
                    vec![OutboundActionButton {
                        label,
                        callback_data: token,
                    }]
                })
                .collect();

            let none_label = if record.default_project_id.is_none() {
                "✓ None (Workspace scope)".to_string()
            } else {
                "None (Workspace scope)".to_string()
            };
            let none_token = self.register_callback_action(
                &record.id,
                ConnectorCallbackAction::SetProject {
                    project_id: None,
                    thread_id: msg.external_thread_id.clone(),
                },
            );
            rows.push(vec![OutboundActionButton {
                label: none_label,
                callback_data: none_token,
            }]);
            rows
        };

        let trimmed = args.trim();
        if trimmed.is_empty() {
            let current_display = match record.default_project_id.as_deref() {
                Some(pid) => projects
                    .iter()
                    .find(|p| p.id == pid)
                    .map(|p| format!("<b>{}</b> (<code>{}</code>)", escape_telegram_html(&p.name), short_id(&p.id)))
                    .unwrap_or_else(|| format!("<code>{}</code>", short_id(pid))),
                None => "<i>none</i>".to_string(),
            };
            let is_captain =
                effective_connector_mode_slug(record, msg.external_thread_id.as_deref())
                    == CONNECTOR_MODE_CAPTAIN;
            let text = if is_captain {
                format!(
                    "<b>Default Project (Captain Scope)</b>\nCurrent: {}\n<i>Switching project rebinds this chat to that scope's Captain (or Workspace Captain for None).</i>",
                    current_display
                )
            } else {
                format!(
                    "<b>Default Project</b>\nCurrent: {}\n<i>Changing default project affects new sessions; send <code>/new</code> to start one.</i>",
                    current_display
                )
            };
            let _ = self.send_reply(connector, msg, text, build_buttons()).await;
            return Ok(());
        }

        if matches!(
            trimmed.to_ascii_lowercase().as_str(),
            "none" | "clear" | "unset"
        ) {
            let confirmation = self
                .apply_project_change(
                    record,
                    &msg.external_chat_id,
                    msg.external_thread_id.as_deref(),
                    &msg.sender_id,
                    None,
                    "command",
                )
                .await?;
            let _ = self.send_reply(connector, msg, confirmation, vec![]).await;
            return Ok(());
        }

        let Some(matched) = find_project_by_selector(&projects, trimmed) else {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    format!(
                        "No project matched <code>{}</code>. Pick one below or pass <code>none</code>:",
                        escape_telegram_html(trimmed)
                    ),
                    build_buttons(),
                )
                .await;
            return Ok(());
        };

        let confirmation = self
            .apply_project_change(
                record,
                &msg.external_chat_id,
                msg.external_thread_id.as_deref(),
                &msg.sender_id,
                Some(matched),
                "command",
            )
            .await?;
        let _ = self.send_reply(connector, msg, confirmation, vec![]).await;
        Ok(())
    }

    async fn handle_tasks_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
    ) -> Result<(), String> {
        let tasks = query_as::<_, QueuedTask>(
            "SELECT * FROM queued_tasks
             WHERE status IN (?, ?, ?, ?)
             ORDER BY
               CASE status
                 WHEN ? THEN 0
                 WHEN ? THEN 1
                 WHEN ? THEN 2
                 ELSE 3
               END,
               updated_at DESC
             LIMIT 15",
        )
        .bind(TASK_STATUS_QUEUED)
        .bind(TASK_STATUS_RUNNING)
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .bind(TASK_STATUS_FAILED)
        .bind(TASK_STATUS_RUNNING)
        .bind(TASK_STATUS_QUEUED)
        .bind(TASK_STATUS_NEEDS_REVIEW)
        .fetch_all(&self.db)
        .await
        .map_err(|e| e.to_string())?;

        if tasks.is_empty() {
            let _ = self
                .send_reply(
                    connector,
                    msg,
                    "No active or failed background tasks. Use <code>/task [project] &lt;prompt&gt;</code> to enqueue one."
                        .to_string(),
                    vec![],
                )
                .await;
            return Ok(());
        }

        let projects = service::list_projects(&self.db).await.unwrap_or_default();
        let project_names: HashMap<String, String> = projects
            .into_iter()
            .map(|p| (p.id, p.name))
            .collect();

        let mut lines = vec!["<b>Background Tasks</b>".to_string()];
        let mut buttons: Vec<Vec<OutboundActionButton>> = Vec::new();

        for task in &tasks {
            let proj_label = project_names
                .get(&task.project_id)
                .map(|n| format!(" ({})", escape_telegram_html(n)))
                .unwrap_or_default();
            let err_suffix = if task.status == TASK_STATUS_FAILED {
                task.error
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|e| format!("\n  <i>Error: {}</i>", escape_telegram_html(&summarize_title(e, 100))))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            lines.push(format!(
                "• [<code>{}</code>] <code>{}</code> — <b>{}</b>{}{}",
                escape_telegram_html(&task.status),
                short_id(&task.id),
                escape_telegram_html(&task.title),
                proj_label,
                err_suffix
            ));

            match task.status.as_str() {
                TASK_STATUS_QUEUED | TASK_STATUS_RUNNING | TASK_STATUS_NEEDS_REVIEW => {
                    let token = self.register_callback_action(
                        &record.id,
                        ConnectorCallbackAction::CancelTask {
                            task_id: task.id.clone(),
                        },
                    );
                    buttons.push(vec![OutboundActionButton {
                        label: format!("Cancel {} — {}", short_id(&task.id), summarize_title(&task.title, 24)),
                        callback_data: token,
                    }]);
                }
                TASK_STATUS_FAILED => {
                    let token = self.register_callback_action(
                        &record.id,
                        ConnectorCallbackAction::RetryTask {
                            task_id: task.id.clone(),
                        },
                    );
                    buttons.push(vec![OutboundActionButton {
                        label: format!("Retry {} — {}", short_id(&task.id), summarize_title(&task.title, 24)),
                        callback_data: token,
                    }]);
                }
                _ => {}
            }
        }

        let _ = self
            .send_reply(connector, msg, lines.join("\n"), buttons)
            .await;
        Ok(())
    }

    async fn handle_cancel_command(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        msg: &InboundMessage,
        args: &str,
    ) -> Result<(), String> {
        let selector = args.split_whitespace().next().unwrap_or("").trim();

        // If no ID specified, cancel the currently bound session's prompt.
        if selector.is_empty() {
            let binding = get_thread_binding(
                &self.db,
                &msg.connector_id,
                &msg.external_chat_id,
                msg.external_thread_id.as_deref(),
            )
            .await?;
            let Some(b) = binding else {
                let _ = self
                    .send_reply(
                        connector,
                        msg,
                        "No active session bound to this chat. Provide a task or session ID: <code>/cancel &lt;id&gt;</code>.".to_string(),
                        vec![],
                    )
                    .await;
                return Ok(());
            };
            let result_text = self.cancel_session_by_id(&b.session_id).await?;
            let _ = self.send_reply(connector, msg, result_text, vec![]).await;
            return Ok(());
        }

        let result_text = self.cancel_target_by_selector(selector).await?;
        let _ = self.send_reply(connector, msg, result_text, vec![]).await;
        Ok(())
    }

    async fn cancel_session_by_id(&self, session_id: &str) -> Result<String, String> {
        let acp = self.acp_manager()?;
        service::cancel_prompt_for_session(
            self.event_sink.clone(),
            Some(&self.db),
            &acp,
            session_id.to_string(),
        )
        .await?;
        Ok(format!(
            "Cancelled active prompt for session <code>{}</code>.",
            short_id(session_id)
        ))
    }

    async fn cancel_target_by_selector(&self, selector: &str) -> Result<String, String> {
        // First try matching a queued/running task.
        if let Some(task) = find_task_by_id_or_prefix(&self.db, selector).await? {
            if matches!(task.status.as_str(), TASK_STATUS_DONE | TASK_STATUS_CANCELLED) {
                return Ok(format!(
                    "Task <code>{}</code> is already <code>{}</code>.",
                    short_id(&task.id),
                    escape_telegram_html(&task.status)
                ));
            }
            let cancelled = if let Ok(acp) = self.acp_manager() {
                task_queue::cancel_queued_task_with_acp(
                    &self.db,
                    &acp,
                    self.event_sink.as_ref(),
                    &task.id,
                )
                .await?
            } else {
                task_queue::cancel_queued_task(&self.db, self.event_sink.as_ref(), &task.id)
                    .await?
            };
            return Ok(format!(
                "Cancelled task <b>{}</b> (<code>{}</code>).",
                escape_telegram_html(&cancelled.title),
                short_id(&cancelled.id)
            ));
        }

        // Otherwise try matching a session.
        if let Ok(session) = find_session_by_id_or_prefix(&self.db, selector).await? {
            return self.cancel_session_by_id(&session.id).await;
        }

        Ok(format!(
            "No task or session matched <code>{}</code>.",
            escape_telegram_html(selector)
        ))
    }

    /// Resolve or create the target session (or enqueue a direct task) for a non-command message.
    async fn route_chat_message(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
    ) -> Result<(), String> {
        // 1. Reply-to-message lookup via connector_message_links
        if let Some(ref reply_to_id) = msg.reply_to_message_id {
            if let Some(link) = find_message_link_by_external_id(
                &self.db,
                &record.id,
                &msg.external_chat_id,
                reply_to_id,
            )
            .await?
            {
                if let Some(ref sid) = link.session_id {
                    if let Ok(session) = service::get_session(&self.db, sid.clone()).await {
                        return self
                            .execute_interactive_turn(connector, record, msg, &session)
                            .await;
                    }
                }
            }
        }

        // 2. Existing thread / chat binding via connector_thread_bindings
        if let Some(binding) = get_thread_binding(
            &self.db,
            &record.id,
            &msg.external_chat_id,
            msg.external_thread_id.as_deref(),
        )
        .await?
        {
            if let Ok(session) = service::get_session(&self.db, binding.session_id.clone()).await {
                let is_captain_binding = binding.binding_kind.eq_ignore_ascii_case(BINDING_KIND_CAPTAIN)
                    || binding.binding_kind.eq_ignore_ascii_case("dispatcher");
                let is_captain_session = session
                    .session_kind
                    .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN);
                // Auto-migrate legacy pre-Captain "dispatcher" bindings that still point
                // to a `standard` session: fall through to step 3 so Captain mode rebinds
                // to the active Captain session for this scope.
                if !is_captain_binding || is_captain_session {
                    return self
                        .execute_interactive_turn(connector, record, msg, &session)
                        .await;
                }
            }
        }

        // 3. No existing binding (or bound session was deleted) — resolve execution mode from connector config
        match resolve_execution_mode(record, msg.external_thread_id.as_deref()) {
            ConnectorExecutionMode::DirectTaskQueue {
                project_id,
                use_worktree,
            } => {
                let projects = service::list_projects(&self.db).await?;
                if let Some(project) = projects.into_iter().find(|p| p.id == project_id) {
                    return self
                        .enqueue_connector_task(
                            connector,
                            record,
                            msg,
                            &project,
                            &msg.text,
                            use_worktree,
                        )
                        .await;
                }
                // Fallback to Workspace Captain if project was deleted
                let session = self
                    .resolve_or_create_captain_session(
                        record,
                        &msg.external_chat_id,
                        msg.external_thread_id.as_deref(),
                        None,
                    )
                    .await?;
                self.execute_interactive_turn(connector, record, msg, &session)
                    .await
            }
            ConnectorExecutionMode::DirectSession { project_id } => {
                let projects = service::list_projects(&self.db).await?;
                let proj_name = projects
                    .iter()
                    .find(|p| p.id == project_id)
                    .map(|p| p.name.clone());
                let title = match proj_name.as_deref() {
                    Some(name) => format!("Telegram — {}", name),
                    None => format!("Telegram — {}", record.name),
                };
                let session = service::create_session(
                    &self.db,
                    Some(project_id),
                    title,
                    record.default_agent_connection_id.clone(),
                )
                .await?;
                set_session_origin(&self.db, &session.id, &record.id, &record.platform).await?;
                upsert_thread_binding(
                    &self.db,
                    UpsertThreadBindingInput {
                        connector_id: record.id.clone(),
                        external_chat_id: msg.external_chat_id.clone(),
                        external_thread_id: msg.external_thread_id.clone(),
                        session_id: session.id.clone(),
                        binding_kind: Some(BINDING_KIND_SESSION.to_string()),
                    },
                )
                .await?;
                self.execute_interactive_turn(connector, record, msg, &session)
                    .await
            }
            ConnectorExecutionMode::Captain { project_id } => {
                let session = self
                    .resolve_or_create_captain_session(
                        record,
                        &msg.external_chat_id,
                        msg.external_thread_id.as_deref(),
                        project_id,
                    )
                    .await?;
                self.execute_interactive_turn(connector, record, msg, &session)
                    .await
            }
        }
    }

    async fn disambiguate_session_title(&self, base_title: &str) -> String {
        let existing_count: i64 = query_scalar("SELECT COUNT(*) FROM sessions WHERE title = ?")
            .bind(base_title)
            .fetch_one(&self.db)
            .await
            .unwrap_or(0);
        if existing_count > 0 {
            format!("{} ({})", base_title, chrono::Utc::now().format("%H:%M"))
        } else {
            base_title.to_string()
        }
    }

    async fn emit_session_updated(&self, session_id: &str) {
        if let Some(ref sink) = self.event_sink {
            if let Ok(Some(session)) =
                query_as::<_, Session>("SELECT * FROM sessions WHERE id = ? LIMIT 1")
                    .bind(session_id)
                    .fetch_optional(&self.db)
                    .await
            {
                if let Ok(val) = serde_json::to_value(&session) {
                    sink.emit("session-updated", val);
                }
            }
        }
    }

    async fn binding_kind_for_session(&self, session: &Session) -> &'static str {
        if session
            .session_kind
            .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN)
        {
            BINDING_KIND_CAPTAIN
        } else {
            BINDING_KIND_SESSION
        }
    }

    /// Reuse the most recently active Captain session for `project_id` scope
    /// (`None` => Workspace Captain, `Some(pid)` => Project-scoped Captain) if one
    /// exists, otherwise create a new Captain session, and bind this chat/topic to it.
    async fn resolve_or_create_captain_session(
        &self,
        record: &MessagingConnectorRecord,
        chat_id: &str,
        thread_id: Option<&str>,
        project_id: Option<String>,
    ) -> Result<Session, String> {
        let effective_project = match project_id {
            Some(pid) => match service::get_project(&self.db, pid).await {
                Ok(p) => Some(p),
                Err(_) => None,
            },
            None => None,
        };
        let effective_pid = effective_project.as_ref().map(|p| p.id.as_str());

        if let Some(existing) =
            crate::captain::find_latest_captain_session(&self.db, effective_pid).await?
        {
            upsert_thread_binding(
                &self.db,
                UpsertThreadBindingInput {
                    connector_id: record.id.clone(),
                    external_chat_id: chat_id.to_string(),
                    external_thread_id: thread_id.map(str::to_string),
                    session_id: existing.id.clone(),
                    binding_kind: Some(BINDING_KIND_CAPTAIN.to_string()),
                },
            )
            .await?;
            return Ok(existing);
        }

        self.create_captain_session(
            record,
            chat_id,
            thread_id,
            effective_project.map(|p| p.id),
            false,
        )
        .await
    }

    /// Always create a fresh Captain session for the given scope (`None` => Workspace Captain
    /// titled `"Captain"`, `Some(pid)` => Project Captain titled `"Captain — <Project>"`)
    /// and bind this chat/topic to it.
    async fn create_captain_session(
        &self,
        record: &MessagingConnectorRecord,
        chat_id: &str,
        thread_id: Option<&str>,
        project_id: Option<String>,
        disambiguate: bool,
    ) -> Result<Session, String> {
        let effective_project = match project_id {
            Some(pid) => match service::get_project(&self.db, pid).await {
                Ok(p) => Some(p),
                Err(_) => None,
            },
            None => None,
        };
        let base_title = match effective_project.as_ref() {
            Some(p) => format!("Captain — {}", p.name),
            None => "Captain".to_string(),
        };
        let title = if disambiguate {
            self.disambiguate_session_title(&base_title).await
        } else {
            base_title
        };
        let session = service::create_session_with_worker_and_kind(
            &self.db,
            effective_project.map(|p| p.id),
            title,
            record.default_agent_connection_id.clone(),
            None,
            Some(crate::models::SESSION_KIND_CAPTAIN.to_string()),
        )
        .await?;
        set_session_origin(&self.db, &session.id, &record.id, &record.platform).await?;
        upsert_thread_binding(
            &self.db,
            UpsertThreadBindingInput {
                connector_id: record.id.clone(),
                external_chat_id: chat_id.to_string(),
                external_thread_id: thread_id.map(str::to_string),
                session_id: session.id.clone(),
                binding_kind: Some(BINDING_KIND_CAPTAIN.to_string()),
            },
        )
        .await?;
        self.emit_session_updated(&session.id).await;
        Ok(session)
    }

    /// Download and transcribe any `voice` / `audio` attachments via local Parakeet STT,
    /// echoing `🎙️ "<transcript>"` in Telegram before dispatching.
    /// Returns `Ok(Some(effective_msg))` to continue routing, or `Ok(None)` if handled/aborted
    /// (e.g., Parakeet model not installed).
    async fn preprocess_voice_attachments(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: InboundMessage,
    ) -> Result<Option<InboundMessage>, String> {
        let voice_atts: Vec<InboundAttachment> = msg
            .attachments
            .iter()
            .filter(|a| a.kind == "voice" || a.kind == "audio")
            .cloned()
            .collect();
        if voice_atts.is_empty() {
            return Ok(Some(msg));
        }

        let acp_manager = self.acp_manager()?;
        let transcriber = self.resolve_voice_transcriber(&acp_manager);
        let mut transcripts: Vec<String> = Vec::new();

        for att in &voice_atts {
            let (file_path, raw_bytes) = match connector.download_file(&att.file_id).await {
                Ok(pair) => pair,
                Err(err) => {
                    let _ = self
                        .send_reply(
                            connector,
                            &msg,
                            format!(
                                "<b>Voice download failed:</b> {}",
                                escape_telegram_html(&err)
                            ),
                            vec![],
                        )
                        .await;
                    let _ = record_connector_event(
                        &self.db,
                        self.event_sink.as_ref(),
                        &record.id,
                        "voice_failed",
                        "error",
                        &format!("Failed to download voice attachment: {}", err),
                        json!({ "fileId": att.file_id, "error": err }),
                    )
                    .await;
                    return Ok(None);
                }
            };

            let file_hint = att.file_name.as_deref().or(Some(file_path.as_str()));
            let pcm16 = match decode_audio_to_pcm16_16khz(
                &raw_bytes,
                att.mime_type.as_deref(),
                file_hint,
            )
            .await
            {
                Ok(pcm) => pcm,
                Err(err) => {
                    let _ = self
                        .send_reply(
                            connector,
                            &msg,
                            format!(
                                "<b>Could not decode voice message:</b> {}",
                                escape_telegram_html(&err)
                            ),
                            vec![],
                        )
                        .await;
                    let _ = record_connector_event(
                        &self.db,
                        self.event_sink.as_ref(),
                        &record.id,
                        "voice_failed",
                        "error",
                        &format!("Voice audio decode failed: {}", err),
                        json!({ "fileId": att.file_id, "error": err }),
                    )
                    .await;
                    return Ok(None);
                }
            };

            match transcriber
                .transcribe_pcm16(&pcm16, TARGET_SAMPLE_RATE_HZ)
                .await
            {
                Ok(text) => {
                    let cleaned = text.trim().to_string();
                    if !cleaned.is_empty() {
                        // Echo transcript in Telegram before dispatching!
                        let _ = self
                            .send_reply(
                                connector,
                                &msg,
                                format!("🎙️ \"{}\"", escape_telegram_html(&cleaned)),
                                vec![],
                            )
                            .await;
                        let _ = record_connector_event(
                            &self.db,
                            self.event_sink.as_ref(),
                            &record.id,
                            "voice_transcribed",
                            "info",
                            &format!("Transcribed voice message ({} chars)", cleaned.chars().count()),
                            json!({
                                "fileId": att.file_id,
                                "chatId": msg.external_chat_id,
                                "chars": cleaned.chars().count(),
                            }),
                        )
                        .await;
                        transcripts.push(cleaned);
                    }
                }
                Err(VoiceTranscribeError::NotInstalled) => {
                    let _ = self
                        .send_reply(
                            connector,
                            &msg,
                            "Voice transcription requires the local Parakeet model. Open <b>Helix Settings &rarr; Voice</b> to download it, then resend your voice note.".to_string(),
                            vec![],
                        )
                        .await;
                    let _ = record_connector_event(
                        &self.db,
                        self.event_sink.as_ref(),
                        &record.id,
                        "voice_unavailable",
                        "warn",
                        "Voice message received while Parakeet STT model is not installed",
                        json!({ "reason": "not_installed", "chatId": msg.external_chat_id }),
                    )
                    .await;
                    return Ok(None);
                }
                Err(VoiceTranscribeError::UnsupportedPlatform(reason)) => {
                    let _ = self
                        .send_reply(
                            connector,
                            &msg,
                            format!(
                                "Local voice transcription is not supported on this platform ({}). Check <b>Helix Settings &rarr; Voice</b> for details.",
                                escape_telegram_html(&reason)
                            ),
                            vec![],
                        )
                        .await;
                    let _ = record_connector_event(
                        &self.db,
                        self.event_sink.as_ref(),
                        &record.id,
                        "voice_unavailable",
                        "warn",
                        &format!("Voice transcription unsupported on platform: {}", reason),
                        json!({ "reason": "unsupported_platform", "error": reason }),
                    )
                    .await;
                    return Ok(None);
                }
                Err(VoiceTranscribeError::Failed(err)) => {
                    let _ = self
                        .send_reply(
                            connector,
                            &msg,
                            format!(
                                "<b>Voice transcription failed:</b> {}",
                                escape_telegram_html(&err)
                            ),
                            vec![],
                        )
                        .await;
                    let _ = record_connector_event(
                        &self.db,
                        self.event_sink.as_ref(),
                        &record.id,
                        "voice_failed",
                        "error",
                        &format!("Voice transcription failed: {}", err),
                        json!({ "fileId": att.file_id, "error": err }),
                    )
                    .await;
                    return Ok(None);
                }
            }
        }

        if transcripts.is_empty() && msg.text.trim().is_empty() {
            let _ = self
                .send_reply(
                    connector,
                    &msg,
                    "<i>No speech detected in voice message.</i>".to_string(),
                    vec![],
                )
                .await;
            return Ok(None);
        }

        let mut updated = msg;
        let combined_transcript = transcripts.join("\n");
        if !combined_transcript.is_empty() {
            if updated.text.trim().is_empty() {
                updated.text = combined_transcript;
            } else {
                updated.text = format!("{}\n\n{}", updated.text.trim(), combined_transcript);
            }
        }
        updated
            .attachments
            .retain(|a| a.kind != "voice" && a.kind != "audio");
        Ok(Some(updated))
    }

    /// Download non-voice attachments (`photo`, `document`, etc.) via `getFile` and persist
    /// them through [`attachments::save_attachment`] so they attach to the routed prompt.
    async fn ingest_media_attachments(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        acp_manager: &Arc<AcpSessionManager>,
        session_id: &str,
        inbound_atts: &[InboundAttachment],
    ) -> Result<Vec<PromptAttachment>, String> {
        let mut out = Vec::new();
        for att in inbound_atts {
            if att.kind == "voice" || att.kind == "audio" {
                continue;
            }
            let (file_path, bytes) = connector.download_file(&att.file_id).await?;
            let inferred_name = att.file_name.clone().or_else(|| {
                std::path::Path::new(&file_path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(String::from)
            });
            let mime_type = infer_attachment_mime_type(
                att.mime_type.as_deref(),
                inferred_name.as_deref().or(Some(file_path.as_str())),
                &att.kind,
            );
            let kind_override = if att.kind == "photo" {
                Some("image")
            } else {
                None
            };

            let saved = attachments::save_attachment(
                &self.db,
                &acp_manager.attachment_store,
                Some(session_id),
                None,
                &bytes,
                &mime_type,
                inferred_name.as_deref(),
                kind_override,
            )
            .await?;

            let _ = record_connector_event(
                &self.db,
                self.event_sink.as_ref(),
                &record.id,
                "attachment_ingested",
                "info",
                &format!(
                    "Saved {} attachment '{}' ({} bytes)",
                    saved.kind,
                    saved.name.as_deref().unwrap_or(&att.file_id),
                    saved.size
                ),
                json!({
                    "sessionId": session_id,
                    "attachmentId": saved.id,
                    "kind": saved.kind,
                    "mimeType": saved.mime_type,
                    "size": saved.size,
                }),
            )
            .await;

            out.push(PromptAttachment {
                id: Some(saved.id),
                kind: saved.kind,
                data: String::new(),
                mime_type: saved.mime_type,
                name: saved.name,
                size: Some(saved.size as u64),
                has_thumbnail: Some(saved.thumb_rel_path.is_some()),
            });
        }
        Ok(out)
    }

    async fn execute_interactive_turn(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        record: &MessagingConnectorRecord,
        msg: &InboundMessage,
        session: &Session,
    ) -> Result<(), String> {
        let is_captain = session
            .session_kind
            .eq_ignore_ascii_case(crate::models::SESSION_KIND_CAPTAIN);

        // Record inbound message link
        let _ = create_message_link(
            &self.db,
            CreateMessageLinkInput {
                connector_id: record.id.clone(),
                session_id: Some(session.id.clone()),
                message_id: None,
                external_chat_id: msg.external_chat_id.clone(),
                external_message_id: msg.external_message_id.clone(),
                direction: MESSAGE_DIRECTION_INBOUND.to_string(),
            },
        )
        .await;

        // 1. Immediate acknowledgement (suppressed for Captain sessions to keep Telegram
        // quiet & high-signal; Captain uses native typing indicators while working).
        let ack_msg_id = if is_captain {
            None
        } else {
            let ack_text = format!(
                "<i>Working on it in {}...</i>",
                escape_telegram_html(&session.title)
            );
            let sent_id = self.send_reply(connector, msg, ack_text, vec![]).await.ok();
            if let Some(ref ext_id) = sent_id {
                let _ = create_message_link(
                    &self.db,
                    CreateMessageLinkInput {
                        connector_id: record.id.clone(),
                        session_id: Some(session.id.clone()),
                        message_id: None,
                        external_chat_id: msg.external_chat_id.clone(),
                        external_message_id: ext_id.clone(),
                        direction: MESSAGE_DIRECTION_OUTBOUND.to_string(),
                    },
                )
                .await;
            }
            sent_id
        };

        // 2. Background typing indicator loop
        let (stop_typing_tx, mut stop_typing_rx) = watch::channel(false);
        let typing_connector = Arc::clone(connector);
        let typing_chat_id = msg.external_chat_id.clone();
        let typing_thread_id = msg.external_thread_id.clone();
        let typing_interval = Duration::from_millis(self.typing_interval_ms);
        let typing_handle = tokio::spawn(async move {
            loop {
                let _ = typing_connector
                    .send_typing(&typing_chat_id, typing_thread_id.as_deref())
                    .await;
                tokio::select! {
                    _ = tokio::time::sleep(typing_interval) => {
                        if *stop_typing_rx.borrow() {
                            break;
                        }
                    }
                    _ = stop_typing_rx.changed() => {
                        if *stop_typing_rx.borrow() {
                            break;
                        }
                    }
                }
            }
        });

        // 3. Throttled milestone updater task (disabled for Captain sessions)
        let (milestone_tx, mut milestone_rx) = mpsc::unbounded_channel::<String>();
        let (stop_milestone_tx, mut stop_milestone_rx) = watch::channel(false);
        let milestone_handle = if is_captain {
            drop(milestone_rx);
            None
        } else {
            let milestone_connector = Arc::clone(connector);
            let milestone_chat_id = msg.external_chat_id.clone();
            let milestone_ack_id = ack_msg_id.clone();
            let milestone_session_title = session.title.clone();
            let throttle = Duration::from_millis(self.milestone_throttle_ms);
            Some(tokio::spawn(async move {
                let mut last_edit: Option<Instant> = None;
                loop {
                    let status_line = tokio::select! {
                        biased;
                        _ = stop_milestone_rx.changed() => {
                            if *stop_milestone_rx.borrow() {
                                break;
                            }
                            continue;
                        }
                        maybe_line = milestone_rx.recv() => {
                            match maybe_line {
                                Some(line) => line,
                                None => break,
                            }
                        }
                    };
                    let should_emit = last_edit
                        .map(|t| t.elapsed() >= throttle)
                        .unwrap_or(true);
                    if should_emit {
                        if let Some(mid) = &milestone_ack_id {
                            let html = format!(
                                "<i>{}</i>\n{}",
                                escape_telegram_html(&milestone_session_title),
                                escape_telegram_html(&status_line)
                            );
                            let _ = milestone_connector
                                .edit_message(&milestone_chat_id, mid, &html, None)
                                .await;
                            last_edit = Some(Instant::now());
                        }
                    }
                }
            }))
        };

        // 4. Ingest photo/document attachments via AttachmentStore & execute the prompt
        let acp_manager = self.acp_manager()?;
        let prompt_attachments = if msg
            .attachments
            .iter()
            .any(|a| a.kind != "voice" && a.kind != "audio")
        {
            match self
                .ingest_media_attachments(
                    connector,
                    record,
                    &acp_manager,
                    &session.id,
                    &msg.attachments,
                )
                .await
            {
                Ok(atts) if !atts.is_empty() => Some(atts),
                Ok(_) => None,
                Err(err) => {
                    let _ = stop_typing_tx.send(true);
                    let _ = stop_milestone_tx.send(true);
                    let _ = typing_handle.await;
                    drop(milestone_tx);
                    if let Some(h) = milestone_handle {
                        let _ = h.await;
                    }
                    let err_html = format!(
                        "<b>Attachment download failed:</b> {}",
                        escape_telegram_html(&err)
                    );
                    if let Some(ref mid) = ack_msg_id {
                        let _ = connector
                            .edit_message(&msg.external_chat_id, mid, &err_html, None)
                            .await;
                    } else {
                        let _ = self.send_reply(connector, msg, err_html, vec![]).await;
                    }
                    return Ok(());
                }
            }
        } else {
            None
        };

        let effective_prompt = if msg.text.trim().is_empty() {
            if let Some(ref atts) = prompt_attachments {
                if atts.iter().all(|a| a.kind == "image") {
                    "Please inspect the attached image(s).".to_string()
                } else {
                    "Please inspect the attached file(s).".to_string()
                }
            } else {
                String::new()
            }
        } else {
            msg.text.clone()
        };

        let before_rowid: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(rowid), 0) FROM messages WHERE session_id = ?",
        )
        .bind(&session.id)
        .fetch_one(&self.db)
        .await
        .unwrap_or(0);

        acp_manager
            .connector_manager
            .mark_connector_turn_active(&session.id)
            .await;

        let exec_result = self
            .executor
            .execute_prompt(
                &self.db,
                &acp_manager,
                self.event_sink.clone(),
                &session.id,
                &effective_prompt,
                prompt_attachments,
                milestone_tx,
            )
            .await;

        // 5. Stop typing & milestone tasks cleanly
        let _ = stop_typing_tx.send(true);
        let _ = stop_milestone_tx.send(true);
        let _ = typing_handle.await;
        if let Some(h) = milestone_handle {
            let _ = h.await;
        }

        // 6. Deliver completion or error summary
        match exec_result {
            Ok(outcome) => {
                if is_captain {
                    // Deliver curated Captain messages (`captain_post_message` / `captain_ask_user`)
                    // produced during this turn, attaching interactive inline keyboard buttons for
                    // `captain_ask_user` options.
                    let curated_msgs: Vec<crate::models::Message> = sqlx::query_as(
                        "SELECT * FROM messages
                         WHERE session_id = ? AND rowid > ? AND visibility = 'visible' AND role IN ('assistant', 'tool')
                         ORDER BY created_at ASC, rowid ASC",
                    )
                    .bind(&session.id)
                    .bind(before_rowid)
                    .fetch_all(&self.db)
                    .await
                    .unwrap_or_default();

                    let mut sent_any_curated = false;
                    for m in &curated_msgs {
                        if let Some(formatted) =
                            crate::captain::format_captain_message_for_connector_with_options(m)
                        {
                            let html = markdown_to_telegram_html(formatted.markdown.trim());
                            let buttons = build_captain_ask_user_buttons(
                                &self.callback_tokens,
                                &record.id,
                                &session.id,
                                Some(&m.id),
                                &html,
                                msg.external_thread_id.as_deref(),
                                &formatted.options,
                            );
                            if let Ok(ext_id) = self.send_reply(connector, msg, html, buttons).await
                            {
                                let _ = create_message_link(
                                    &self.db,
                                    CreateMessageLinkInput {
                                        connector_id: record.id.clone(),
                                        session_id: Some(session.id.clone()),
                                        message_id: Some(m.id.clone()),
                                        external_chat_id: msg.external_chat_id.clone(),
                                        external_message_id: ext_id,
                                        direction: MESSAGE_DIRECTION_OUTBOUND.to_string(),
                                    },
                                )
                                .await;
                            }
                            sent_any_curated = true;
                        }
                    }

                    // Fallback for non-DB mock executors in tests that return response_text directly.
                    // If both curated DB messages and response_text are empty, stay silent.
                    if !sent_any_curated {
                        let raw = outcome.response_text.trim();
                        if !raw.is_empty() {
                            let html = markdown_to_telegram_html(raw);
                            if let Ok(ext_id) =
                                self.send_reply(connector, msg, html, vec![]).await
                            {
                                let _ = create_message_link(
                                    &self.db,
                                    CreateMessageLinkInput {
                                        connector_id: record.id.clone(),
                                        session_id: Some(session.id.clone()),
                                        message_id: outcome.message_id,
                                        external_chat_id: msg.external_chat_id.clone(),
                                        external_message_id: ext_id,
                                        direction: MESSAGE_DIRECTION_OUTBOUND.to_string(),
                                    },
                                )
                                .await;
                            }
                        }
                    }
                } else {
                    let raw = outcome.response_text.trim();
                    let html = if raw.is_empty() {
                        "<i>Completed with no text output.</i>".to_string()
                    } else {
                        markdown_to_telegram_html(raw)
                    };

                    let final_ext_id = if html.chars().count() <= TELEGRAM_MAX_MESSAGE_LEN {
                        if let Some(ref mid) = ack_msg_id {
                            if connector
                                .edit_message(&msg.external_chat_id, mid, &html, None)
                                .await
                                .is_ok()
                            {
                                Some(mid.clone())
                            } else {
                                self.send_reply(connector, msg, html, vec![]).await.ok()
                            }
                        } else {
                            self.send_reply(connector, msg, html, vec![]).await.ok()
                        }
                    } else {
                        if let Some(ref mid) = ack_msg_id {
                            let _ = connector
                                .edit_message(
                                    &msg.external_chat_id,
                                    mid,
                                    &format!(
                                        "<i>Completed in {} — see response below.</i>",
                                        escape_telegram_html(&session.title)
                                    ),
                                    None,
                                )
                                .await;
                        }
                        self.send_reply(connector, msg, html, vec![]).await.ok()
                    };

                    if let Some(ext_id) = final_ext_id {
                        let _ = create_message_link(
                            &self.db,
                            CreateMessageLinkInput {
                                connector_id: record.id.clone(),
                                session_id: Some(session.id.clone()),
                                message_id: outcome.message_id,
                                external_chat_id: msg.external_chat_id.clone(),
                                external_message_id: ext_id,
                                direction: MESSAGE_DIRECTION_OUTBOUND.to_string(),
                            },
                        )
                        .await;
                    }
                }

                acp_manager
                    .connector_manager
                    .unmark_connector_turn_active(&session.id)
                    .await;

                let _ = record_connector_event(
                    &self.db,
                    self.event_sink.as_ref(),
                    &record.id,
                    "turn_completed",
                    "info",
                    &format!("Completed turn in session '{}'", session.title),
                    json!({
                        "sessionId": session.id,
                        "chatId": msg.external_chat_id,
                    }),
                )
                .await;
            }
            Err(err) => {
                acp_manager
                    .connector_manager
                    .unmark_connector_turn_active(&session.id)
                    .await;
                let err_html = format!("<b>Error:</b> {}", escape_telegram_html(&err));
                if let Some(ref mid) = ack_msg_id {
                    if connector
                        .edit_message(&msg.external_chat_id, mid, &err_html, None)
                        .await
                        .is_err()
                    {
                        let _ = self.send_reply(connector, msg, err_html, vec![]).await;
                    }
                } else {
                    let _ = self.send_reply(connector, msg, err_html, vec![]).await;
                }

                let _ = record_connector_event(
                    &self.db,
                    self.event_sink.as_ref(),
                    &record.id,
                    "turn_failed",
                    "error",
                    &format!("Turn failed in session '{}': {}", session.title, err),
                    json!({
                        "sessionId": session.id,
                        "chatId": msg.external_chat_id,
                        "error": err,
                    }),
                )
                .await;
            }
        }

        Ok(())
    }
}

#[async_trait]
impl InboundHandler for ConnectorRouter {
    async fn handle_message(
        &self,
        connector: Arc<dyn MessagingConnector>,
        msg: InboundMessage,
    ) -> Result<(), String> {
        let record = get_connector(&self.db, &msg.connector_id).await?;
        let parsed_cmd = parse_slash_command(&msg.text);

        // 1. `/pair <code>` is always allowed (even for unpaired senders).
        if let Some(("pair", args)) = parsed_cmd {
            return self.handle_pair_command(&connector, &msg, args).await;
        }

        // 2. Pairing / allowlist gate for all other messages and commands.
        if !is_sender_allowed(&self.db, &record.id, &msg.sender_id).await? {
            let preview: String = msg.text.chars().take(120).collect();
            let _ = record_connector_event(
                &self.db,
                self.event_sink.as_ref(),
                &record.id,
                "unauthorized_sender",
                "warn",
                &format!("Rejected message from unpaired sender '{}'", msg.sender_id),
                json!({
                    "senderId": msg.sender_id,
                    "senderUsername": msg.sender_username,
                    "chatId": msg.external_chat_id,
                    "threadId": msg.external_thread_id,
                    "preview": preview,
                }),
            )
            .await;

            let _ = self
                .send_reply(
                    &connector,
                    &msg,
                    "Access denied. Your account is not paired with Helix.\nGenerate a pairing code in Helix Settings &rarr; Connectors and send <code>/pair &lt;code&gt;</code>.".to_string(),
                    vec![],
                )
                .await;
            return Ok(());
        }

        let _ = touch_allowed_sender(&self.db, &record.id, &msg.sender_id).await;

        // 2.5. Intercept `/cancel` or `/skip` when the user is replying to a workflow gate
        // `Request Changes` steering-note prompt.
        if let Some((cmd, args)) = parsed_cmd {
            if let Ok(acp_manager) = self.acp_manager() {
                if let Some(pending) = acp_manager
                    .connector_manager
                    .peek_pending_workflow_gate_note(
                        &msg.connector_id,
                        &msg.external_chat_id,
                        &msg.sender_id,
                    )
                    .await
                {
                    if matches_pending_note_thread(
                        pending.external_thread_id.as_deref(),
                        msg.external_thread_id.as_deref(),
                    ) {
                        if cmd == "cancel" && args.trim().is_empty() {
                            let _ = acp_manager
                                .connector_manager
                                .take_pending_workflow_gate_note(
                                    &msg.connector_id,
                                    &msg.external_chat_id,
                                    &msg.sender_id,
                                )
                                .await;
                            let _ = self
                                .send_reply(
                                    &connector,
                                    &msg,
                                    "Cancelled steering note input. The approval gate is still waiting for your decision.".to_string(),
                                    vec![],
                                )
                                .await;
                            return Ok(());
                        }
                        if cmd == "skip" {
                            if let Some(taken) = acp_manager
                                .connector_manager
                                .take_pending_workflow_gate_note(
                                    &msg.connector_id,
                                    &msg.external_chat_id,
                                    &msg.sender_id,
                                )
                                .await
                            {
                                return self
                                    .complete_pending_workflow_gate_note(
                                        &connector,
                                        &msg,
                                        taken,
                                        None,
                                    )
                                    .await;
                            }
                        }
                    }
                }
            }
        }

        // 3. Slash command dispatch
        if let Some((cmd, args)) = parsed_cmd {
            return match cmd {
                "help" | "start" => self.handle_help_command(&connector, &record, &msg).await,
                "projects" => self.handle_projects_command(&connector, &record, &msg).await,
                "project" => {
                    self.handle_project_command(&connector, &record, &msg, args)
                        .await
                }
                "sessions" => self.handle_sessions_command(&connector, &msg, args).await,
                "switch" | "attach" => self.handle_switch_command(&connector, &msg, args).await,
                "new" => self.handle_new_command(&connector, &record, &msg, args).await,
                "clear" | "reset" => self.handle_clear_command(&connector, &record, &msg).await,
                "task" => self.handle_task_command(&connector, &record, &msg, args).await,
                "tasks" => self.handle_tasks_command(&connector, &record, &msg).await,
                "status" => self.handle_status_command(&connector, &record, &msg).await,
                "cancel" => self.handle_cancel_command(&connector, &msg, args).await,
                "model" => {
                    self.handle_model_command(&connector, &record, &msg, args)
                        .await
                }
                "agent" | "acp" => {
                    self.handle_agent_command(&connector, &record, &msg, args)
                        .await
                }
                "config" => {
                    self.handle_config_command(&connector, &record, &msg, args)
                        .await
                }
                "thinking" => {
                    self.handle_thinking_command(&connector, &record, &msg, args)
                        .await
                }
                "permissions" => {
                    self.handle_permissions_command(&connector, &record, &msg, args)
                        .await
                }
                "mode" => {
                    self.handle_mode_command(&connector, &record, &msg, args)
                        .await
                }
                other => {
                    let _ = self
                        .send_reply(
                            &connector,
                            &msg,
                            format!(
                                "Unknown command <code>/{}</code>. Send <code>/help</code> to see available commands.",
                                escape_telegram_html(other)
                            ),
                            vec![],
                        )
                        .await;
                    Ok(())
                }
            };
        }

        // 4. Local voice/audio STT preprocessing (decodes OGG/Opus -> 16kHz PCM16 -> Parakeet STT)
        let Some(effective_msg) = self
            .preprocess_voice_attachments(&connector, &record, msg)
            .await?
        else {
            return Ok(());
        };

        // 4.5. Pending workflow gate `Request Changes` steering-note capture
        if let Ok(acp_manager) = self.acp_manager() {
            if let Some(pending) = acp_manager
                .connector_manager
                .peek_pending_workflow_gate_note(
                    &effective_msg.connector_id,
                    &effective_msg.external_chat_id,
                    &effective_msg.sender_id,
                )
                .await
            {
                if matches_pending_note_thread(
                    pending.external_thread_id.as_deref(),
                    effective_msg.external_thread_id.as_deref(),
                ) {
                    let note_text = effective_msg.text.trim();
                    if note_text.is_empty() {
                        let _ = self
                            .send_reply(
                                &connector,
                                &effective_msg,
                                "Please reply with text feedback for the approval gate, send <code>/skip</code> to submit without a note, or <code>/cancel</code> to keep waiting.".to_string(),
                                vec![],
                            )
                            .await;
                        return Ok(());
                    }
                    if let Some(taken) = acp_manager
                        .connector_manager
                        .take_pending_workflow_gate_note(
                            &effective_msg.connector_id,
                            &effective_msg.external_chat_id,
                            &effective_msg.sender_id,
                        )
                        .await
                    {
                        return self
                            .complete_pending_workflow_gate_note(
                                &connector,
                                &effective_msg,
                                taken,
                                Some(note_text.to_string()),
                            )
                            .await;
                    }
                }
            }
        }

        // 5. Normal chat message routing (reply-to, Forum Topic binding, or Execution Mode)
        self.route_chat_message(&connector, &record, &effective_msg)
            .await
    }

    async fn handle_callback(
        &self,
        connector: Arc<dyn MessagingConnector>,
        callback: InboundCallbackAction,
    ) -> Result<(), String> {
        if !is_sender_allowed(&self.db, &callback.connector_id, &callback.sender_id).await? {
            let _ = record_connector_event(
                &self.db,
                self.event_sink.as_ref(),
                &callback.connector_id,
                "unauthorized_callback",
                "warn",
                &format!(
                    "Rejected callback from unpaired sender '{}'",
                    callback.sender_id
                ),
                json!({
                    "senderId": callback.sender_id,
                    "chatId": callback.external_chat_id,
                    "data": callback.data,
                }),
            )
            .await;
            let _ = connector
                .answer_callback(
                    &callback.callback_id,
                    Some("Unauthorized. Pair first with /pair <code>."),
                )
                .await;
            return Ok(());
        }

        let _ = touch_allowed_sender(&self.db, &callback.connector_id, &callback.sender_id).await;

        let data = callback.data.trim();
        if CallbackTokenStore::is_token(data) {
            let Some(action) = self.resolve_callback_action(&callback.connector_id, data) else {
                let _ = connector
                    .answer_callback(
                        &callback.callback_id,
                        Some("This menu has expired. Please run the command again."),
                    )
                    .await;
                return Ok(());
            };
            return self
                .handle_tokenized_callback(&connector, &callback, action)
                .await;
        }

        if let Some(rest) = data.strip_prefix("perm:") {
            let mut parts = rest.splitn(2, ':');
            let request_id = parts.next().unwrap_or("").trim();
            let action = parts.next().unwrap_or("").trim();
            if request_id.is_empty() || action.is_empty() {
                let _ = connector
                    .answer_callback(&callback.callback_id, Some("Invalid permission action"))
                    .await;
                return Ok(());
            }

            let (decision, toast, badge) = match action {
                "once" => ("allow_once", "Allowed once", "✅ <b>Allowed Once</b> (via Telegram)"),
                "always" => (
                    "allow_session",
                    "Allowed for session",
                    "✅ <b>Allowed Always (Session)</b> (via Telegram)",
                ),
                "deny" => ("deny", "Denied", "❌ <b>Denied</b> (via Telegram)"),
                _ => {
                    let _ = connector
                        .answer_callback(&callback.callback_id, Some("Unknown permission action"))
                        .await;
                    return Ok(());
                }
            };

            let acp_manager = self.acp_manager()?;
            // Remove tracked Telegram message first so `respond_permission`'s async sync hook
            // doesn't overwrite our "(via Telegram)" edit with "(resolved in Helix)".
            let tracked = acp_manager
                .connector_manager
                .take_pending_permission_message(request_id)
                .await;

            match activity::resolve_permission_action(
                &self.db,
                &acp_manager,
                self.event_sink.as_ref(),
                request_id,
                decision,
            )
            .await
            {
                Ok(()) => {
                    let _ = connector
                        .answer_callback(&callback.callback_id, Some(toast))
                        .await;
                    let updated_html = match tracked {
                        Some(ref info) => format!("{}\n\n{}", info.original_html, badge),
                        None => badge.to_string(),
                    };
                    if let Some(ref mid) = callback.external_message_id {
                        let _ = connector
                            .edit_message(
                                &callback.external_chat_id,
                                mid,
                                &updated_html,
                                Some(vec![]),
                            )
                            .await;
                    }
                    let _ = record_connector_event(
                        &self.db,
                        self.event_sink.as_ref(),
                        &callback.connector_id,
                        "permission_resolved",
                        "info",
                        &format!("Permission {} resolved via Telegram ({})", short_id(request_id), decision),
                        json!({
                            "requestId": request_id,
                            "decision": decision,
                            "senderId": callback.sender_id,
                            "chatId": callback.external_chat_id,
                        }),
                    )
                    .await;
                }
                Err(_) => {
                    let _ = connector
                        .answer_callback(&callback.callback_id, Some("Already resolved"))
                        .await;
                    if let Some(ref mid) = callback.external_message_id {
                        let fallback_html = match tracked {
                            Some(ref info) => format!(
                                "{}\n\n<i>Already resolved in Helix.</i>",
                                info.original_html
                            ),
                            None => "<i>Permission request was already resolved.</i>".to_string(),
                        };
                        let _ = connector
                            .edit_message(
                                &callback.external_chat_id,
                                mid,
                                &fallback_html,
                                Some(vec![]),
                            )
                            .await;
                    }
                }
            }
            return Ok(());
        }

        if let Some(target_id) = data.strip_prefix("cancel:") {
            let result = self.cancel_target_by_selector(target_id.trim()).await?;
            let _ = connector
                .answer_callback(&callback.callback_id, Some("Cancelled"))
                .await;
            if let Some(ref mid) = callback.external_message_id {
                let _ = connector
                    .edit_message(&callback.external_chat_id, mid, &result, Some(vec![]))
                    .await;
            }
            return Ok(());
        }

        if let Some(session_id) = data.strip_prefix("switch:") {
            let trimmed = session_id.trim();
            match find_session_by_id_or_prefix(&self.db, trimmed).await? {
                Ok(session) => {
                    let binding_kind = self.binding_kind_for_session(&session).await;
                    upsert_thread_binding(
                        &self.db,
                        UpsertThreadBindingInput {
                            connector_id: callback.connector_id.clone(),
                            external_chat_id: callback.external_chat_id.clone(),
                            external_thread_id: None,
                            session_id: session.id.clone(),
                            binding_kind: Some(binding_kind.to_string()),
                        },
                    )
                    .await?;
                    let _ = connector
                        .answer_callback(&callback.callback_id, Some("Switched session"))
                        .await;
                    if let Some(ref mid) = callback.external_message_id {
                        let _ = connector
                            .edit_message(
                                &callback.external_chat_id,
                                mid,
                                &format!(
                                    "Switched to session <b>{}</b> (<code>{}</code>).",
                                    escape_telegram_html(&session.title),
                                    short_id(&session.id)
                                ),
                                Some(vec![]),
                            )
                            .await;
                    }
                }
                Err(err) => {
                    let _ = connector
                        .answer_callback(&callback.callback_id, Some(&err))
                        .await;
                }
            }
            return Ok(());
        }

        let _ = record_connector_event(
            &self.db,
            self.event_sink.as_ref(),
            &callback.connector_id,
            "callback_received",
            "info",
            &format!("Handled callback '{}'", data),
            json!({
                "senderId": callback.sender_id,
                "chatId": callback.external_chat_id,
                "data": data,
            }),
        )
        .await;
        let _ = connector
            .answer_callback(&callback.callback_id, Some("Acknowledged"))
            .await;
        Ok(())
    }
}

impl ConnectorRouter {
    async fn handle_tokenized_callback(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        callback: &InboundCallbackAction,
        action: ConnectorCallbackAction,
    ) -> Result<(), String> {
        match action {
            ConnectorCallbackAction::PickConfigOption {
                option_id,
                thread_id,
            } => {
                let record = get_connector(&self.db, &callback.connector_id).await?;
                match self
                    .probe_active_config_options(
                        &record,
                        &callback.external_chat_id,
                        thread_id.as_deref(),
                    )
                    .await
                {
                    Ok((_, options, _)) => {
                        if let Some(opt) = options.iter().find(|o| o.id == option_id) {
                            let buttons = self.build_config_choice_buttons(
                                &record.id,
                                opt,
                                &opt.current_value,
                                thread_id,
                            );
                            let current_label = config_option_current_label(opt);
                            let text = format!(
                                "<b>Select {}</b> (<code>{}</code>)\nCurrent: <code>{}</code>",
                                escape_telegram_html(&opt.name),
                                escape_telegram_html(&opt.id),
                                escape_telegram_html(&current_label)
                            );
                            let _ = connector
                                .answer_callback(&callback.callback_id, Some("Select a value"))
                                .await;
                            if let Some(ref mid) = callback.external_message_id {
                                let _ = connector
                                    .edit_message(
                                        &callback.external_chat_id,
                                        mid,
                                        &text,
                                        Some(buttons),
                                    )
                                    .await;
                            }
                        } else {
                            let _ = connector
                                .answer_callback(
                                    &callback.callback_id,
                                    Some("Config option is no longer available"),
                                )
                                .await;
                        }
                    }
                    Err(err) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some(&err))
                            .await;
                    }
                }
                Ok(())
            }
            ConnectorCallbackAction::SetConfigOption {
                option_id,
                value,
                thread_id,
            } => {
                let record = get_connector(&self.db, &callback.connector_id).await?;
                let (option_name, value_label) = match self
                    .resolve_active_agent_and_cwd(
                        &record,
                        &callback.external_chat_id,
                        thread_id.as_deref(),
                    )
                    .await
                    .ok()
                    .and_then(|(agent, _, _)| agent)
                {
                    Some(agent) => {
                        let cached = match self.acp_manager() {
                            Ok(acp) => acp
                                .probed_options
                                .lock()
                                .await
                                .get(&agent.id)
                                .cloned()
                                .unwrap_or_default(),
                            Err(_) => Vec::new(),
                        };
                        if let Some(opt) = cached.iter().find(|o| o.id == option_id) {
                            let lbl = opt
                                .options
                                .iter()
                                .find(|c| c.value == value)
                                .map(|c| c.name.clone())
                                .unwrap_or_else(|| value.clone());
                            (opt.name.clone(), lbl)
                        } else {
                            (option_id.clone(), value.clone())
                        }
                    }
                    None => (option_id.clone(), value.clone()),
                };

                match self
                    .apply_config_option_change(
                        &record,
                        &callback.external_chat_id,
                        thread_id.as_deref(),
                        &callback.sender_id,
                        &option_id,
                        &option_name,
                        &value,
                        &value_label,
                        "callback",
                    )
                    .await
                {
                    Ok(confirmation) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some("Updated"))
                            .await;
                        if let Some(ref mid) = callback.external_message_id {
                            let _ = connector
                                .edit_message(
                                    &callback.external_chat_id,
                                    mid,
                                    &confirmation,
                                    Some(vec![]),
                                )
                                .await;
                        }
                    }
                    Err(err) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some(&err))
                            .await;
                    }
                }
                Ok(())
            }
            ConnectorCallbackAction::SetAgent {
                agent_connection_id,
                thread_id,
            } => {
                let record = get_connector(&self.db, &callback.connector_id).await?;
                match service::get_agent_connection(&self.db, agent_connection_id).await {
                    Ok(agent) => {
                        match self
                            .apply_agent_change(
                                &record,
                                &callback.external_chat_id,
                                thread_id.as_deref(),
                                &callback.sender_id,
                                &agent,
                                "callback",
                            )
                            .await
                        {
                            Ok(confirmation) => {
                                let _ = connector
                                    .answer_callback(&callback.callback_id, Some("Agent updated"))
                                    .await;
                                if let Some(ref mid) = callback.external_message_id {
                                    let _ = connector
                                        .edit_message(
                                            &callback.external_chat_id,
                                            mid,
                                            &confirmation,
                                            Some(vec![]),
                                        )
                                        .await;
                                }
                            }
                            Err(err) => {
                                let _ = connector
                                    .answer_callback(&callback.callback_id, Some(&err))
                                    .await;
                            }
                        }
                    }
                    Err(err) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some(&err))
                            .await;
                    }
                }
                Ok(())
            }
            ConnectorCallbackAction::SetPermissionPolicy { policy } => {
                let record = get_connector(&self.db, &callback.connector_id).await?;
                match self
                    .apply_permission_policy_change(
                        &record,
                        &callback.external_chat_id,
                        &callback.sender_id,
                        &policy,
                        "callback",
                    )
                    .await
                {
                    Ok(confirmation) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some("Permissions updated"))
                            .await;
                        if let Some(ref mid) = callback.external_message_id {
                            let _ = connector
                                .edit_message(
                                    &callback.external_chat_id,
                                    mid,
                                    &confirmation,
                                    Some(vec![]),
                                )
                                .await;
                        }
                    }
                    Err(err) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some(&err))
                            .await;
                    }
                }
                Ok(())
            }
            ConnectorCallbackAction::SetMode { mode } => {
                let record = get_connector(&self.db, &callback.connector_id).await?;
                match self
                    .apply_mode_change(
                        &record,
                        &callback.external_chat_id,
                        &callback.sender_id,
                        &mode,
                        "callback",
                    )
                    .await
                {
                    Ok(confirmation) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some("Mode updated"))
                            .await;
                        if let Some(ref mid) = callback.external_message_id {
                            let _ = connector
                                .edit_message(
                                    &callback.external_chat_id,
                                    mid,
                                    &confirmation,
                                    Some(vec![]),
                                )
                                .await;
                        }
                    }
                    Err(err) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some(&err))
                            .await;
                    }
                }
                Ok(())
            }
            ConnectorCallbackAction::SetProject {
                project_id,
                thread_id,
            } => {
                let record = get_connector(&self.db, &callback.connector_id).await?;
                let project = match project_id {
                    Some(pid) => match service::get_project(&self.db, pid).await {
                        Ok(p) => Some(p),
                        Err(err) => {
                            let _ = connector
                                .answer_callback(&callback.callback_id, Some(&err))
                                .await;
                            return Ok(());
                        }
                    },
                    None => None,
                };
                match self
                    .apply_project_change(
                        &record,
                        &callback.external_chat_id,
                        thread_id.as_deref(),
                        &callback.sender_id,
                        project.as_ref(),
                        "callback",
                    )
                    .await
                {
                    Ok(confirmation) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some("Project updated"))
                            .await;
                        if let Some(ref mid) = callback.external_message_id {
                            let _ = connector
                                .edit_message(
                                    &callback.external_chat_id,
                                    mid,
                                    &confirmation,
                                    Some(vec![]),
                                )
                                .await;
                        }
                    }
                    Err(err) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some(&err))
                            .await;
                    }
                }
                Ok(())
            }
            ConnectorCallbackAction::CancelTask { task_id } => {
                let result = self.cancel_target_by_selector(task_id.trim()).await?;
                let _ = record_connector_event(
                    &self.db,
                    self.event_sink.as_ref(),
                    &callback.connector_id,
                    "task_cancelled",
                    "info",
                    &format!("Cancelled task '{}' via callback", short_id(task_id.trim())),
                    json!({
                        "taskId": task_id.trim(),
                        "senderId": callback.sender_id,
                        "chatId": callback.external_chat_id,
                    }),
                )
                .await;
                let _ = connector
                    .answer_callback(&callback.callback_id, Some("Cancelled"))
                    .await;
                if let Some(ref mid) = callback.external_message_id {
                    let _ = connector
                        .edit_message(&callback.external_chat_id, mid, &result, Some(vec![]))
                        .await;
                }
                Ok(())
            }
            ConnectorCallbackAction::RetryTask { task_id } => {
                match task_queue::retry_queued_task(
                    &self.db,
                    self.event_sink.as_ref(),
                    task_id.trim(),
                )
                .await
                {
                    Ok(retried) => {
                        let _ = record_connector_event(
                            &self.db,
                            self.event_sink.as_ref(),
                            &callback.connector_id,
                            "task_retried",
                            "info",
                            &format!(
                                "Retried task '{}' ({})",
                                retried.title,
                                short_id(&retried.id)
                            ),
                            json!({
                                "taskId": retried.id,
                                "senderId": callback.sender_id,
                                "chatId": callback.external_chat_id,
                            }),
                        )
                        .await;
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some("Task re-queued"))
                            .await;
                        if let Some(ref mid) = callback.external_message_id {
                            let _ = connector
                                .edit_message(
                                    &callback.external_chat_id,
                                    mid,
                                    &format!(
                                        "✅ Retried task <b>{}</b> (<code>{}</code>) — status is now <code>{}</code>.",
                                        escape_telegram_html(&retried.title),
                                        short_id(&retried.id),
                                        escape_telegram_html(&retried.status)
                                    ),
                                    Some(vec![]),
                                )
                                .await;
                        }
                    }
                    Err(err) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some(&err))
                            .await;
                    }
                }
                Ok(())
            }
            ConnectorCallbackAction::SwitchSession {
                session_id,
                thread_id,
            } => {
                match find_session_by_id_or_prefix(&self.db, session_id.trim()).await? {
                    Ok(session) => {
                        let binding_kind = self.binding_kind_for_session(&session).await;
                        upsert_thread_binding(
                            &self.db,
                            UpsertThreadBindingInput {
                                connector_id: callback.connector_id.clone(),
                                external_chat_id: callback.external_chat_id.clone(),
                                external_thread_id: thread_id,
                                session_id: session.id.clone(),
                                binding_kind: Some(binding_kind.to_string()),
                            },
                        )
                        .await?;
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some("Switched session"))
                            .await;
                        if let Some(ref mid) = callback.external_message_id {
                            let _ = connector
                                .edit_message(
                                    &callback.external_chat_id,
                                    mid,
                                    &format!(
                                        "Switched to session <b>{}</b> (<code>{}</code>).",
                                        escape_telegram_html(&session.title),
                                        short_id(&session.id)
                                    ),
                                    Some(vec![]),
                                )
                                .await;
                        }
                    }
                    Err(err) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some(&err))
                            .await;
                    }
                }
                Ok(())
            }
            ConnectorCallbackAction::AnswerCaptainQuestion {
                session_id,
                message_id,
                answer,
                original_html,
                thread_id,
            } => {
                let record = get_connector(&self.db, &callback.connector_id).await?;
                let session = match service::get_session(&self.db, session_id.clone()).await {
                    Ok(s) => s,
                    Err(err) => {
                        let _ = connector
                            .answer_callback(&callback.callback_id, Some(&err))
                            .await;
                        return Ok(());
                    }
                };

                let acp_manager = self.acp_manager()?;
                let dedup_key = message_id
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .map(|m| format!("{}:{}", session.id, m))
                    .or_else(|| {
                        callback
                            .external_message_id
                            .as_deref()
                            .map(|mid| format!("{}:{}:{}", callback.connector_id, callback.external_chat_id, mid))
                    })
                    .unwrap_or_default();

                if !dedup_key.is_empty()
                    && !acp_manager
                        .connector_manager
                        .mark_captain_question_answered(&dedup_key)
                        .await
                {
                    let _ = connector
                        .answer_callback(&callback.callback_id, Some("Already answered"))
                        .await;
                    return Ok(());
                }

                let _ = sqlx::query("DELETE FROM pending_session_questions WHERE session_id = ?")
                    .bind(&session.id)
                    .execute(&self.db)
                    .await;

                let toast = if answer.chars().count() > 48 {
                    let prefix: String = answer.chars().take(47).collect();
                    format!("Selected: {}…", prefix)
                } else {
                    format!("Selected: {}", answer)
                };
                let _ = connector
                    .answer_callback(&callback.callback_id, Some(&toast))
                    .await;

                let badge = format!("✅ <b>Answered:</b> {}", escape_telegram_html(&answer));
                let updated_html = match original_html
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(orig) => format!("{}\n\n{}", orig, badge),
                    None => badge,
                };
                if let Some(ref mid) = callback.external_message_id {
                    let _ = connector
                        .edit_message(
                            &callback.external_chat_id,
                            mid,
                            &updated_html,
                            Some(vec![]),
                        )
                        .await;
                }

                let _ = record_connector_event(
                    &self.db,
                    self.event_sink.as_ref(),
                    &callback.connector_id,
                    "captain_question_answered",
                    "info",
                    &format!("Answered Captain question in '{}'", session.title),
                    json!({
                        "sessionId": session.id,
                        "messageId": message_id,
                        "answer": answer,
                        "senderId": callback.sender_id,
                        "chatId": callback.external_chat_id,
                    }),
                )
                .await;

                let synthetic_msg = InboundMessage {
                    connector_id: callback.connector_id.clone(),
                    platform: callback.platform.clone(),
                    external_chat_id: callback.external_chat_id.clone(),
                    external_thread_id: thread_id,
                    external_message_id: callback
                        .external_message_id
                        .clone()
                        .unwrap_or_else(|| callback.callback_id.clone()),
                    sender_id: callback.sender_id.clone(),
                    sender_username: None,
                    sender_display_name: None,
                    text: answer,
                    reply_to_message_id: callback.external_message_id.clone(),
                    attachments: vec![],
                    received_at: chrono::Utc::now(),
                };
                self.execute_interactive_turn(connector, &record, &synthetic_msg, &session)
                    .await
            }
            ConnectorCallbackAction::ResolveWorkflowGate {
                run_id,
                task_id,
                decision,
            } => {
                self.handle_resolve_workflow_gate_callback(
                    connector,
                    callback,
                    &run_id,
                    &task_id,
                    &decision,
                )
                .await
            }
            other => {
                let _ = record_connector_event(
                    &self.db,
                    self.event_sink.as_ref(),
                    &callback.connector_id,
                    "callback_received",
                    "info",
                    "Received tokenized callback action",
                    json!({
                        "senderId": callback.sender_id,
                        "chatId": callback.external_chat_id,
                        "action": other,
                    }),
                )
                .await;
                let _ = connector
                    .answer_callback(&callback.callback_id, Some("Acknowledged"))
                    .await;
                Ok(())
            }
        }
    }

    async fn resolve_workflow_gate_and_edit_cards(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        connector_id: &str,
        chat_id: &str,
        sender_id: &str,
        fallback_message_id: Option<&str>,
        run_id: &str,
        task_id: &str,
        decision: &str,
        note: Option<String>,
    ) -> Result<teamwork::ResolveWorkflowGateResult, String> {
        let acp_manager = self.acp_manager()?;
        acp_manager
            .connector_manager
            .clear_pending_workflow_gate_notes_for_gate(run_id, task_id)
            .await;
        // Take tracked messages before resolving so EventHub's async `workflow-gate-resolved`
        // listener doesn't overwrite our "(via Telegram)" edit with "(resolved in Helix)".
        let tracked = acp_manager
            .connector_manager
            .take_pending_workflow_gate_messages(run_id, task_id)
            .await;

        let res = match teamwork::engine::resolve_workflow_gate(
            self.event_sink.clone(),
            self.db.clone(),
            acp_manager.clone(),
            ResolveWorkflowGateInput {
                run_id: run_id.to_string(),
                task_id: task_id.to_string(),
                decision: decision.to_string(),
                note,
                route_to: None,
            },
        )
        .await
        {
            Ok(res) => res,
            Err(err) => {
                acp_manager
                    .connector_manager
                    .restore_pending_workflow_gate_messages(run_id, task_id, tracked)
                    .await;
                return Err(err);
            }
        };

        let resolved_by = if res.already_resolved {
            "Helix"
        } else {
            "Telegram"
        };
        let badge = format_workflow_gate_resolution_badge(
            &res.decision,
            res.note.as_deref(),
            res.routed_to_task_key.as_deref(),
            resolved_by,
        );

        let mut edited_fallback = false;
        for info in &tracked {
            if fallback_message_id == Some(info.external_message_id.as_str())
                && info.connector_id == connector_id
                && info.external_chat_id == chat_id
            {
                edited_fallback = true;
            }
            let target_conn = if info.connector_id == connector_id {
                Some(Arc::clone(connector))
            } else {
                acp_manager
                    .connector_manager
                    .get_active_connector(&info.connector_id)
                    .await
            };
            if let Some(conn) = target_conn {
                let updated_html = format!("{}\n\n{}", info.original_html, badge);
                let _ = conn
                    .edit_message(
                        &info.external_chat_id,
                        &info.external_message_id,
                        &updated_html,
                        Some(vec![]),
                    )
                    .await;
            }
        }

        // If this wasn't already resolved and wasn't among tracked cards (e.g. direct callback),
        // still update the callback message to strip inline buttons.
        if !res.already_resolved && !edited_fallback {
            if let Some(mid) = fallback_message_id {
                let _ = connector
                    .edit_message(chat_id, mid, &badge, Some(vec![]))
                    .await;
            }
        }

        if !res.already_resolved {
            let _ = record_connector_event(
                &self.db,
                self.event_sink.as_ref(),
                connector_id,
                "workflow_gate_resolved",
                "info",
                &format!(
                    "Workflow gate '{}' resolved via Telegram ({})",
                    res.task_key, res.decision
                ),
                json!({
                    "runId": res.run_id,
                    "taskId": res.task_id,
                    "taskKey": res.task_key,
                    "decision": res.decision,
                    "note": res.note,
                    "routedToTaskKey": res.routed_to_task_key,
                    "senderId": sender_id,
                    "chatId": chat_id,
                }),
            )
            .await;
        }

        Ok(res)
    }

    async fn handle_resolve_workflow_gate_callback(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        callback: &InboundCallbackAction,
        run_id: &str,
        task_id: &str,
        raw_decision: &str,
    ) -> Result<(), String> {
        let canonical = match raw_decision.trim().to_ascii_lowercase().as_str() {
            "approve" | "approved" => "approve",
            "request_changes" | "request-changes" | "rework" | "steer" => "request_changes",
            "abort" | "reject" | "rejected" | "cancel" | "cancelled" | "canceled" => "abort",
            _ => {
                let _ = connector
                    .answer_callback(&callback.callback_id, Some("Unknown workflow gate action"))
                    .await;
                return Ok(());
            }
        };

        if canonical == "request_changes" {
            let task = match teamwork::get_teamwork_task(&self.db, task_id).await {
                Ok(t) => t,
                Err(err) => {
                    let _ = connector
                        .answer_callback(&callback.callback_id, Some(&err))
                        .await;
                    return Ok(());
                }
            };
            if task.run_id != run_id {
                let _ = connector
                    .answer_callback(&callback.callback_id, Some("Workflow gate mismatch"))
                    .await;
                return Ok(());
            }
            if task.status != "awaiting_gate" {
                let _ = self
                    .resolve_workflow_gate_and_edit_cards(
                        connector,
                        &callback.connector_id,
                        &callback.external_chat_id,
                        &callback.sender_id,
                        callback.external_message_id.as_deref(),
                        run_id,
                        task_id,
                        "request_changes",
                        None,
                    )
                    .await;
                let _ = connector
                    .answer_callback(&callback.callback_id, Some("Already resolved"))
                    .await;
                return Ok(());
            }

            let persisted_payload: Option<WorkflowGatePayload> = task
                .gate_payload_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<WorkflowGatePayload>(raw).ok());
            let gate_title = persisted_payload
                .as_ref()
                .map(|p| p.title.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| task.title.trim())
                .to_string();
            let route_to = persisted_payload
                .as_ref()
                .and_then(|p| p.available_actions.request_changes.route_to.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            let acp_manager = self.acp_manager()?;
            let tracked_match = acp_manager
                .connector_manager
                .get_pending_workflow_gate_messages(run_id, task_id)
                .await
                .into_iter()
                .find(|m| {
                    m.connector_id == callback.connector_id
                        && m.external_chat_id == callback.external_chat_id
                });

            let external_thread_id = tracked_match
                .as_ref()
                .and_then(|m| m.external_thread_id.clone());
            let gate_message_id = callback
                .external_message_id
                .clone()
                .or_else(|| tracked_match.as_ref().map(|m| m.external_message_id.clone()));

            let route_hint = match route_to.as_deref() {
                Some(target) => format!(
                    " (routes back to <code>{}</code>)",
                    escape_telegram_html(target)
                ),
                None => String::new(),
            };
            let prompt_html = format!(
                "✎ <b>Request Changes</b> — <i>{}</i>\nReply with your steering feedback{}.\nSend <code>/skip</code> to submit without a note, or <code>/cancel</code> to keep waiting.",
                escape_telegram_html(&gate_title),
                route_hint
            );

            let prompt_message_id = connector
                .send_message(OutboundMessage {
                    external_chat_id: callback.external_chat_id.clone(),
                    external_thread_id: external_thread_id.clone(),
                    reply_to_message_id: gate_message_id.clone(),
                    text: prompt_html,
                    parse_mode: Some("HTML".to_string()),
                    buttons: vec![],
                })
                .await
                .ok()
                .map(|r| r.external_message_id);

            acp_manager
                .connector_manager
                .set_pending_workflow_gate_note(PendingWorkflowGateNotePrompt {
                    connector_id: callback.connector_id.clone(),
                    external_chat_id: callback.external_chat_id.clone(),
                    external_thread_id,
                    sender_id: callback.sender_id.clone(),
                    run_id: run_id.to_string(),
                    task_id: task_id.to_string(),
                    gate_title: Some(gate_title),
                    gate_message_id,
                    prompt_message_id,
                })
                .await;

            let _ = connector
                .answer_callback(
                    &callback.callback_id,
                    Some("Reply with your feedback (or /cancel)"),
                )
                .await;
            return Ok(());
        }

        match self
            .resolve_workflow_gate_and_edit_cards(
                connector,
                &callback.connector_id,
                &callback.external_chat_id,
                &callback.sender_id,
                callback.external_message_id.as_deref(),
                run_id,
                task_id,
                canonical,
                None,
            )
            .await
        {
            Ok(res) => {
                let toast = if res.already_resolved {
                    "Already resolved"
                } else if res.decision == "approve" {
                    "Approved"
                } else {
                    "Aborted"
                };
                let _ = connector
                    .answer_callback(&callback.callback_id, Some(toast))
                    .await;
            }
            Err(err) => {
                let _ = connector
                    .answer_callback(&callback.callback_id, Some(&err))
                    .await;
            }
        }
        Ok(())
    }

    async fn complete_pending_workflow_gate_note(
        &self,
        connector: &Arc<dyn MessagingConnector>,
        msg: &InboundMessage,
        pending: PendingWorkflowGateNotePrompt,
        note: Option<String>,
    ) -> Result<(), String> {
        match self
            .resolve_workflow_gate_and_edit_cards(
                connector,
                &msg.connector_id,
                &msg.external_chat_id,
                &msg.sender_id,
                pending.gate_message_id.as_deref(),
                &pending.run_id,
                &pending.task_id,
                "request_changes",
                note.clone(),
            )
            .await
        {
            Ok(res) => {
                let ack = if res.already_resolved {
                    format!(
                        "This approval gate was already resolved (<code>{}</code>).",
                        escape_telegram_html(&res.decision)
                    )
                } else {
                    let route_suffix = res
                        .routed_to_task_key
                        .as_deref()
                        .map(|k| format!(" — routed back to <code>{}</code>", escape_telegram_html(k)))
                        .unwrap_or_default();
                    let note_suffix = note
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|n| format!("\n💬 <i>{}</i>", escape_telegram_html(n)))
                        .unwrap_or_default();
                    format!(
                        "✎ <b>Changes Requested</b>{}.{}",
                        route_suffix, note_suffix
                    )
                };
                let _ = self.send_reply(connector, msg, ack, vec![]).await;
            }
            Err(err) => {
                let _ = self
                    .send_reply(
                        connector,
                        msg,
                        format!(
                            "<b>Could not request changes:</b> {}",
                            escape_telegram_html(&err)
                        ),
                        vec![],
                    )
                    .await;
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Parsing & Resolution Helpers
// ---------------------------------------------------------------------------

fn matches_pending_note_thread(expected: Option<&str>, actual: Option<&str>) -> bool {
    let exp = expected.map(str::trim).filter(|s| !s.is_empty());
    let act = actual.map(str::trim).filter(|s| !s.is_empty());
    match (exp, act) {
        (Some(e), Some(a)) => e == a,
        _ => true,
    }
}

/// Parse a slash command like `"/task@helix_bot myproj fix bug"` into
/// `Some(("task", "myproj fix bug"))`.
pub fn parse_slash_command(text: &str) -> Option<(&str, &str)> {
    let trimmed = text.trim();
    if !trimmed.starts_with('/') {
        return None;
    }
    let without_slash = &trimmed[1..];
    let (raw_cmd, rest) = match without_slash.find(char::is_whitespace) {
        Some(idx) => (&without_slash[..idx], without_slash[idx..].trim()),
        None => (without_slash, ""),
    };
    let cmd = raw_cmd.split('@').next().unwrap_or(raw_cmd).trim();
    if cmd.is_empty() || !cmd.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    // Return lowercase via known command matching or raw slice (we only match ASCII lowercase commands).
    Some((normalize_known_cmd(cmd), rest))
}

fn normalize_known_cmd(cmd: &str) -> &str {
    if cmd.eq_ignore_ascii_case("pair") {
        "pair"
    } else if cmd.eq_ignore_ascii_case("task") {
        "task"
    } else if cmd.eq_ignore_ascii_case("tasks") {
        "tasks"
    } else if cmd.eq_ignore_ascii_case("projects") {
        "projects"
    } else if cmd.eq_ignore_ascii_case("project") {
        "project"
    } else if cmd.eq_ignore_ascii_case("sessions") {
        "sessions"
    } else if cmd.eq_ignore_ascii_case("switch") {
        "switch"
    } else if cmd.eq_ignore_ascii_case("attach") {
        "attach"
    } else if cmd.eq_ignore_ascii_case("new") {
        "new"
    } else if cmd.eq_ignore_ascii_case("clear") {
        "clear"
    } else if cmd.eq_ignore_ascii_case("reset") {
        "reset"
    } else if cmd.eq_ignore_ascii_case("status") {
        "status"
    } else if cmd.eq_ignore_ascii_case("cancel") {
        "cancel"
    } else if cmd.eq_ignore_ascii_case("skip") {
        "skip"
    } else if cmd.eq_ignore_ascii_case("model") {
        "model"
    } else if cmd.eq_ignore_ascii_case("agent") {
        "agent"
    } else if cmd.eq_ignore_ascii_case("acp") {
        "acp"
    } else if cmd.eq_ignore_ascii_case("config") {
        "config"
    } else if cmd.eq_ignore_ascii_case("thinking") {
        "thinking"
    } else if cmd.eq_ignore_ascii_case("permissions") {
        "permissions"
    } else if cmd.eq_ignore_ascii_case("mode") {
        "mode"
    } else if cmd.eq_ignore_ascii_case("help") {
        "help"
    } else if cmd.eq_ignore_ascii_case("start") {
        "start"
    } else {
        cmd
    }
}

pub fn resolve_execution_mode(
    record: &MessagingConnectorRecord,
    thread_id: Option<&str>,
) -> ConnectorExecutionMode {
    let cfg = RouterConnectorConfig::from_json(&record.config_json);
    let topic_project = thread_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|tid| cfg.topic_project_bindings.get(tid).cloned());
    let effective_project = topic_project.or_else(|| record.default_project_id.clone());

    match cfg.execution_mode_override.as_deref() {
        Some("captain") | Some("dispatcher") => ConnectorExecutionMode::Captain {
            project_id: effective_project,
        },
        Some("direct_task") | Some("direct-task") | Some("task_queue") | Some("task-queue")
        | Some("task") => match effective_project {
            Some(project_id) => ConnectorExecutionMode::DirectTaskQueue {
                project_id,
                use_worktree: cfg.use_worktree,
            },
            None => ConnectorExecutionMode::Captain { project_id: None },
        },
        Some("direct_session") | Some("direct-session") | Some("direct") | Some("session") => {
            match effective_project {
                Some(project_id) => ConnectorExecutionMode::DirectSession { project_id },
                None => ConnectorExecutionMode::Captain { project_id: None },
            }
        }
        _ => {
            if cfg.direct_task_queue {
                if let Some(project_id) = effective_project {
                    return ConnectorExecutionMode::DirectTaskQueue {
                        project_id,
                        use_worktree: cfg.use_worktree,
                    };
                }
            }
            ConnectorExecutionMode::Captain {
                project_id: effective_project,
            }
        }
    }
}

fn resolve_default_project(
    projects: &[Project],
    record: &MessagingConnectorRecord,
    thread_id: Option<&str>,
) -> Option<Project> {
    let cfg = RouterConnectorConfig::from_json(&record.config_json);
    if let Some(tid) = thread_id.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(pid) = cfg.topic_project_bindings.get(tid) {
            if let Some(found) = projects.iter().find(|p| p.id == *pid) {
                return Some(found.clone());
            }
        }
    }
    if let Some(ref default_pid) = record.default_project_id {
        if let Some(found) = projects.iter().find(|p| p.id == *default_pid) {
            return Some(found.clone());
        }
    }
    if projects.len() == 1 {
        return Some(projects[0].clone());
    }
    None
}

fn find_project_by_selector<'a>(projects: &'a [Project], selector: &str) -> Option<&'a Project> {
    let clean = selector.trim();
    if clean.is_empty() {
        return None;
    }
    if let Some(p) = projects.iter().find(|p| p.id == clean) {
        return Some(p);
    }
    let lower = clean.to_ascii_lowercase();
    if let Some(p) = projects
        .iter()
        .find(|p| p.name.to_ascii_lowercase() == lower)
    {
        return Some(p);
    }
    if let Some(p) = projects
        .iter()
        .find(|p| p.id.to_ascii_lowercase().starts_with(&lower))
    {
        return Some(p);
    }
    projects
        .iter()
        .find(|p| p.name.to_ascii_lowercase().starts_with(&lower))
}

async fn find_session_by_id_or_prefix(
    db: &Db,
    selector: &str,
) -> Result<Result<Session, String>, String> {
    let clean = selector.trim();
    if let Ok(exact) = service::get_session(db, clean.to_string()).await {
        return Ok(Ok(exact));
    }
    let pattern = format!("{}%", clean);
    let matches = query_as::<_, Session>(
        "SELECT * FROM sessions WHERE id LIKE ? ORDER BY updated_at DESC LIMIT 5",
    )
    .bind(&pattern)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;

    match matches.len() {
        0 => Ok(Err(format!("Session '{}' not found.", clean))),
        1 => Ok(Ok(matches.into_iter().next().unwrap())),
        _ => Ok(Err(format!(
            "Session prefix '{}' is ambiguous ({} matches). Please provide more characters.",
            clean,
            matches.len()
        ))),
    }
}

async fn find_task_by_id_or_prefix(db: &Db, selector: &str) -> Result<Option<QueuedTask>, String> {
    let clean = selector.trim();
    if let Ok(exact) = task_queue::get_queued_task(db, clean).await {
        return Ok(Some(exact));
    }
    let pattern = format!("{}%", clean);
    let matches = query_as::<_, QueuedTask>(
        "SELECT * FROM queued_tasks WHERE id LIKE ? ORDER BY created_at DESC LIMIT 2",
    )
    .bind(&pattern)
    .fetch_all(db)
    .await
    .map_err(|e| e.to_string())?;
    if matches.len() == 1 {
        Ok(matches.into_iter().next())
    } else {
        Ok(None)
    }
}

fn split_first_token(s: &str) -> (&str, &str) {
    match s.find(char::is_whitespace) {
        Some(idx) => (&s[..idx], s[idx..].trim()),
        None => (s, ""),
    }
}

fn short_id(id: &str) -> &str {
    let end = id
        .char_indices()
        .nth(8)
        .map(|(i, _)| i)
        .unwrap_or(id.len());
    &id[..end]
}

fn infer_attachment_mime_type(
    explicit_mime: Option<&str>,
    file_name: Option<&str>,
    kind: &str,
) -> String {
    if let Some(m) = explicit_mime.map(str::trim).filter(|s| !s.is_empty()) {
        return m.to_string();
    }
    if let Some(name) = file_name {
        if let Some(ext) = std::path::Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_ascii_lowercase())
        {
            let guessed = match ext.as_str() {
                "jpg" | "jpeg" => Some("image/jpeg"),
                "png" => Some("image/png"),
                "gif" => Some("image/gif"),
                "webp" => Some("image/webp"),
                "bmp" => Some("image/bmp"),
                "svg" => Some("image/svg+xml"),
                "pdf" => Some("application/pdf"),
                "txt" | "log" => Some("text/plain"),
                "md" => Some("text/markdown"),
                "json" => Some("application/json"),
                "csv" => Some("text/csv"),
                "rs" | "ts" | "tsx" | "js" | "py" | "toml" | "yaml" | "yml" => Some("text/plain"),
                _ => None,
            };
            if let Some(g) = guessed {
                return g.to_string();
            }
        }
    }
    if kind == "photo" {
        "image/jpeg".to_string()
    } else {
        "application/octet-stream".to_string()
    }
}

fn summarize_title(prompt: &str, max_chars: usize) -> String {
    let first_line = prompt.lines().next().unwrap_or(prompt).trim();
    if first_line.chars().count() <= max_chars {
        first_line.to_string()
    } else {
        let prefix: String = first_line.chars().take(max_chars.saturating_sub(3)).collect();
        format!("{}...", prefix)
    }
}

fn effective_connector_mode_slug(
    record: &MessagingConnectorRecord,
    thread_id: Option<&str>,
) -> &'static str {
    if let Some(parsed) = parse_connector_mode(&record.config_json) {
        return match parsed.as_str() {
            CONNECTOR_MODE_DIRECT => CONNECTOR_MODE_DIRECT,
            CONNECTOR_MODE_TASK_QUEUE => CONNECTOR_MODE_TASK_QUEUE,
            _ => CONNECTOR_MODE_CAPTAIN,
        };
    }
    match resolve_execution_mode(record, thread_id) {
        ConnectorExecutionMode::Captain { .. } => CONNECTOR_MODE_CAPTAIN,
        ConnectorExecutionMode::DirectSession { .. } => CONNECTOR_MODE_DIRECT,
        ConnectorExecutionMode::DirectTaskQueue { .. } => CONNECTOR_MODE_TASK_QUEUE,
    }
}

fn is_model_config_option(opt: &SessionConfigOption) -> bool {
    opt.category
        .as_deref()
        .map(|c| c.eq_ignore_ascii_case("model"))
        .unwrap_or(false)
        || opt.id.eq_ignore_ascii_case("model")
}

fn find_model_config_option(options: &[SessionConfigOption]) -> Option<&SessionConfigOption> {
    options
        .iter()
        .find(|o| is_model_config_option(o))
        .or_else(|| {
            options.iter().find(|o| {
                o.id.to_ascii_lowercase().contains("model")
                    || o.name.eq_ignore_ascii_case("model")
            })
        })
}

fn find_thinking_config_option(options: &[SessionConfigOption]) -> Option<&SessionConfigOption> {
    const THINKING_KEYS: &[&str] = &[
        "thought_level",
        "reasoning_effort",
        "thinking_level",
        "thinking",
        "reasoning",
    ];
    if let Some(opt) = options.iter().find(|o| {
        !is_model_config_option(o)
            && o.category
                .as_deref()
                .map(|c| THINKING_KEYS.iter().any(|k| c.eq_ignore_ascii_case(k)))
                .unwrap_or(false)
    }) {
        return Some(opt);
    }
    if let Some(opt) = options.iter().find(|o| {
        !is_model_config_option(o)
            && THINKING_KEYS.iter().any(|k| o.id.eq_ignore_ascii_case(k))
    }) {
        return Some(opt);
    }
    options.iter().find(|o| {
        if is_model_config_option(o) {
            return false;
        }
        let id_l = o.id.to_ascii_lowercase();
        let name_l = o.name.to_ascii_lowercase();
        id_l.contains("thought")
            || id_l.contains("thinking")
            || id_l.contains("reasoning")
            || name_l.contains("thought")
            || name_l.contains("thinking")
            || name_l.contains("reasoning")
    })
}

fn find_config_option_by_selector<'a>(
    options: &'a [SessionConfigOption],
    selector: &str,
) -> Option<&'a SessionConfigOption> {
    let clean = selector.trim();
    if clean.is_empty() {
        return None;
    }
    let lower = clean.to_ascii_lowercase();
    options
        .iter()
        .find(|o| o.id == clean)
        .or_else(|| options.iter().find(|o| o.id.eq_ignore_ascii_case(clean)))
        .or_else(|| {
            options.iter().find(|o| {
                o.category
                    .as_deref()
                    .map(|c| c.eq_ignore_ascii_case(clean))
                    .unwrap_or(false)
            })
        })
        .or_else(|| options.iter().find(|o| o.name.eq_ignore_ascii_case(clean)))
        .or_else(|| {
            options
                .iter()
                .find(|o| o.id.to_ascii_lowercase().starts_with(&lower))
        })
        .or_else(|| {
            options
                .iter()
                .find(|o| o.name.to_ascii_lowercase().contains(&lower))
        })
}

fn config_option_current_label(opt: &SessionConfigOption) -> String {
    if opt.current_value.trim().is_empty() {
        return "(unset)".to_string();
    }
    opt.options
        .iter()
        .find(|c| c.value == opt.current_value)
        .map(|c| c.name.clone())
        .unwrap_or_else(|| opt.current_value.clone())
}

fn resolve_config_option_choice(
    opt: &SessionConfigOption,
    raw_value: &str,
) -> Result<(String, String), String> {
    let clean = raw_value.trim();
    if clean.is_empty() {
        return Err(format!("Value for '{}' cannot be empty.", opt.name));
    }
    if opt.options.is_empty() {
        return Ok((clean.to_string(), clean.to_string()));
    }
    if let Some(c) = opt.options.iter().find(|c| c.value == clean) {
        return Ok((c.value.clone(), c.name.clone()));
    }
    let lower = clean.to_ascii_lowercase();
    if let Some(c) = opt
        .options
        .iter()
        .find(|c| c.value.to_ascii_lowercase() == lower)
    {
        return Ok((c.value.clone(), c.name.clone()));
    }
    if let Some(c) = opt
        .options
        .iter()
        .find(|c| c.name.to_ascii_lowercase() == lower)
    {
        return Ok((c.value.clone(), c.name.clone()));
    }
    let prefix_matches: Vec<_> = opt
        .options
        .iter()
        .filter(|c| {
            c.value.to_ascii_lowercase().starts_with(&lower)
                || c.name.to_ascii_lowercase().starts_with(&lower)
        })
        .collect();
    if prefix_matches.len() == 1 {
        return Ok((prefix_matches[0].value.clone(), prefix_matches[0].name.clone()));
    }
    let contains_matches: Vec<_> = opt
        .options
        .iter()
        .filter(|c| {
            c.value.to_ascii_lowercase().contains(&lower)
                || c.name.to_ascii_lowercase().contains(&lower)
        })
        .collect();
    if contains_matches.len() == 1 {
        return Ok((
            contains_matches[0].value.clone(),
            contains_matches[0].name.clone(),
        ));
    }

    let valid = opt
        .options
        .iter()
        .map(|c| c.value.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    Err(format!(
        "Invalid value '{}' for {}. Valid values: {}",
        clean, opt.name, valid
    ))
}

fn find_agent_by_selector<'a>(
    agents: &'a [AgentConnection],
    selector: &str,
) -> Option<&'a AgentConnection> {
    let clean = selector.trim();
    if clean.is_empty() {
        return None;
    }
    if let Some(a) = agents.iter().find(|a| a.id == clean) {
        return Some(a);
    }
    let lower = clean.to_ascii_lowercase();
    if let Some(a) = agents
        .iter()
        .find(|a| a.name.to_ascii_lowercase() == lower)
    {
        return Some(a);
    }
    if let Some(a) = agents
        .iter()
        .find(|a| a.id.to_ascii_lowercase().starts_with(&lower))
    {
        return Some(a);
    }
    if let Some(a) = agents
        .iter()
        .find(|a| a.name.to_ascii_lowercase().starts_with(&lower))
    {
        return Some(a);
    }
    agents
        .iter()
        .find(|a| a.name.to_ascii_lowercase().contains(&lower))
}
