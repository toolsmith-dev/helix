use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use async_trait::async_trait;
use chrono::Utc;
use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::{AvailableCommand, ConfigOptionChoice, PlanEntry, SessionConfigOption};
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport, TransportError,
};
use helix_core::db::{
    clear_session_pending_context, get_session_pending_context, init_memory_db,
    set_session_pending_context, Db,
};
use helix_core::models::{ContextTransferMode, HandoffDividerPayload, Message};
use helix_core::pending_messages::PendingMessageInput;
use helix_core::service::{
    build_degraded_handoff_summary, build_transfer_context, build_transfer_context_with_pending,
    classify_summary_failure_text, classify_terminal_content, classify_turn_completion,
    create_agent_connection, create_project, create_session, generate_session_handoff_summary,
    get_pending_messages, get_session, list_messages_for_session, record_session_completion,
    send_prompt, set_session_config_option, switch_session_context,
    switch_session_context_with_replay, validate_handoff_summary, AcpSessionManager,
    CachedAcpSession, FileChangeEntry, PersistedCompaction, SessionOpenPostInsertGate,
    TargetSummaryTimeouts, DEGRADED_HANDOFF_SUMMARY_HEADER, HANDOFF_REPLAY_PROMPT_PREFIX,
};
use serde_json::{json, Value};

fn make_msg(role: &str, content: &str) -> Message {
    Message {
        id: uuid::Uuid::new_v4().to_string(),
        session_id: "sess-1".to_string(),
        role: role.to_string(),
        content: content.to_string(),
        attachments: "[]".to_string(),
        visibility: helix_core::models::MESSAGE_VISIBILITY_VISIBLE.to_string(),
        metadata_json: None,
        created_at: Utc::now(),
    }
}

fn ask_question_tool_content(question: &str, status: &str) -> String {
    json!({
        "toolCallId": uuid::Uuid::new_v4().to_string(),
        "name": "ask_question",
        "title": "ask_question",
        "status": status,
        "rawInput": {
            "questions": [{
                "question": question,
                "options": [{ "label": "Yes" }, { "label": "No" }]
            }]
        }
    })
    .to_string()
}

struct MockTransferTransport {
    prompts_received: StdMutex<Vec<String>>,
    config_calls: StdMutex<Vec<(String, String)>>,
    closed: AtomicBool,
    reply_text: String,
    stop_reason: String,
    emit_compaction_summary: Option<String>,
    emit_compaction_error: Option<String>,
    compaction_status_override: Option<String>,
    fail_prompt: bool,
    fail_session_new: bool,
    prompt_delay_ms: u64,
    initialize_calls: AtomicUsize,
    session_new_calls: AtomicUsize,
}

impl MockTransferTransport {
    fn build(
        reply_text: &str,
        stop_reason: &str,
        emit_compaction_summary: Option<&str>,
        emit_compaction_error: Option<&str>,
        fail_prompt: bool,
    ) -> Arc<Self> {
        Self::build_with_compaction_status(
            reply_text,
            stop_reason,
            emit_compaction_summary,
            emit_compaction_error,
            fail_prompt,
            None,
        )
    }

    fn build_with_compaction_status(
        reply_text: &str,
        stop_reason: &str,
        emit_compaction_summary: Option<&str>,
        emit_compaction_error: Option<&str>,
        fail_prompt: bool,
        compaction_status_override: Option<&str>,
    ) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            config_calls: StdMutex::new(Vec::new()),
            closed: AtomicBool::new(false),
            reply_text: reply_text.to_string(),
            stop_reason: stop_reason.to_string(),
            emit_compaction_summary: emit_compaction_summary.map(ToString::to_string),
            emit_compaction_error: emit_compaction_error.map(ToString::to_string),
            compaction_status_override: compaction_status_override.map(ToString::to_string),
            fail_prompt,
            fail_session_new: false,
            prompt_delay_ms: 0,
            initialize_calls: AtomicUsize::new(0),
            session_new_calls: AtomicUsize::new(0),
        })
    }

    fn with_prompt_delay(reply_text: &str, prompt_delay_ms: u64) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            config_calls: StdMutex::new(Vec::new()),
            closed: AtomicBool::new(false),
            reply_text: reply_text.to_string(),
            stop_reason: "end_turn".to_string(),
            emit_compaction_summary: None,
            emit_compaction_error: None,
            compaction_status_override: None,
            fail_prompt: false,
            fail_session_new: false,
            prompt_delay_ms,
            initialize_calls: AtomicUsize::new(0),
            session_new_calls: AtomicUsize::new(0),
        })
    }

    fn new(reply_text: &str) -> Arc<Self> {
        Self::build(reply_text, "end_turn", None, None, false)
    }

    fn with_compaction_summary(reply_text: &str, summary: &str) -> Arc<Self> {
        Self::build(reply_text, "end_turn", Some(summary), None, false)
    }

    fn with_completed_compaction_summary_and_error(
        reply_text: &str,
        summary: &str,
        error: &str,
    ) -> Arc<Self> {
        Self::build_with_compaction_status(
            reply_text,
            "end_turn",
            Some(summary),
            Some(error),
            false,
            Some("completed"),
        )
    }

    fn with_stop_reason(reply_text: &str, stop_reason: &str) -> Arc<Self> {
        Self::build(reply_text, stop_reason, None, None, false)
    }

    fn with_compaction_summary_and_stop_reason(
        reply_text: &str,
        summary: &str,
        stop_reason: &str,
    ) -> Arc<Self> {
        Self::build(reply_text, stop_reason, Some(summary), None, false)
    }

    fn with_compaction_error(reply_text: &str, summary: &str, error: &str) -> Arc<Self> {
        Self::build(reply_text, "end_turn", Some(summary), Some(error), false)
    }

    fn failing_prompt(reply_text: &str) -> Arc<Self> {
        Self::build(reply_text, "end_turn", None, None, true)
    }

    fn failing_session_new(reply_text: &str, stop_reason: &str) -> Arc<Self> {
        let mut transport = Arc::try_unwrap(Self::build(
            reply_text,
            stop_reason,
            None,
            None,
            false,
        ))
        .ok()
        .expect("unique transport");
        transport.fail_session_new = true;
        Arc::new(transport)
    }

    fn extract_prompt_text(request: &str) -> String {
        let v: Value = serde_json::from_str(request).unwrap_or(Value::Null);
        v.get("params")
            .and_then(|p| p.get("prompt"))
            .and_then(|arr| arr.as_array())
            .and_then(|arr| arr.first())
            .and_then(|block| block.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string()
    }

    fn extract_id(request: &str) -> u64 {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
            .unwrap_or(1)
    }

    fn extract_method(request: &str) -> String {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| v.get("method").and_then(|m| m.as_str()).map(ToString::to_string))
            .unwrap_or_default()
    }
}

#[async_trait]
impl Transport for MockTransferTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        let id = Self::extract_id(&request);
        let method = Self::extract_method(&request);
        if method == "session/set_config_option" {
            let v: Value = serde_json::from_str(&request).unwrap_or(Value::Null);
            let cfg_id = v["params"]["configId"].as_str().unwrap_or("").to_string();
            let val = v["params"]["value"].as_str().unwrap_or("").to_string();
            self.config_calls.lock().unwrap().push((cfg_id.clone(), val.clone()));
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "configOptions": [{
                        "id": cfg_id,
                        "name": "Model",
                        "category": "model",
                        "type": "select",
                        "currentValue": val,
                        "options": [
                            { "value": "claude-sonnet", "name": "Claude Sonnet" },
                            { "value": "claude-opus", "name": "Claude Opus" }
                        ]
                    }]
                }
            })
            .to_string());
        }
        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string())
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> TransportResult<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        _on_traffic: Option<TrafficLogger>,
    ) -> TransportResult<String> {
        let method = Self::extract_method(&request);
        let id = Self::extract_id(&request);
        if method == "initialize" {
            self.initialize_calls.fetch_add(1, Ordering::SeqCst);
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "protocolVersion": 1 }
            })
            .to_string());
        }
        if method == "session/new" {
            self.session_new_calls.fetch_add(1, Ordering::SeqCst);
            if self.fail_session_new {
                return Ok(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32000, "message": "mock session/new failure" }
                })
                .to_string());
            }
            // Must match the `sessionId` emitted on session/update notifications so the
            // prompt envelope handlers treat streamed content as the root session.
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "sessionId": "acp-sess" }
            })
            .to_string());
        }
        if method == "session/set_config_option" {
            return self.request_response(request).await;
        }
        let prompt_text = Self::extract_prompt_text(&request);
        if method == "session/prompt" {
            if self.fail_prompt {
                return Err(TransportError::Closed);
            }
            self.prompts_received.lock().unwrap().push(prompt_text.clone());
            if self.prompt_delay_ms > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(self.prompt_delay_ms)).await;
            }
        }

        if prompt_text.trim() == "/compact" {
            if self.emit_compaction_summary.is_some() || self.emit_compaction_error.is_some() {
                let status = self
                    .compaction_status_override
                    .as_deref()
                    .unwrap_or(if self.emit_compaction_error.is_some() {
                        "failed"
                    } else {
                        "completed"
                    });
                let mut update = json!({
                    "sessionUpdate": "compaction_update",
                    "compactionId": "cmp-native-1",
                    "status": status,
                });
                if let Some(summary) = &self.emit_compaction_summary {
                    update["summary"] = json!([{ "type": "text", "text": summary }]);
                }
                if let Some(error) = &self.emit_compaction_error {
                    update["error"] = json!(error);
                }
                let notif = json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-sess",
                        "update": update
                    }
                })
                .to_string();
                on_notification(notif);
            }
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "stopReason": self.stop_reason }
            })
            .to_string());
        }

        let delta = json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "acp-sess",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": self.reply_text }
                }
            }
        })
        .to_string();
        on_notification(delta);

        Ok(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "stopReason": self.stop_reason }
        })
        .to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        self.closed.store(true, Ordering::SeqCst);
        Ok(())
    }
}

fn make_cached_session(
    agent_id: String,
    transport: Arc<dyn Transport>,
    context_sent: bool,
    config_options: Vec<SessionConfigOption>,
) -> CachedAcpSession {
    CachedAcpSession {
        agent_id,
        client: Arc::new(AcpClient::from_transport(transport)),
        acp_session_id: "acp-sess".to_string(),
        config_options,
        context_sent,
        needs_context_reinjection: false,
        supports_images: false,
        supports_audio: false,
        supports_embedded_context: false,
        supports_session_list: false,
        supports_session_load: false,
        supports_session_resume: false,
        supports_session_fork: false,
        working_dir: std::env::temp_dir().to_string_lossy().to_string(),
        last_activity: Arc::new(StdMutex::new(std::time::Instant::now())),
    }
}

fn model_config_option(current: &str) -> SessionConfigOption {
    SessionConfigOption {
        id: "model".to_string(),
        name: "Model".to_string(),
        category: Some("model".to_string()),
        kind: "select".to_string(),
        current_value: current.to_string(),
        options: vec![
            ConfigOptionChoice {
                value: "claude-sonnet".to_string(),
                name: "Claude Sonnet".to_string(),
                description: None,
                group: None,
            },
            ConfigOptionChoice {
                value: "claude-opus".to_string(),
                name: "Claude Opus".to_string(),
                description: None,
                group: None,
            },
        ],
    }
}

#[tokio::test]
async fn migration_and_db_read_write_pending_context_fields() {
    let db = init_memory_db().await.expect("init memory db");
    let session = create_session(&db, None, "Transfer DB test".to_string(), None)
        .await
        .expect("create session");

    assert_eq!(session.pending_context_mode, None);
    assert_eq!(session.pending_context_payload, None);

    set_session_pending_context(&db, &session.id, Some("compacted"), Some("Handoff brief"))
        .await
        .expect("set pending context");

    let (mode, payload) = get_session_pending_context(&db, &session.id)
        .await
        .expect("get pending context");
    assert_eq!(mode.as_deref(), Some("compacted"));
    assert_eq!(payload.as_deref(), Some("Handoff brief"));

    let loaded = get_session(&db, session.id.clone()).await.expect("get session");
    assert_eq!(loaded.pending_context_mode.as_deref(), Some("compacted"));
    assert_eq!(loaded.pending_context_payload.as_deref(), Some("Handoff brief"));

    clear_session_pending_context(&db, &session.id)
        .await
        .expect("clear pending context");
    let cleared = get_session(&db, session.id).await.expect("get cleared session");
    assert_eq!(cleared.pending_context_mode, None);
    assert_eq!(cleared.pending_context_payload, None);
}

#[test]
fn context_transfer_mode_and_handoff_payload_serde() {
    assert_eq!(
        serde_json::to_string(&ContextTransferMode::Compacted).unwrap(),
        "\"compacted\""
    );
    assert_eq!(
        serde_json::from_str::<ContextTransferMode>("\"fresh\"").unwrap(),
        ContextTransferMode::Fresh
    );
    assert_eq!(
        ContextTransferMode::from_str_opt("RECENT"),
        Some(ContextTransferMode::Recent)
    );
    assert_eq!(ContextTransferMode::from_str_opt("unknown"), None);

    let payload = HandoffDividerPayload {
        handoff_id: "h-1".to_string(),
        from_agent_name: Some("Claude Code".to_string()),
        to_agent_name: Some("Gemini CLI".to_string()),
        from_model: Some("claude-sonnet".to_string()),
        to_model: Some("gemini-2.5-pro".to_string()),
        mode: ContextTransferMode::Compacted,
        message_count: 14,
        estimated_tokens: 4200,
        summary: Some("Working on context transfer.".to_string()),
    };
    let val = serde_json::to_value(&payload).expect("serialize payload");
    assert_eq!(val["handoffId"], "h-1");
    assert_eq!(val["fromAgentName"], "Claude Code");
    assert_eq!(val["toAgentName"], "Gemini CLI");
    assert_eq!(val["fromModel"], "claude-sonnet");
    assert_eq!(val["toModel"], "gemini-2.5-pro");
    assert_eq!(val["mode"], "compacted");
    assert_eq!(val["messageCount"], 14);
    assert_eq!(val["estimatedTokens"], 4200);
    assert_eq!(val["summary"], "Working on context transfer.");

    let round_trip: HandoffDividerPayload =
        serde_json::from_value(val).expect("deserialize payload");
    assert_eq!(round_trip, payload);
}

#[test]
fn build_transfer_context_fresh_returns_empty() {
    let msgs = vec![
        make_msg("user", "Build feature X"),
        make_msg("assistant", "Sure, let's plan it."),
    ];
    let out = build_transfer_context(
        &msgs,
        "Next step",
        ContextTransferMode::Fresh,
        Some("Custom summary"),
    );
    assert!(out.is_empty());
}

#[test]
fn build_transfer_context_recent_caps_messages_and_chars_and_includes_artifacts() {
    let mut msgs = Vec::new();
    for i in 1..=40 {
        let role = if i % 2 == 1 { "user" } else { "assistant" };
        msgs.push(make_msg(role, &format!("Message number {}", i)));
    }
    // Raw tool stdout must be omitted.
    msgs.push(make_msg("tool", "SECRET_TOOL_STDOUT_OMIT"));

    // Older plan (should be superseded by latest plan).
    let old_plan = serde_json::to_string(&vec![PlanEntry {
        content: "Old step".to_string(),
        status: "completed".to_string(),
        priority: None,
    }])
    .unwrap();
    msgs.push(make_msg("plan", &old_plan));

    let latest_plan = serde_json::to_string(&vec![
        PlanEntry {
            content: "Add migration".to_string(),
            status: "completed".to_string(),
            priority: None,
        },
        PlanEntry {
            content: "Write tests".to_string(),
            status: "in_progress".to_string(),
            priority: None,
        },
    ])
    .unwrap();
    msgs.push(make_msg("plan", &latest_plan));

    // Multiple changes messages with overlapping file path to test deduplication.
    let changes_1 = serde_json::to_string(&vec![
        FileChangeEntry {
            path: "crates/helix-core/src/models.rs".to_string(),
            status: "modified".to_string(),
            added: 10,
            removed: 1,
            diff: String::new(),
            pruned: None,
            diff_omitted_reason: None,
        },
        FileChangeEntry {
            path: "crates/helix-core/src/db.rs".to_string(),
            status: "added".to_string(),
            added: 20,
            removed: 0,
            diff: String::new(),
            pruned: None,
            diff_omitted_reason: None,
        },
    ])
    .unwrap();
    let changes_2 = serde_json::to_string(&vec![FileChangeEntry {
        path: "crates/helix-core/src/db.rs".to_string(),
        status: "modified".to_string(),
        added: 5,
        removed: 2,
        diff: String::new(),
        pruned: None,
        diff_omitted_reason: None,
    }])
    .unwrap();
    msgs.push(make_msg("changes", &changes_1));
    msgs.push(make_msg("changes", &changes_2));

    // Trailing duplicate of current_user_prompt should be stripped.
    msgs.push(make_msg("user", "Continue now"));

    let out = build_transfer_context(&msgs, "Continue now", ContextTransferMode::Recent, None);

    // 30-message cap: message 1..10 excluded, 11..40 included.
    assert!(!out.contains("Message number 10\n"));
    assert!(out.contains("Message number 11"));
    assert!(out.contains("Message number 40"));
    assert!(!out.contains("SECRET_TOOL_STDOUT_OMIT"));
    assert!(!out.contains("User: Continue now"));

    // Latest plan only.
    assert!(out.contains("[Active Plan]"));
    assert!(!out.contains("Old step"));
    assert!(out.contains("- [completed] Add migration"));
    assert!(out.contains("- [in_progress] Write tests"));

    // Deduplicated modified files with latest status.
    assert!(out.contains("[Modified Files]"));
    assert!(out.contains("- crates/helix-core/src/models.rs (modified)"));
    assert!(out.contains("- crates/helix-core/src/db.rs (modified)"));
    assert_eq!(out.matches("crates/helix-core/src/db.rs").count(), 1);
    assert!(out.ends_with("[Current Message]\n"));

    // Also verify 24,000-char cap on large messages.
    let big_body = "x".repeat(10_000);
    let big_msgs = vec![
        make_msg("user", &format!("BIG1 {}", big_body)),
        make_msg("assistant", &format!("BIG2 {}", big_body)),
        make_msg("user", &format!("BIG3 {}", big_body)),
    ];
    let capped = build_transfer_context(&big_msgs, "next", ContextTransferMode::Recent, None);
    assert!(!capped.contains("BIG1 "));
    assert!(capped.contains("BIG2 "));
    assert!(capped.contains("BIG3 "));
}

#[test]
fn build_transfer_context_recent_anchors_from_latest_compaction_or_handoff() {
    let comp_completed = serde_json::to_string(&PersistedCompaction {
        compaction_id: "c-1".to_string(),
        status: "completed".to_string(),
        summary: Some("Compacted summary of early discussion.".to_string()),
        error: None,
        before_tokens: Some(50_000),
        after_tokens: Some(5_000),
    })
    .unwrap();
    let comp_failed = serde_json::to_string(&PersistedCompaction {
        compaction_id: "c-2".to_string(),
        status: "failed".to_string(),
        summary: None,
        error: Some("timeout".to_string()),
        before_tokens: None,
        after_tokens: None,
    })
    .unwrap();

    let msgs = vec![
        make_msg("user", "Ancient message before compaction"),
        make_msg("assistant", "Ancient reply before compaction"),
        make_msg("compaction", &comp_completed),
        make_msg("compaction", &comp_failed),
        make_msg("user", "Recent follow-up after compaction"),
    ];

    let out = build_transfer_context(&msgs, "New prompt", ContextTransferMode::Recent, None);
    assert!(!out.contains("Ancient message before compaction"));
    assert!(out.contains("[Prior Context Summary]\nCompacted summary of early discussion."));
    assert!(out.contains("User: Recent follow-up after compaction"));

    // Now add a handoff divider with a newer summary; it should become the new anchor.
    let handoff = serde_json::to_string(&HandoffDividerPayload {
        handoff_id: "h-2".to_string(),
        from_agent_name: Some("Agent A".to_string()),
        to_agent_name: Some("Agent B".to_string()),
        from_model: None,
        to_model: None,
        mode: ContextTransferMode::Compacted,
        message_count: 5,
        estimated_tokens: 1000,
        summary: Some("Newer handoff brief anchor.".to_string()),
    })
    .unwrap();
    let mut msgs2 = msgs;
    msgs2.push(make_msg("handoff", &handoff));
    msgs2.push(make_msg("user", "Post-handoff question"));

    let out2 = build_transfer_context(&msgs2, "Another prompt", ContextTransferMode::Recent, None);
    assert!(!out2.contains("Recent follow-up after compaction"));
    assert!(out2.contains("[Prior Context Summary]\nNewer handoff brief anchor."));
    assert!(out2.contains("User: Post-handoff question"));
}

#[test]
fn build_transfer_context_full_is_uncapped_and_includes_artifacts_and_anchor() {
    let comp = serde_json::to_string(&PersistedCompaction {
        compaction_id: "c-anchor".to_string(),
        status: "completed".to_string(),
        summary: Some("Anchor summary".to_string()),
        error: None,
        before_tokens: None,
        after_tokens: None,
    })
    .unwrap();

    let mut msgs = vec![
        make_msg("user", "Before anchor message"),
        make_msg("compaction", &comp),
    ];
    let pad = "a".repeat(800);
    for i in 1..=45 {
        let role = if i % 2 == 1 { "user" } else { "assistant" };
        msgs.push(make_msg(role, &format!("FullMsg {} {}", i, pad)));
    }
    let plan = serde_json::to_string(&vec![PlanEntry {
        content: "Ship v0.1.63".to_string(),
        status: "pending".to_string(),
        priority: None,
    }])
    .unwrap();
    msgs.push(make_msg("plan", &plan));

    let out = build_transfer_context(&msgs, "Go", ContextTransferMode::Full, None);
    assert!(!out.contains("Before anchor message"));
    assert!(out.contains("[Prior Context Summary]\nAnchor summary"));
    assert!(out.contains("FullMsg 1 "));
    assert!(out.contains("FullMsg 45 "));
    assert!(out.len() > 35_000);
    assert!(out.contains("[Active Plan]\n- [pending] Ship v0.1.63"));
}

#[test]
fn build_transfer_context_compacted_uses_summary_and_skips_raw_history() {
    let plan = serde_json::to_string(&vec![PlanEntry {
        content: "Verify tests".to_string(),
        status: "in_progress".to_string(),
        priority: None,
    }])
    .unwrap();
    let changes = serde_json::to_string(&vec![FileChangeEntry {
        path: "src/App.tsx".to_string(),
        status: "modified".to_string(),
        added: 4,
        removed: 1,
        diff: String::new(),
        pruned: None,
        diff_omitted_reason: None,
    }])
    .unwrap();
    let msgs = vec![
        make_msg("user", "Raw chat message that should be skipped"),
        make_msg("assistant", "Raw assistant reply that should be skipped"),
        make_msg("plan", &plan),
        make_msg("changes", &changes),
    ];

    let out = build_transfer_context(
        &msgs,
        "Proceed",
        ContextTransferMode::Compacted,
        Some("1. Goal: implement handoff\n2. Status: DB done"),
    );

    assert!(out.contains("[Session Handoff Summary]\n1. Goal: implement handoff\n2. Status: DB done"));
    assert!(!out.contains("Raw chat message that should be skipped"));
    assert!(!out.contains("Raw assistant reply that should be skipped"));
    assert!(out.contains("[Active Plan]\n- [in_progress] Verify tests"));
    assert!(out.contains("[Modified Files]\n- src/App.tsx (modified)"));
    assert!(out.ends_with("[Current Message]\n"));
}

#[tokio::test]
async fn generate_session_handoff_summary_uses_live_client_without_persisting_messages() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = AcpSessionManager::default();

    let agent = create_agent_connection(
        &db,
        "Agent A".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        None,
        "Handoff summary test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");

    // Seed two existing chat messages directly in DB.
    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, attachments, created_at) VALUES (?, ?, ?, ?, '[]', ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&session.id)
    .bind("user")
    .bind("Please refactor auth")
    .bind(Utc::now())
    .execute(&db)
    .await
    .unwrap();

    // Without a live client, generate_session_handoff_summary should return an error.
    let err = generate_session_handoff_summary(None, &db, &acp_manager, session.id.clone())
        .await
        .expect_err("expected error when disconnected");
    assert!(err.contains("No active agent session"));

    // Attach a live mock client.
    let transport = MockTransferTransport::new("Goal: Refactor auth.\nNext: Add unit tests.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent.id.clone(), transport.clone(), true, Vec::new()),
    );

    let summary = generate_session_handoff_summary(None, &db, &acp_manager, session.id.clone())
        .await
        .expect("generate handoff summary");
    assert_eq!(summary, "Goal: Refactor auth.\nNext: Add unit tests.");

    // Prompt was sent to live client, and NO new messages were persisted in SQLite.
    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains("Goal & Current Objective"));

    let persisted = list_messages_for_session(&db, session.id)
        .await
        .expect("list messages");
    assert_eq!(persisted.len(), 1);
    assert_eq!(persisted[0].content, "Please refactor auth");
}

#[tokio::test]
async fn switch_session_context_same_acp_native_compact_runs_in_place() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let agent = create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-claude" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        None,
        "Same-ACP compact test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");

    let transport =
        MockTransferTransport::with_compaction_summary("", "Native compact summary text.");
    acp_manager.probed_available_commands.lock().await.insert(
        agent.id.clone(),
        vec![AvailableCommand {
            name: "compact".to_string(),
            description: "Compact context".to_string(),
            input_hint: None,
        }],
    );
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(
            agent.id.clone(),
            transport.clone(),
            true,
            vec![model_config_option("claude-sonnet")],
        ),
    );

    let result = switch_session_context(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent.id.clone()),
        Some("model".to_string()),
        Some("claude-opus".to_string()),
        ContextTransferMode::Compacted,
        None,
    )
    .await
    .expect("switch_session_context native compact");

    assert!(result.used_native_compact);
    assert!(!transport.closed.load(Ordering::SeqCst));
    assert!(acp_manager.sessions.lock().await.contains_key(&session.id));
    assert_eq!(result.session.pending_context_mode, None);
    assert_eq!(result.session.pending_context_payload, None);

    // Verified /compact was dispatched and set_config_option was called in-place.
    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts, vec!["/compact".to_string()]);
    let cfg_calls = transport.config_calls.lock().unwrap().clone();
    assert_eq!(
        cfg_calls,
        vec![("model".to_string(), "claude-opus".to_string())]
    );

    // Verified handoff divider message was persisted with native compaction summary.
    assert_eq!(result.handoff_message.role, "handoff");
    let divider: HandoffDividerPayload =
        serde_json::from_str(&result.handoff_message.content).expect("parse handoff divider");
    assert_eq!(divider.mode, ContextTransferMode::Compacted);
    assert_eq!(divider.from_model.as_deref(), Some("claude-sonnet"));
    assert_eq!(divider.to_model.as_deref(), Some("claude-opus"));
    assert_eq!(
        divider.summary.as_deref(),
        Some("Native compact summary text.")
    );
}

#[tokio::test]
async fn switch_session_context_acp_switch_persists_pending_preserves_across_config_and_consumes_on_send_prompt()
{
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let project = create_project(
        &db,
        "Proj".to_string(),
        String::new(),
        String::new(),
        std::env::temp_dir().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let agent_a = create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "Gemini CLI".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");

    // Pre-populate probed options for Agent B so switch_session_context & set_session_config_option
    // don't need to spawn a real binary.
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), vec![model_config_option("claude-sonnet")]);

    let session = create_session(
        &db,
        Some(project.id.clone()),
        "ACP switch test".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");

    // Seed prior conversation messages.
    for (role, text) in [
        ("user", "Original user message in Agent A"),
        ("assistant", "Original assistant reply in Agent A"),
    ] {
        sqlx::query(
            "INSERT INTO messages (id, session_id, role, content, attachments, created_at) VALUES (?, ?, ?, ?, '[]', ?)",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(&session.id)
        .bind(role)
        .bind(text)
        .bind(Utc::now())
        .execute(&db)
        .await
        .unwrap();
    }

    // Attach live Agent A client that returns a handoff summary when compacted.
    let transport_a = MockTransferTransport::new("Compacted handoff brief from Agent A.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.id.clone(), transport_a.clone(), true, Vec::new()),
    );

    // Switch from Agent A -> Agent B in Compacted mode (auto-generating summary from Agent A).
    let switch_res = switch_session_context(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        Some("model".to_string()),
        Some("claude-opus".to_string()),
        ContextTransferMode::Compacted,
        None,
    )
    .await
    .expect("switch_session_context A -> B");

    assert!(!switch_res.used_native_compact);
    assert!(transport_a.closed.load(Ordering::SeqCst));
    assert!(!acp_manager.sessions.lock().await.contains_key(&session.id));
    assert_eq!(
        switch_res.session.agent_connection_id.as_deref(),
        Some(agent_b.id.as_str())
    );
    assert_eq!(switch_res.session.acp_session_id, None);
    assert_eq!(
        switch_res.session.pending_context_mode.as_deref(),
        Some("compacted")
    );
    assert_eq!(
        switch_res.session.pending_context_payload.as_deref(),
        Some("Compacted handoff brief from Agent A.")
    );
    assert_eq!(switch_res.handoff_message.role, "handoff");

    // Tweaking config options BEFORE sending the next prompt must preserve pending transfer.
    let updated_opts = set_session_config_option(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "model".to_string(),
        "claude-sonnet".to_string(),
    )
    .await
    .expect("set_session_config_option");
    assert_eq!(updated_opts[0].current_value, "claude-sonnet");

    let after_cfg = get_session(&db, session.id.clone())
        .await
        .expect("session after config change");
    assert_eq!(after_cfg.pending_context_mode.as_deref(), Some("compacted"));
    assert_eq!(
        after_cfg.pending_context_payload.as_deref(),
        Some("Compacted handoff brief from Agent A.")
    );

    // Now attach mock live Agent B client (context_sent = false, simulating fresh session/new)
    // and dispatch send_prompt.
    let transport_b = MockTransferTransport::new("Got it, continuing from brief.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_b.id.clone(), transport_b.clone(), false, Vec::new()),
    );

    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "Now finish step 2".to_string(),
        None,
    )
    .await
    .expect("send_prompt on Agent B");

    let prompts_b = transport_b.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts_b.len(), 1);
    assert!(prompts_b[0].contains("[Session Handoff Summary]\nCompacted handoff brief from Agent A."));
    assert!(!prompts_b[0].contains("Original user message in Agent A"));
    assert!(prompts_b[0].contains("Now finish step 2"));

    // Pending transfer fields must now be cleared in SQLite.
    let after_prompt = get_session(&db, session.id)
        .await
        .expect("session after send_prompt");
    assert_eq!(after_prompt.pending_context_mode, None);
    assert_eq!(after_prompt.pending_context_payload, None);
}

#[tokio::test]
async fn switch_session_context_fresh_skips_history_on_next_send_prompt() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let agent_a = create_agent_connection(
        &db,
        "Agent A".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "Agent B".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), Vec::new());

    let session = create_session(
        &db,
        None,
        "Fresh switch test".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");

    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, attachments, created_at) VALUES (?, ?, ?, ?, '[]', ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&session.id)
    .bind("user")
    .bind("Prior secret context that must not be sent")
    .bind(Utc::now())
    .execute(&db)
    .await
    .unwrap();

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Fresh,
        None,
        Some(false),
    )
    .await
    .expect("fresh switch");

    // The unanswered prior user message is detected, but replay is disabled for this test.
    assert!(switch_res.pending_request_detected);
    assert!(switch_res.pending_request_message_id.is_some());
    assert!(!switch_res.pending_request_replayed);
    assert_eq!(
        switch_res.pending_request_replay_reason.as_deref(),
        Some("pending request replay was disabled")
    );
    assert_eq!(switch_res.session.pending_context_mode.as_deref(), Some("fresh"));
    assert_eq!(switch_res.session.pending_context_payload, None);

    let transport_b = MockTransferTransport::new("Fresh reply");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_b.id.clone(), transport_b.clone(), false, Vec::new()),
    );

    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "Brand new topic".to_string(),
        None,
    )
    .await
    .expect("send_prompt fresh");

    let prompts_b = transport_b.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts_b.len(), 1);
    assert!(!prompts_b[0].contains("[Conversation History]"));
    assert!(!prompts_b[0].contains("Prior secret context that must not be sent"));
    assert!(prompts_b[0].contains("Brand new topic"));

    let after_prompt = get_session(&db, session.id)
        .await
        .expect("session after fresh prompt");
    assert_eq!(after_prompt.pending_context_mode, None);
    assert_eq!(after_prompt.pending_context_payload, None);
}

#[test]
fn build_transfer_context_deduplicates_teamwork_planner_goal_prompt() {
    let now = Utc::now();
    let goal = "Build a dark mode toggle\nwith persistence";
    let planner_prompt = helix_core::teamwork::engine::build_planner_prompt(
        goal,
        &helix_core::teamwork::TeamworkRunConfig::default(),
    );
    let auto_roles_prompt = helix_core::teamwork::engine::build_planner_prompt(
        goal,
        &helix_core::teamwork::TeamworkRunConfig {
            auto_roles: true,
            ..Default::default()
        },
    );

    // Fresh session containing only the persisted Teamwork goal user message -> empty transfer context
    let only_goal = vec![helix_core::models::Message {
        id: "m1".into(),
        session_id: "s1".into(),
        role: "user".into(),
        content: goal.into(),
        attachments: "[]".into(),
        visibility: helix_core::models::MESSAGE_VISIBILITY_VISIBLE.into(),
        metadata_json: None,
        created_at: now,
    }];
    assert_eq!(
        build_transfer_context(&only_goal, &planner_prompt, ContextTransferMode::Recent, None),
        ""
    );
    assert_eq!(
        build_transfer_context(
            &only_goal,
            &auto_roles_prompt,
            ContextTransferMode::Recent,
            None
        ),
        ""
    );

    // Session with earlier chat turns followed by the persisted Teamwork goal ->
    // keeps earlier turns, drops only the trailing goal duplicate
    let with_prior = vec![
        helix_core::models::Message {
            id: "m0".into(),
            session_id: "s1".into(),
            role: "user".into(),
            content: "We use Tailwind CSS".into(),
            attachments: "[]".into(),
            visibility: helix_core::models::MESSAGE_VISIBILITY_VISIBLE.into(),
            metadata_json: None,
            created_at: now,
        },
        helix_core::models::Message {
            id: "m0a".into(),
            session_id: "s1".into(),
            role: "assistant".into(),
            content: "Noted!".into(),
            attachments: "[]".into(),
            visibility: helix_core::models::MESSAGE_VISIBILITY_VISIBLE.into(),
            metadata_json: None,
            created_at: now,
        },
        helix_core::models::Message {
            id: "m1".into(),
            session_id: "s1".into(),
            role: "user".into(),
            content: goal.into(),
            attachments: "[]".into(),
            visibility: helix_core::models::MESSAGE_VISIBILITY_VISIBLE.into(),
            metadata_json: None,
            created_at: now,
        },
    ];
    let ctx = build_transfer_context(
        &with_prior,
        &planner_prompt,
        ContextTransferMode::Recent,
        None,
    );
    assert!(ctx.contains("We use Tailwind CSS"));
    assert!(ctx.contains("Noted!"));
    assert!(!ctx.contains("Build a dark mode toggle"));
}

fn make_handoff_message(summary: Option<&str>) -> Message {
    let payload = HandoffDividerPayload {
        handoff_id: uuid::Uuid::new_v4().to_string(),
        from_agent_name: Some("Agent A".to_string()),
        to_agent_name: Some("Agent B".to_string()),
        from_model: None,
        to_model: None,
        mode: ContextTransferMode::Compacted,
        message_count: 4,
        estimated_tokens: 400,
        summary: summary.map(ToString::to_string),
    };
    make_msg("handoff", &serde_json::to_string(&payload).unwrap())
}

fn make_completed_compaction_message(id: &str, summary: &str) -> Message {
    let comp = PersistedCompaction {
        compaction_id: id.to_string(),
        status: "completed".to_string(),
        summary: Some(summary.to_string()),
        error: None,
        before_tokens: Some(1000),
        after_tokens: Some(100),
    };
    make_msg("compaction", &serde_json::to_string(&comp).unwrap())
}

async fn seed_message(db: &Db, session_id: &str, role: &str, content: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO messages (id, session_id, role, content, attachments, created_at) VALUES (?, ?, ?, ?, '[]', ?)",
    )
    .bind(&id)
    .bind(session_id)
    .bind(role)
    .bind(content)
    .bind(Utc::now())
    .execute(db)
    .await
    .unwrap();
    id
}

async fn wait_until_sync(timeout: std::time::Duration, mut cond: impl FnMut() -> bool) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if cond() {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for condition"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

async fn wait_for_message(db: &Db, session_id: &str, role: &str, needle: &str) -> Vec<Message> {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let msgs = list_messages_for_session(db, session_id.to_string())
            .await
            .unwrap_or_default();
        if msgs
            .iter()
            .any(|m| m.role == role && m.content.contains(needle))
        {
            return msgs;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {} message containing {:?}",
            role,
            needle
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

async fn create_replay_agents(db: &Db) -> (String, String) {
    let agent_a = create_agent_connection(
        db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        db,
        "OMP".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    (agent_a.id, agent_b.id)
}

#[test]
fn validate_handoff_summary_rejects_failure_banners_and_bad_stop_reasons() {
    let credit_banner = "⚠ Your AI credits balance is too low to continue.";
    let err = validate_handoff_summary(credit_banner, Some("end_turn"), None)
        .expect_err("credit banner must be rejected");
    assert_eq!(err.code, "failure_text");
    assert_eq!(err.category, Some("credits"));
    assert!(err
        .message
        .contains("Outgoing agent returned an error instead of a handoff summary"));
    assert!(err.message.contains("Your AI credits balance is too low"));
    assert!(!err.reason.contains("credits balance is too low"));

    for (banner, category) in [
        (
            "⚠ Your AI credits balance is too low to continue.",
            "credits",
        ),
        (
            "Your AI credits balance is too low to continue.",
            "credits",
        ),
        ("AI credits balance is too low to continue.", "credits"),
        (
            "⚠ You have exceeded your quota for this plan",
            "quota",
        ),
        ("Your credits balance is too low to continue.", "credits"),
        (
            "Error: Your AI credits balance is too low to continue.",
            "credits",
        ),
        ("Warning: Your credit balance is too low", "credits"),
        (
            "!!! Error: Your AI credits balance is too low to continue.",
            "credits",
        ),
        ("You have reached your usage limit.", "quota"),
        ("Failed to generate response.", "provider_error"),
        ("Request failed with status 500", "provider_error"),
        ("You have exceeded your quota of 1000 requests.", "quota"),
        ("HTTP 429 Too Many Requests", "rate_limit"),
        ("HTTP 503 Service Unavailable", "provider_unavailable"),
        ("Authentication failed: please re-login", "auth"),
        ("Token expired, please re-authenticate", "auth"),
        ("Invalid model: unknown-model", "model_error"),
        ("API error: could not complete request", "provider_error"),
        ("Tool execution failed: exit code 1", "provider_error"),
        ("Rate limit exceeded; retries exhausted", "rate_limit"),
        ("Rate limit exceeded; retries are exhausted", "rate_limit"),
        (
            "Tool execution failed: tests failed with exit code 1",
            "provider_error",
        ),
        ("Tool execution failed: tests have failed", "provider_error"),
        ("Tool execution failed: tests are failing", "provider_error"),
        ("Request failed: tests failed", "provider_error"),
        ("Request failed: tests are failing", "provider_error"),
        ("Tool execution failed: passed=false", "provider_error"),
        ("Request failed: passed false", "provider_error"),
        ("Tool execution failed: passed: false", "provider_error"),
        ("Request failed: succeeded=false", "provider_error"),
        ("Tool execution failed: passed 0 tests", "provider_error"),
        ("Request failed: passed 0 tests", "provider_error"),
        (
            "Request failed: tests passed earlier after the retry the tool ultimately failed.",
            "provider_error",
        ),
        (
            "Request failed: prefixed by an error code",
            "provider_error",
        ),
        (
            "Request failed: response was fixed upstream but still failed with status 500",
            "provider_error",
        ),
        (
            "Rate limit exceeded; retry eventually succeeded, but then failed.",
            "rate_limit",
        ),
        (
            "Request failed: response was fixed, but still failed.",
            "provider_error",
        ),
        (
            "Request failed: I fixed it, but it still failed with status 500.",
            "provider_error",
        ),
        (
            "Rate limit exceeded; retry succeeded, but failed again.",
            "rate_limit",
        ),
        (
            "Rate limit exceeded; retry failed with exit code 1",
            "rate_limit",
        ),
        ("Request failed: retry eventually failed.", "provider_error"),
        (
            "Request failed: retry eventually passed 0 tests.",
            "provider_error",
        ),
        ("Request failed: retry passed zero tests.", "provider_error"),
    ] {
        let err = validate_handoff_summary(banner, Some("end_turn"), None)
            .expect_err("failure banner must be rejected");
        assert_eq!(err.code, "failure_text", "banner: {}", banner);
        assert_eq!(err.category, Some(category), "banner: {}", banner);
        assert!(err
            .message
            .contains("Outgoing agent returned an error instead of a handoff summary"));
    }

    // Non-end_turn stop reasons are rejected even when the text itself looks fine.
    for stop in ["error", "failed", "refusal", "cancelled", "max_tokens"] {
        let err = validate_handoff_summary("1. Goal: ship feature", Some(stop), None)
            .expect_err("bad stop reason must be rejected");
        assert_eq!(err.code, "stop_reason", "stop: {}", stop);
        assert!(err.message.contains(&format!("stopReason \"{}\"", stop)));
        assert!(err.reason.contains(&format!("stopReason \"{}\"", stop)));
    }
    assert_eq!(
        validate_handoff_summary(" 1. Goal: ship feature ", Some("END_TURN"), None).unwrap(),
        "1. Goal: ship feature"
    );
    assert_eq!(
        validate_handoff_summary("1. Goal: ship feature", None, None).unwrap(),
        "1. Goal: ship feature"
    );

    // Compaction error field is rejected.
    let err = validate_handoff_summary(
        "1. Goal: ship feature",
        Some("end_turn"),
        Some("compaction timed out"),
    )
    .expect_err("compaction error field must be rejected");
    assert_eq!(err.code, "error_field");
    assert!(err.message.contains("compaction timed out"));

    // Empty summaries are rejected.
    let err = validate_handoff_summary("   \n  ", Some("end_turn"), None)
        .expect_err("empty summary must be rejected");
    assert_eq!(err.code, "empty");
    assert!(err.message.contains("empty handoff summary"));

    // Exact banners must be rejected even when padded beyond the old 400-char/4-line cap.
    let long_padded = format!(
        "⚠ Your AI credits balance is too low to continue.\n{}",
        "Please upgrade your plan and add credits. ".repeat(20)
    );
    assert!(long_padded.chars().count() > 400);
    let err = validate_handoff_summary(&long_padded, Some("end_turn"), None)
        .expect_err("long padded credit banner must be rejected");
    assert_eq!(err.code, "failure_text");
    assert_eq!(err.category, Some("credits"));
    let multiline_padded = format!(
        "⚠ Your AI credits balance is too low to continue.\n{}",
        (1..=6)
            .map(|i| format!("Upgrade step {}: add credits.", i))
            .collect::<Vec<_>>()
            .join("\n")
    );
    assert!(multiline_padded.lines().filter(|l| !l.trim().is_empty()).count() > 4);
    let err = validate_handoff_summary(&multiline_padded, Some("end_turn"), None)
        .expect_err("multiline padded credit banner must be rejected");
    assert_eq!(err.code, "failure_text");
    assert_eq!(err.category, Some("credits"));

    // Structured briefs that mention failure-adjacent topics are not false positives.
    let structured = "1. Goal & Current Objective\nAdd retries to the API client and document rate limit behavior.\n\n2. Key Decisions & Constraints\nKeep public API stable.\n\n3. Files Modified / Relevant Paths\n- crates/helix-core/src/service.rs\n\n4. Current State & Open Next Steps\nFinish tests.";
    assert!(validate_handoff_summary(structured, Some("end_turn"), None).is_ok());
    assert!(validate_handoff_summary("Compacted handoff brief from Agent A.", None, None).is_ok());

    // Ordinary short summaries that merely mention failure-adjacent nouns must pass.
    for legit in [
        "Goal: finish the rate limit middleware and tests.",
        "Fixed invalid API key handling in the provider client.",
        "Rate limit exceeded handling was added with backoff.",
        "Invalid API key handling was fixed in the provider client.",
        "Quota exceeded handling now retries with exponential backoff.",
        "Quota exceeded: fixed by resetting the counter.",
        "Rate limit exceeded: added exponential backoff.",
        "Request failed handling was improved with retries.",
        "Failed to generate handling was improved with retries.",
        "Credits exhausted handling was improved with retries.",
        "Insufficient credits handling was improved with retry logic.",
        "Request failed due to a missing env var; I fixed it and reran the tests.",
        "Rate limit exceeded for 3 requests.\nI added backoff.",
        "HTTP 500 response was fixed by retrying.",
        "Request failed: retry succeeded.",
        "Rate limit exceeded; retry eventually succeeded.",
        "Rate limit exceeded; retry has succeeded.",
        "Rate limit exceeded; retry finally succeeded.",
        "Request failed: retry has succeeded.",
        "Request failed: I fixed the timeout bug.",
        "Request failed: I fixed the failing test.",
        "Rate limit exceeded for 3 requests; I fixed the failing test.",
        "Request failed: I added timeout handling.",
        "Tool execution failed: tests failed and I fixed it.",
        "Rate limit exceeded; retry failed and I fixed it.",
        "Request failed: retry succeeded after it failed twice.",
        "Request failed: retry failed once, then succeeded.",
        "Rate limit exceeded; retry failed once, then succeeded.",
        "Request failed: retry succeeded after the first attempt failed.",
        "Request failed: retry succeeded after the initial attempt failed.",
        "Request failed: retry passed.",
        "Request failed: retry is successful.",
        "Request failed: retry now successful.",
        "Request failed: retry finally worked.",
        "Request failed: second attempt succeeded.",
        "Request failed: the second attempt succeeded.",
        "Request failed: retry completed successfully.",
        "HTTP 500 response was fixed after an earlier attempt failed.",
        "HTTP 500 response was fixed after a previous retry failed.",
        "HTTP 500 response was fixed after an initial attempt failed.",
        "Request failed: response was fixed after an earlier attempt failed.",
        "Request failed: retry eventually passed.",
        "Request failed: retry eventually worked.",
        "Request failed: retry eventually completed successfully.",
        "Request failed: attempt eventually passed.",
        "Request failed: second attempt eventually passed.",
        "Request failed: retry has eventually succeeded.",
        "Rate limit exceeded; retry eventually passed.",
        "tests passed zero errors",
        "retry passed zero errors",
        "tests passed no errors",
        "Request failed: retry passed not only unit tests but also integration tests.",
        "Request failed: tests have not failed.",
    ] {
        assert!(
            validate_handoff_summary(legit, Some("end_turn"), None).is_ok(),
            "legitimate summary was false-positive rejected: {}",
            legit
        );
    }

    // A marker prefix followed by a pasted banner is not a valid degraded summary.
    let degraded = format!(
        "{}\nrate limit exceeded",
        DEGRADED_HANDOFF_SUMMARY_HEADER
    );
    assert_eq!(
        classify_summary_failure_text(&degraded),
        Some("rate_limit")
    );
    let err = validate_handoff_summary(&degraded, None, None)
        .expect_err("degraded summary containing an error banner must be rejected");
    assert_eq!(err.code, "failure_text");
    assert_eq!(err.category, Some("rate_limit"));

    // Our generated degraded summaries remain valid for anchors and payload reuse.
    let valid_degraded = build_degraded_handoff_summary(
        &[
            make_msg("user", "Prior request"),
            make_msg("assistant", "Prior reply"),
        ],
        "Outgoing agent returned an error instead of a handoff summary (credits)",
    );
    assert!(validate_handoff_summary(&valid_degraded, None, None).is_ok());

    // Arbitrary marker-prefixed text without the generated shape is rejected too.
    let malformed = format!("{}\nsome arbitrary text", DEGRADED_HANDOFF_SUMMARY_HEADER);
    let err = validate_handoff_summary(&malformed, None, None)
        .expect_err("malformed degraded summary must be rejected");
    assert_eq!(err.code, "invalid_degraded_summary");
    assert!(err.category.is_none());

    // A structurally valid degraded marker whose reason embeds an error banner is rejected.
    let poisoned_reason = format!(
        "{}\nAutomatic handoff summary was unavailable: ⚠ Your AI credits balance is too low to continue. Deterministic transcript excerpt follows.\n\n[Recent Transcript Excerpt]\nUser: hello",
        DEGRADED_HANDOFF_SUMMARY_HEADER
    );
    let err = validate_handoff_summary(&poisoned_reason, None, None)
        .expect_err("degraded summary reason containing a banner must be rejected");
    assert_eq!(err.code, "failure_text");
    assert_eq!(err.category, Some("credits"));

    // A banner embedded mid-line in metadata (not anchored at line start) is rejected too.
    let embedded_poisoned_reason = format!(
        "{}\nAutomatic handoff summary was unavailable: note: ⚠ Your AI credits balance is too low to continue. Deterministic transcript excerpt follows.\n\n[Recent Transcript Excerpt]\nUser: hello",
        DEGRADED_HANDOFF_SUMMARY_HEADER
    );
    let err = validate_handoff_summary(&embedded_poisoned_reason, None, None)
        .expect_err("embedded banner in degraded summary reason must be rejected");
    assert_eq!(err.code, "failure_text");
    assert_eq!(err.category, Some("credits"));

    // Generated degraded summaries may legitimately quote banner-like text inside the
    // transcript excerpt or the pending user request; only metadata/unlabelled header
    // content is scanned for banners.
    let excerpt_with_banner = vec![
        make_msg(
            "user",
            "Please debug this:\n⚠ Your AI credits balance is too low to continue.",
        ),
        make_msg("assistant", "Earlier healthy reply."),
        make_msg("user", "Follow up request"),
        make_msg("assistant", "⚠ Your AI credits balance is too low to continue."),
    ];
    let degraded = build_degraded_handoff_summary(
        &excerpt_with_banner,
        "Outgoing agent returned an error instead of a handoff summary (credits)",
    );
    assert!(degraded.contains("credits balance is too low"));
    assert!(
        validate_handoff_summary(&degraded, None, None).is_ok(),
        "generated degraded summary with banner in excerpt was self-rejected: {}",
        degraded
    );
    let pending_with_banner = vec![
        make_msg("user", "Earlier request"),
        make_msg("assistant", "Earlier reply."),
        make_msg(
            "user",
            "Please debug this:\n⚠ Your AI credits balance is too low to continue.",
        ),
    ];
    let degraded_pending = build_degraded_handoff_summary(
        &pending_with_banner,
        "Outgoing agent returned an error instead of a handoff summary (credits)",
    );
    assert!(degraded_pending.contains("[Pending User Request]"));
    assert!(degraded_pending.contains("credits balance is too low"));
    assert!(
        validate_handoff_summary(&degraded_pending, None, None).is_ok(),
        "generated degraded summary with banner in pending request was self-rejected: {}",
        degraded_pending
    );

    // The generated summary remains usable as a recent/full handoff anchor.
    let anchor_msgs = vec![
        make_handoff_message(Some(&degraded_pending)),
        make_msg("user", "Recent message after degraded handoff"),
        make_msg("assistant", "Recent reply."),
    ];
    for mode in [ContextTransferMode::Recent, ContextTransferMode::Full] {
        let out = build_transfer_context(&anchor_msgs, "Next prompt", mode, None);
        assert!(
            out.contains("[Prior Context Summary]\n"),
            "mode {:?} skipped valid degraded anchor: {}",
            mode,
            out
        );
        assert!(out.contains("Automatic handoff summary was unavailable:"));
        assert!(out.contains("Recent message after degraded handoff"));
    }
}

#[test]
fn legitimate_short_summaries_remain_valid_recent_and_full_anchors() {
    for summary in [
        "Goal: finish the rate limit middleware and tests.",
        "Fixed invalid API key handling in the provider client.",
    ] {
        let msgs = vec![
            make_msg("user", "History before handoff that should be skipped"),
            make_msg("assistant", "Old reply before handoff."),
            make_handoff_message(Some(summary)),
            make_msg("user", "Recent message after handoff"),
            make_msg("assistant", "Recent reply after handoff."),
        ];
        for mode in [ContextTransferMode::Recent, ContextTransferMode::Full] {
            let out = build_transfer_context(&msgs, "New prompt", mode, None);
            assert!(
                out.contains(&format!("[Prior Context Summary]\n{}", summary)),
                "mode {:?} skipped legitimate summary: {}; output: {}",
                mode,
                summary,
                out
            );
            assert!(out.contains("Recent message after handoff"));
            assert!(!out.contains("History before handoff"));
        }
    }
}

#[test]
fn build_degraded_handoff_summary_is_deterministic_and_includes_pending_request() {
    let poison = "⚠ Your AI credits balance is too low to continue.";
    let msgs = vec![
        make_msg("user", "Old user request"),
        make_msg("assistant", "Old assistant reply"),
        make_msg("user", "Pending request that failed"),
        make_msg("assistant", poison),
    ];
    let reason = "Outgoing agent returned an error instead of a handoff summary (credits)";
    let first = build_degraded_handoff_summary(&msgs, reason);
    let second = build_degraded_handoff_summary(&msgs, reason);
    assert_eq!(first, second);
    assert!(first.starts_with("[Degraded Handoff Summary]\n"));
    assert!(first.contains("[Recent Transcript Excerpt]\nUser: Old user request"));
    assert!(first.contains("Assistant: Old assistant reply"));
    assert!(first.contains("[Pending User Request]\nPending request that failed"));
    assert!(!first.contains("credits balance is too low"));
    assert!(!first.contains(poison));

    // A completed turn is not a pending request.
    let resolved = vec![
        make_msg("user", "Finished request"),
        make_msg("assistant", "Completed answer"),
    ];
    let resolved_summary = build_degraded_handoff_summary(&resolved, reason);
    assert!(!resolved_summary.contains("[Pending User Request]"));
    assert!(resolved_summary.contains("Assistant: Completed answer"));

    // Excerpt is bounded to the most recent messages.
    let many: Vec<Message> = (0..40)
        .map(|i| {
            let role = if i % 2 == 0 { "user" } else { "assistant" };
            make_msg(role, &format!("Bounded message {}", i))
        })
        .collect();
    let bounded = build_degraded_handoff_summary(&many, reason);
    assert!(bounded.contains("Bounded message 39"));
    assert!(!bounded.contains("Bounded message 0\n"));
    assert!(!bounded.contains("User: Bounded message 0"));
}

#[test]
fn build_transfer_context_recent_and_full_skip_poisoned_handoff_anchor() {
    let poison = "⚠ Your AI credits balance is too low to continue.";
    let msgs = vec![
        make_msg("user", "Ancient request before valid compaction"),
        make_msg("assistant", "Ancient reply before valid compaction"),
        make_completed_compaction_message("cmp-1", "Valid compaction summary of early work."),
        make_msg("user", "Recent request before the failed switch"),
        make_msg("assistant", "Recent good assistant reply"),
        make_handoff_message(Some(poison)),
        make_msg("user", "Pending workflows request that must survive"),
        make_msg("assistant", poison),
    ];

    for mode in [ContextTransferMode::Recent, ContextTransferMode::Full] {
        let out = build_transfer_context(&msgs, "New prompt", mode, None);
        assert!(
            out.contains("[Prior Context Summary]\nValid compaction summary of early work."),
            "mode {:?} lost the previous valid compaction anchor",
            mode
        );
        assert!(!out.contains("[Prior Context Summary]\n⚠"));
        assert!(!out.contains("[Prior Context Summary]\nYour AI credits"));
        assert!(out.contains("Recent good assistant reply"));
        assert!(out.contains("Pending workflows request that must survive"));
    }

    // With no earlier valid compaction, the poisoned handoff must not create a summary
    // block; raw history from the start of the conversation is included instead.
    let poisoned_only = vec![
        make_msg("user", "First request with useful context"),
        make_msg("assistant", "First good reply"),
        make_handoff_message(Some(poison)),
        make_msg("user", "Pending workflows request that must survive"),
        make_msg("assistant", poison),
    ];
    for mode in [ContextTransferMode::Recent, ContextTransferMode::Full] {
        let out = build_transfer_context(&poisoned_only, "New prompt", mode, None);
        assert!(
            !out.contains("[Prior Context Summary]"),
            "mode {:?} emitted a poisoned summary block",
            mode
        );
        assert!(out.contains("First request with useful context"));
        assert!(out.contains("First good reply"));
        assert!(out.contains("Pending workflows request that must survive"));
    }
}

#[test]
fn build_transfer_context_skips_invalid_compaction_anchor() {
    let poison = "⚠ Your AI credits balance is too low to continue.";
    let bad_compaction = PersistedCompaction {
        compaction_id: "cmp-bad".to_string(),
        status: "completed".to_string(),
        summary: Some(poison.to_string()),
        error: None,
        before_tokens: None,
        after_tokens: None,
    };
    let msgs = vec![
        make_msg("user", "Earlier important message"),
        make_msg("assistant", "Earlier reply"),
        make_msg(
            "compaction",
            &serde_json::to_string(&bad_compaction).unwrap(),
        ),
        make_msg("user", "Pending after bad compaction"),
    ];
    let out = build_transfer_context(&msgs, "Go", ContextTransferMode::Recent, None);
    assert!(!out.contains("[Prior Context Summary]"));
    assert!(!out.contains(poison));
    assert!(out.contains("Earlier important message"));
    assert!(out.contains("Pending after bad compaction"));
}

#[test]
fn build_transfer_context_compacted_replaces_error_payload_with_degraded_excerpt() {
    let poison = "⚠ Your AI credits balance is too low to continue.";
    let msgs = vec![
        make_msg("user", "Earlier context that should be preserved"),
        make_msg("assistant", "Earlier assistant answer"),
        make_msg("user", "Pending request after failure"),
        make_msg("assistant", poison),
    ];
    let out = build_transfer_context(&msgs, "Proceed", ContextTransferMode::Compacted, Some(poison));
    assert!(!out.contains("[Session Handoff Summary]\n⚠"));
    assert!(!out.contains(poison));
    assert!(out.contains("[Session Handoff Summary]\n[Degraded Handoff Summary]"));
    assert!(out.contains("Earlier context that should be preserved"));
    assert!(out.contains("Earlier assistant answer"));
    assert!(out.contains("[Pending User Request]\nPending request after failure"));
    assert!(out.ends_with("[Current Message]\n"));

    // When every stored anchor is poisoned and no custom summary is supplied, compacted
    // mode must still emit a deterministic transcript excerpt instead of a summary-less
    // payload with no history.
    let divider_only = vec![
        make_msg("user", "Before bad divider"),
        make_handoff_message(Some(poison)),
        make_msg("user", "After bad divider"),
    ];
    let out2 = build_transfer_context(&divider_only, "Go", ContextTransferMode::Compacted, None);
    assert!(out2.contains("[Session Handoff Summary]\n[Degraded Handoff Summary]"));
    assert!(out2.contains("User: Before bad divider"));
    assert!(out2.contains("[Pending User Request]\nAfter bad divider"));
    assert!(!out2.contains(poison));
    assert!(!out2.contains("credits balance is too low"));
}

#[tokio::test]
async fn generate_session_handoff_summary_degrades_invalid_summaries_and_errors_on_transport_failure()
{
    let db = init_memory_db().await.expect("init db");
    let acp_manager = AcpSessionManager::default();
    let agent = create_agent_connection(
        &db,
        "Agent A".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        None,
        "Degrade bad summary".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Pending request for the handoff").await;

    let cases: Vec<(Arc<MockTransferTransport>, &str, &str)> = vec![
        (
            MockTransferTransport::new("⚠ Your AI credits balance is too low to continue."),
            "Outgoing agent returned an error instead of a handoff summary",
            "credits balance is too low",
        ),
        (
            MockTransferTransport::with_stop_reason(
                "1. Goal: hidden summary.\n2. Next: add tests.",
                "error",
            ),
            "stopReason \"error\"",
            "hidden summary",
        ),
        (
            MockTransferTransport::new("   "),
            "Outgoing agent returned an empty handoff summary",
            "",
        ),
    ];

    for (transport, expected_reason, rejected_text) in cases {
        acp_manager.sessions.lock().await.insert(
            session.id.clone(),
            make_cached_session(agent.id.clone(), transport, true, Vec::new()),
        );
        let summary = generate_session_handoff_summary(None, &db, &acp_manager, session.id.clone())
            .await
            .expect("invalid generated summary should degrade for the review modal");
        assert!(
            summary.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER),
            "summary: {}",
            summary
        );
        assert!(summary.contains(expected_reason), "summary: {}", summary);
        assert!(
            summary.contains("[Pending User Request]\nPending request for the handoff"),
            "summary: {}",
            summary
        );
        if !rejected_text.is_empty() {
            assert!(
                !summary.contains(rejected_text),
                "summary leaked rejected text: {}",
                summary
            );
        }
    }

    // Genuine transport failures still return an error so the modal shows its fallback state.
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(
            agent.id.clone(),
            MockTransferTransport::failing_prompt("unused"),
            true,
            Vec::new(),
        ),
    );
    let err = generate_session_handoff_summary(None, &db, &acp_manager, session.id.clone())
        .await
        .expect_err("transport failure must surface as an error");
    assert!(
        err.contains("Failed to generate handoff summary from outgoing agent"),
        "unexpected error: {}",
        err
    );
}

#[tokio::test]
async fn switch_session_context_compacted_degrades_when_outgoing_agent_returns_credit_banner() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let poison = "⚠ Your AI credits balance is too low to continue.";

    let agent_a = create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "OMP".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), vec![model_config_option("claude-sonnet")]);

    let session = create_session(
        &db,
        None,
        "Credit banner handoff".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");
    for (role, text) in [
        ("user", "We use Tailwind CSS for styling"),
        ("assistant", "Noted. I have reviewed the design system."),
        (
            "user",
            "Pending workflows feature request from the user",
        ),
        ("assistant", poison),
    ] {
        seed_message(&db, &session.id, role, text).await;
    }

    let transport_a = MockTransferTransport::new(poison);
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.id.clone(), transport_a.clone(), true, Vec::new()),
    );
    let target_transport_b = MockTransferTransport::failing_prompt("unused");
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.id.clone(), target_transport_b.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("validation failure should degrade instead of erroring");

    // The failed outgoing agent must never be prompted for a summary; the target agent was
    // tried instead and its failure degraded deterministically.
    assert!(transport_a.prompts_received.lock().unwrap().is_empty());
    assert!(target_transport_b.closed.load(Ordering::SeqCst));
    assert!(switch_res.summary_degraded);
    let reason = switch_res
        .summary_degraded_reason
        .as_deref()
        .expect("degraded reason");
    assert!(
        reason.contains("the outgoing agent's last turn failed (failure banner (credits))"),
        "unexpected reason: {}",
        reason
    );
    assert!(reason.contains("the target agent failed"), "unexpected reason: {}", reason);
    assert!(!reason.contains("credits balance is too low"));

    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with("[Degraded Handoff Summary]"));
    assert!(payload.contains("[Pending User Request]\nPending workflows feature request from the user"));
    assert!(payload.contains("Noted. I have reviewed the design system."));
    assert!(payload.contains("We use Tailwind CSS for styling"));
    assert!(!payload.contains("credits balance is too low"));
    assert!(!payload.contains("⚠"));

    let divider: HandoffDividerPayload =
        serde_json::from_str(&switch_res.handoff_message.content).expect("parse divider");
    assert_eq!(divider.summary.as_deref(), Some(payload));

    let serialized = serde_json::to_value(&switch_res).expect("serialize result");
    assert_eq!(serialized["summaryDegraded"], true);
    assert!(serialized["summaryDegradedReason"].as_str().is_some());

    // Next prompt to Agent B carries the degraded excerpt + pending request, never the banner.
    let transport_b = MockTransferTransport::new("Continuing from excerpt.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_b.id.clone(), transport_b.clone(), false, Vec::new()),
    );
    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "Please implement it".to_string(),
        None,
    )
    .await
    .expect("send_prompt on Agent B");

    let prompts_b = transport_b.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts_b.len(), 1);
    assert!(prompts_b[0].contains("[Session Handoff Summary]\n[Degraded Handoff Summary]"));
    assert!(prompts_b[0].contains("[Pending User Request]\nPending workflows feature request from the user"));
    assert!(prompts_b[0].contains("Noted. I have reviewed the design system."));
    assert!(prompts_b[0].contains("Please implement it"));
    assert!(!prompts_b[0].contains("credits balance is too low"));
}

#[tokio::test]
async fn switch_session_context_compacted_degrades_on_error_stop_reason() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let agent_a = create_agent_connection(
        &db,
        "Agent A".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "Agent B".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), Vec::new());

    let session = create_session(
        &db,
        None,
        "Stop reason handoff".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");
    for (role, text) in [
        ("user", "Do the first part"),
        ("assistant", "First part done."),
        ("user", "Finish the second part"),
    ] {
        seed_message(&db, &session.id, role, text).await;
    }

    let rejected_summary = "1. Goal: hidden summary that must not persist";
    let transport_a =
        MockTransferTransport::with_stop_reason(rejected_summary, "error");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.id.clone(), transport_a, true, Vec::new()),
    );

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("error stop reason should degrade");

    assert!(switch_res.summary_degraded);
    let reason = switch_res
        .summary_degraded_reason
        .as_deref()
        .expect("degraded reason");
    assert!(reason.contains("stopReason \"error\""));
    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with("[Degraded Handoff Summary]"));
    assert!(payload.contains("[Pending User Request]\nFinish the second part"));
    assert!(!payload.contains(rejected_summary));
    assert_eq!(
        switch_res.session.pending_context_mode.as_deref(),
        Some("compacted")
    );
}

#[tokio::test]
async fn switch_session_context_compacted_override_with_degraded_summary_sets_flag() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let agent_a = create_agent_connection(
        &db,
        "Agent A".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "Agent B".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), Vec::new());

    let session = create_session(
        &db,
        None,
        "Degraded override switch".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");

    let degraded = build_degraded_handoff_summary(
        &[
            make_msg("user", "Pending request that failed"),
            make_msg("assistant", "⚠ Your AI credits balance is too low to continue."),
        ],
        "Outgoing agent returned an error instead of a handoff summary (credits)",
    );
    let reason = "Outgoing agent returned an error instead of a handoff summary (credits)";

    let switch_res = switch_session_context(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        Some(degraded.clone()),
    )
    .await
    .expect("switch with degraded override");

    assert!(switch_res.summary_degraded);
    assert_eq!(switch_res.summary_degraded_reason.as_deref(), Some(reason));
    assert_eq!(
        switch_res.session.pending_context_payload.as_deref(),
        Some(degraded.as_str())
    );
    let divider: HandoffDividerPayload =
        serde_json::from_str(&switch_res.handoff_message.content).expect("parse divider");
    assert_eq!(divider.summary.as_deref(), Some(degraded.as_str()));
}

#[tokio::test]
async fn switch_session_context_compacted_still_errors_on_transport_failure() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let agent_a = create_agent_connection(
        &db,
        "Agent A".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "Agent B".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), Vec::new());

    let session = create_session(
        &db,
        None,
        "Transport failure handoff".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Do the task").await;
    seed_message(&db, &session.id, "assistant", "In progress.").await;

    let transport_a = MockTransferTransport::failing_prompt("unused");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.id.clone(), transport_a, true, Vec::new()),
    );

    let err = switch_session_context(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
    )
    .await
    .expect_err("transport failure must still surface as an error");
    assert!(
        err.contains("Failed to generate handoff summary from outgoing agent"),
        "unexpected error: {}",
        err
    );

    let persisted = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    assert!(persisted.iter().all(|m| m.role != "handoff"));
    let after = get_session(&db, session.id)
        .await
        .expect("session after failure");
    assert_eq!(after.agent_connection_id.as_deref(), Some(agent_a.id.as_str()));
    assert_eq!(after.pending_context_payload, None);
}

#[tokio::test]
async fn switch_session_context_same_acp_native_compact_rejects_bad_summary_and_degrades() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let agent = create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-claude" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    acp_manager.probed_available_commands.lock().await.insert(
        agent.id.clone(),
        vec![AvailableCommand {
            name: "compact".to_string(),
            description: "Compact context".to_string(),
            input_hint: None,
        }],
    );

    let cases: Vec<(&str, Arc<MockTransferTransport>, &str, &str)> = vec![
        (
            "credit banner",
            MockTransferTransport::with_compaction_summary(
                "",
                "⚠ Your AI credits balance is too low to continue.",
            ),
            "Outgoing agent returned an error instead of a handoff summary",
            "credits balance is too low",
        ),
        (
            "error stop reason",
            MockTransferTransport::with_compaction_summary_and_stop_reason(
                "",
                "Native compact summary text.",
                "error",
            ),
            "stopReason \"error\"",
            "Native compact summary text.",
        ),
        (
            "compaction error field",
            MockTransferTransport::with_compaction_error(
                "",
                "Native compact summary text.",
                "compaction request rejected",
            ),
            "reported an error while producing a handoff summary",
            "Native compact summary text.",
        ),
    ];

    for (case_name, transport, expected_reason_part, rejected_text) in cases {
        let session = create_session(
            &db,
            None,
            format!("Native compact degrade: {}", case_name),
            Some(agent.id.clone()),
        )
        .await
        .expect("create session");
        for (role, text) in [
            ("user", "Implement the workflows generator"),
            ("assistant", "Added the schema parser."),
            ("user", "Now add per-stage model selection"),
        ] {
            seed_message(&db, &session.id, role, text).await;
        }
        acp_manager.sessions.lock().await.insert(
            session.id.clone(),
            make_cached_session(agent.id.clone(), transport.clone(), true, Vec::new()),
        );

        let result = switch_session_context_with_replay(
            None,
            &db,
            &acp_manager,
            session.id.clone(),
            Some(agent.id.clone()),
            None,
            None,
            ContextTransferMode::Compacted,
            None,
            Some(false),
        )
        .await
        .expect("native compact should degrade on invalid summary");

        assert!(result.used_native_compact, "case: {}", case_name);
        assert!(result.summary_degraded, "case: {}", case_name);
        let reason = result
            .summary_degraded_reason
            .as_deref()
            .expect("degraded reason");
        assert!(
            reason.contains(expected_reason_part),
            "case {}: unexpected reason: {}",
            case_name,
            reason
        );
        assert!(!transport.closed.load(Ordering::SeqCst), "case: {}", case_name);
        assert_eq!(result.session.pending_context_payload, None, "case: {}", case_name);

        let divider: HandoffDividerPayload =
            serde_json::from_str(&result.handoff_message.content).expect("parse divider");
        let summary = divider.summary.as_deref().expect("divider summary");
        assert!(
            summary.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER),
            "case {}: summary did not degrade: {}",
            case_name,
            summary
        );
        assert!(
            summary.contains("[Pending User Request]\nNow add per-stage model selection"),
            "case {}: pending request missing from degraded summary",
            case_name
        );
        assert!(
            summary.contains("Assistant: Added the schema parser."),
            "case {}: recent transcript missing from degraded summary",
            case_name
        );
        assert!(
            !summary.contains(rejected_text),
            "case {}: rejected summary text persisted: {}",
            case_name,
            summary
        );
        assert!(
            !summary.contains("credits balance is too low"),
            "case {}: error banner persisted: {}",
            case_name,
            summary
        );
    }
}

const VALID_TARGET_SUMMARY: &str = "1. Goal & Current Objective\n\
Implement the workflows feature request.\n\
2. Key Decisions & Constraints\n\
Keep Tailwind styling consistent.\n\
3. Files Modified / Relevant Paths\n\
- src/App.tsx\n\
4. Current State & Open Next Steps\n\
Implement the pending workflows request.";

#[tokio::test]
async fn switch_session_context_compacted_target_summarizes_when_source_turn_failed_with_credit_banner()
{
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let poison = "⚠ Your AI credits balance is too low to continue.";

    let agent_a = create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "OMP".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), vec![model_config_option("claude-sonnet")]);

    let session = create_session(
        &db,
        None,
        "Target summary credit banner".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");
    for (role, text) in [
        ("user", "We use Tailwind CSS for styling"),
        ("assistant", "Noted. I have reviewed the design system."),
        (
            "user",
            "Pending workflows feature request from the user",
        ),
        ("assistant", poison),
    ] {
        seed_message(&db, &session.id, role, text).await;
    }

    // A valid source reply is reactor-only: if the exhausted source were prompted we would
    // wrongly persist "Source summary that must not be used.".
    let source_transport = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.id.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_transport = MockTransferTransport::new(VALID_TARGET_SUMMARY);
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.id.clone(), target_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("switch to target summarizer");

    assert!(!switch_res.summary_degraded);
    assert_eq!(switch_res.summary_degraded_reason, None);
    assert!(switch_res.pending_request_detected);
    assert!(!switch_res.pending_request_replayed);

    // Outgoing failed source was never prompted and is torn down by the switch.
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
    assert!(source_transport.closed.load(Ordering::SeqCst));

    // Target one-shot session ran once with a transcript-grounded prompt and was torn down.
    assert_eq!(target_transport.initialize_calls.load(Ordering::SeqCst), 1);
    assert_eq!(target_transport.session_new_calls.load(Ordering::SeqCst), 1);
    let target_prompts = target_transport.prompts_received.lock().unwrap().clone();
    assert_eq!(target_prompts.len(), 1);
    assert!(target_prompts[0].contains("Goal & Current Objective"));
    assert!(target_prompts[0].contains("[Conversation Transcript]"));
    assert!(target_prompts[0].contains("Noted. I have reviewed the design system."));
    assert!(target_prompts[0].contains("Pending workflows feature request from the user"));
    assert!(target_prompts[0].contains("[Pending User Request]"));
    assert!(!target_prompts[0].contains("credits balance is too low"));
    assert!(target_transport.closed.load(Ordering::SeqCst));

    // No dangling cached session/client remains after the switch.
    assert!(acp_manager.sessions.lock().await.is_empty());

    let expected_payload = format!(
        "{}\n\n[Pending User Request]\nPending workflows feature request from the user",
        VALID_TARGET_SUMMARY
    );
    assert_eq!(
        switch_res.session.pending_context_payload.as_deref(),
        Some(expected_payload.as_str())
    );
    let divider: HandoffDividerPayload =
        serde_json::from_str(&switch_res.handoff_message.content).expect("parse divider");
    assert_eq!(divider.summary.as_deref(), Some(expected_payload.as_str()));
}

#[tokio::test]
async fn switch_session_context_compacted_target_summarizes_when_completion_state_failed() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let poison = "⚠ Your AI credits balance is too low to continue.";

    let agent_a = create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "OMP".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), vec![model_config_option("claude-sonnet")]);

    let session = create_session(
        &db,
        None,
        "Target summary completion state".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");
    for (role, text) in [
        ("user", "Earlier request that succeeded"),
        ("assistant", "Earlier reply completed normally."),
        ("user", "Now finish the remaining half"),
    ] {
        seed_message(&db, &session.id, role, text).await;
    }
    // Last assistant content looks healthy, but the recorded terminal completion says the
    // turn exhausted credits. Detection must rely on completion_state.
    record_session_completion(
        &acp_manager,
        &db,
        &session.id,
        "credits_exceeded",
        Some(poison),
        Some("credits"),
    )
    .await;

    let source_transport = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.id.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_transport = MockTransferTransport::new(VALID_TARGET_SUMMARY);
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.id.clone(), target_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("switch to target summarizer");

    assert!(!switch_res.summary_degraded);
    assert_eq!(switch_res.summary_degraded_reason, None);
    assert!(switch_res.pending_request_detected);
    assert!(!switch_res.pending_request_replayed);
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
    assert!(source_transport.closed.load(Ordering::SeqCst));
    assert_eq!(target_transport.prompts_received.lock().unwrap().len(), 1);
    assert!(target_transport.closed.load(Ordering::SeqCst));
    assert!(acp_manager.sessions.lock().await.is_empty());
    let expected_payload = format!(
        "{}\n\n[Pending User Request]\nNow finish the remaining half",
        VALID_TARGET_SUMMARY
    );
    assert_eq!(
        switch_res.session.pending_context_payload.as_deref(),
        Some(expected_payload.as_str())
    );
}

#[tokio::test]
async fn switch_session_context_compacted_target_failure_degrades_to_transcript_excerpt() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let poison = "⚠ Your AI credits balance is too low to continue.";

    let agent_a = create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "OMP".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), vec![model_config_option("claude-sonnet")]);

    let cases: Vec<(&str, Arc<MockTransferTransport>, &str)> = vec![
        (
            "transport error",
            MockTransferTransport::failing_prompt("unused"),
            "the target agent failed",
        ),
        (
            "invalid target summary",
            MockTransferTransport::new(poison),
            "the target agent returned an unusable handoff summary",
        ),
    ];

    for (case_name, target_transport, expected_reason_part) in cases {
        let session = create_session(
            &db,
            None,
            format!("Target failure degrade: {}", case_name),
            Some(agent_a.id.clone()),
        )
        .await
        .expect("create session");
        for (role, text) in [
            ("user", "We use Tailwind CSS for styling"),
            ("assistant", "Noted. I have reviewed the design system."),
            (
                "user",
                "Pending workflows feature request from the user",
            ),
            ("assistant", poison),
        ] {
            seed_message(&db, &session.id, role, text).await;
        }

        let source_transport =
            MockTransferTransport::new("Source summary that must not be used.");
        acp_manager.sessions.lock().await.insert(
            session.id.clone(),
            make_cached_session(agent_a.id.clone(), source_transport.clone(), true, Vec::new()),
        );
        acp_manager
            .target_summary_transports
            .lock()
            .await
            .insert(agent_b.id.clone(), target_transport.clone());

        let switch_res = switch_session_context_with_replay(
            None,
            &db,
            &acp_manager,
            session.id.clone(),
            Some(agent_b.id.clone()),
            None,
            None,
            ContextTransferMode::Compacted,
            None,
            Some(false),
        )
        .await
        .expect("target failure should degrade instead of erroring");

        assert!(
            source_transport.prompts_received.lock().unwrap().is_empty(),
            "case {}: source was prompted",
            case_name
        );
        assert!(target_transport.closed.load(Ordering::SeqCst), "case {}", case_name);
        assert!(acp_manager.sessions.lock().await.is_empty(), "case {}", case_name);
        assert!(switch_res.summary_degraded, "case {}", case_name);
        let reason = switch_res
            .summary_degraded_reason
            .as_deref()
            .expect("degraded reason");
        assert!(
            reason.contains("the outgoing agent's last turn failed (failure banner (credits))"),
            "case {}: unexpected reason: {}",
            case_name,
            reason
        );
        assert!(
            reason.contains(expected_reason_part),
            "case {}: unexpected reason: {}",
            case_name,
            reason
        );
        assert!(
            !reason.contains("credits balance is too low"),
            "case {}: raw banner leaked into reason: {}",
            case_name,
            reason
        );

        let payload = switch_res
            .session
            .pending_context_payload
            .as_deref()
            .expect("pending payload");
        assert!(
            payload.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER),
            "case {}: payload: {}",
            case_name,
            payload
        );
        assert!(
            payload.contains("[Pending User Request]\nPending workflows feature request from the user"),
            "case {}: pending request missing",
            case_name
        );
        assert!(
            payload.contains("Assistant: Noted. I have reviewed the design system."),
            "case {}: transcript excerpt missing",
            case_name
        );
        assert!(
            payload.contains("User: We use Tailwind CSS for styling"),
            "case {}: older user message missing",
            case_name
        );
        assert!(!payload.contains(poison), "case {}", case_name);
        assert!(!payload.contains("credits balance is too low"), "case {}", case_name);

        let divider: HandoffDividerPayload =
            serde_json::from_str(&switch_res.handoff_message.content).expect("parse divider");
        assert_eq!(divider.summary.as_deref(), Some(payload), "case {}", case_name);
    }
}

#[tokio::test]
async fn switch_session_context_compacted_target_timeout_degrades_with_flag() {
    let db = init_memory_db().await.expect("init db");
    let mut manager = AcpSessionManager::default();
    manager.target_summary_timeouts = TargetSummaryTimeouts {
        connect: std::time::Duration::from_millis(500),
        open_session: std::time::Duration::from_millis(500),
        prompt: std::time::Duration::from_millis(50),
    };
    let acp_manager = Arc::new(manager);
    let poison = "⚠ Your AI credits balance is too low to continue.";

    let agent_a = create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "OMP".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), vec![model_config_option("claude-sonnet")]);

    let session = create_session(
        &db,
        None,
        "Target timeout degrade".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");
    for (role, text) in [
        ("user", "Do the first part"),
        ("assistant", "First part done."),
        ("user", "Finish the second part"),
        ("assistant", poison),
    ] {
        seed_message(&db, &session.id, role, text).await;
    }

    let source_transport = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.id.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_transport = MockTransferTransport::with_prompt_delay("Late target summary", 10_000);
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.id.clone(), target_transport.clone());

    let started = std::time::Instant::now();
    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("target timeout should degrade instead of erroring");
    assert!(
        started.elapsed() < std::time::Duration::from_secs(2),
        "target summarizer was not bounded by its prompt timeout"
    );

    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
    assert!(target_transport.closed.load(Ordering::SeqCst));
    assert!(acp_manager.sessions.lock().await.is_empty());
    assert!(switch_res.summary_degraded);
    let reason = switch_res
        .summary_degraded_reason
        .as_deref()
        .expect("degraded reason");
    assert!(reason.contains("the target agent timed out"), "reason: {}", reason);
    assert!(!reason.contains("credits balance is too low"));

    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER));
    assert!(payload.contains("[Pending User Request]\nFinish the second part"));
    assert!(payload.contains("Assistant: First part done."));
    assert!(!payload.contains(poison));
}

#[tokio::test]
async fn switch_session_context_compacted_healthy_source_keeps_source_summary_path() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let agent_a = create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    let agent_b = create_agent_connection(
        &db,
        "OMP".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-b" }).to_string(),
        None,
    )
    .await
    .expect("create agent B");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.id.clone(), vec![model_config_option("claude-sonnet")]);

    let session = create_session(
        &db,
        None,
        "Healthy source summary".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");
    for (role, text) in [
        ("user", "Earlier request"),
        ("assistant", "All requested work is complete."),
    ] {
        seed_message(&db, &session.id, role, text).await;
    }
    record_session_completion(&acp_manager, &db, &session.id, "completed", None, None).await;

    let source_transport = MockTransferTransport::new("Source-generated handoff brief.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.id.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_transport = MockTransferTransport::new(VALID_TARGET_SUMMARY);
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.id.clone(), target_transport.clone());

    let switch_res = switch_session_context(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
    )
    .await
    .expect("healthy source switch");

    assert!(!switch_res.summary_degraded);
    assert_eq!(switch_res.summary_degraded_reason, None);
    let source_prompts = source_transport.prompts_received.lock().unwrap().clone();
    assert_eq!(source_prompts.len(), 1);
    assert!(source_prompts[0].contains("Goal & Current Objective"));
    assert!(source_transport.closed.load(Ordering::SeqCst));

    // Healthy source: target agent is never spawned or torn down.
    assert_eq!(target_transport.initialize_calls.load(Ordering::SeqCst), 0);
    assert_eq!(target_transport.session_new_calls.load(Ordering::SeqCst), 0);
    assert!(target_transport.prompts_received.lock().unwrap().is_empty());
    assert!(!target_transport.closed.load(Ordering::SeqCst));
    assert!(acp_manager.sessions.lock().await.is_empty());

    assert_eq!(
        switch_res.session.pending_context_payload.as_deref(),
        Some("Source-generated handoff brief.")
    );
    assert!(!switch_res.pending_request_detected);
    assert!(!switch_res.pending_request_replayed);
    assert_eq!(switch_res.pending_request_message_id, None);
    assert_eq!(switch_res.pending_request_replay_reason, None);
}

#[tokio::test]
async fn generate_session_handoff_summary_does_not_prompt_failed_source() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = AcpSessionManager::default();
    let poison = "⚠ Your AI credits balance is too low to continue.";

    let agent = create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        None,
        "Preview failed source".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");
    for (role, text) in [
        ("user", "We use Tailwind CSS for styling"),
        ("assistant", "Noted."),
        ("user", "Pending workflows feature request"),
        ("assistant", poison),
    ] {
        seed_message(&db, &session.id, role, text).await;
    }

    let source_transport = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent.id.clone(), source_transport.clone(), true, Vec::new()),
    );

    let summary = generate_session_handoff_summary(None, &db, &acp_manager, session.id.clone())
        .await
        .expect("failed source preview should degrade");

    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
    assert!(summary.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER));
    assert!(summary.contains("the outgoing agent's last turn failed (failure banner (credits))"));
    assert!(summary.contains("[Pending User Request]\nPending workflows feature request"));
    assert!(summary.contains("Noted."));
    assert!(!summary.contains(poison));
    assert!(!summary.contains("credits balance is too low"));
    assert_eq!(source_transport.prompts_received.lock().unwrap().len(), 0);
}

#[test]
fn build_transfer_context_handles_pending_requests_across_modes_without_duplication() {
    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Pending workflows feature request that must survive";

    // 1) Compacted with a valid agent summary lacking a pending section: append it once.
    let msgs = vec![
        make_msg("user", "Earlier theme decision"),
        make_msg("assistant", "Noted the theme decision."),
        make_msg("user", pending),
        make_msg("assistant", poison),
    ];
    let out = build_transfer_context(
        &msgs,
        "Proceed",
        ContextTransferMode::Compacted,
        Some("1. Goal: ship workflows\n2. Next: add tests"),
    );
    assert!(out.contains("[Session Handoff Summary]\n1. Goal: ship workflows\n2. Next: add tests"));
    assert!(out.contains(&format!("[Pending User Request]\n{}", pending)));
    assert_eq!(out.matches("[Pending User Request]").count(), 1);
    assert_eq!(out.matches(pending).count(), 1);

    // 2) Compacted with a degraded summary already containing the pending section: no dupe.
    let degraded = build_degraded_handoff_summary(
        &msgs,
        "Outgoing agent returned an error instead of a handoff summary (credits)",
    );
    let out = build_transfer_context(
        &msgs,
        "Proceed",
        ContextTransferMode::Compacted,
        Some(&degraded),
    );
    assert_eq!(out.matches("[Pending User Request]").count(), 1);
    assert_eq!(out.matches(pending).count(), 1);
    assert!(!out.contains(poison));
    assert!(!out.contains("credits balance is too low"));

    // 3) Compacted orphan (no summary/anchor): the pending request is still transferred.
    let out = build_transfer_context(&msgs, "Proceed", ContextTransferMode::Compacted, None);
    assert!(!out.contains("[Session Handoff Summary]"));
    assert!(out.contains(&format!("[Pending User Request]\n{}", pending)));
    assert_eq!(out.matches("[Pending User Request]").count(), 1);
    assert!(out.ends_with("[Current Message]\n"));

    // 4) Recent/full raw history already contains the pending message: no duplicate section.
    for mode in [ContextTransferMode::Recent, ContextTransferMode::Full] {
        let out = build_transfer_context(&msgs, "Proceed", mode, None);
        assert!(out.contains(&format!("User: {}", pending)), "mode {:?}", mode);
        assert!(!out.contains("[Pending User Request]"), "mode {:?}", mode);
        assert_eq!(out.matches(pending).count(), 1, "mode {:?}", mode);
    }

    // 5) A valid handoff anchor after the failed turn omits it from raw history:
    // the explicit `[Pending User Request]` section must be added.
    let handoff = make_handoff_message(Some("Valid handoff summary after the failed turn."));
    let msgs_with_anchor = vec![
        make_msg("user", "Older request"),
        make_msg("assistant", "Older reply"),
        make_msg("user", pending),
        make_msg("assistant", poison),
        handoff,
    ];
    for mode in [ContextTransferMode::Recent, ContextTransferMode::Full] {
        let out = build_transfer_context(&msgs_with_anchor, "Proceed", mode, None);
        assert!(
            out.contains("[Prior Context Summary]\nValid handoff summary after the failed turn."),
            "mode {:?}",
            mode
        );
        assert!(
            out.contains(&format!("[Pending User Request]\n{}", pending)),
            "mode {:?} dropped the pending request from the transferred context",
            mode
        );
        assert_eq!(out.matches("[Pending User Request]").count(), 1, "mode {:?}", mode);
    }

    // 6) When the current prompt IS the pending request, no duplicate section is added.
    for mode in [
        ContextTransferMode::Compacted,
        ContextTransferMode::Recent,
        ContextTransferMode::Full,
    ] {
        let out = build_transfer_context(
            &msgs,
            pending,
            mode,
            Some("1. Goal: ship workflows\n2. Next: add tests"),
        );
        assert!(!out.contains("[Pending User Request]"), "mode {:?}", mode);
    }
}

#[tokio::test]
async fn pending_request_detection_handles_credit_banner_with_and_without_completion_state() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Pending workflows feature request from the user";

    struct Case {
        name: &'static str,
        messages: Vec<(&'static str, &'static str)>,
        completion: Option<(&'static str, Option<&'static str>, Option<&'static str>)>,
        expect_pending: bool,
    }
    let cases = vec![
        Case {
            name: "exact credit banner without completion state",
            messages: vec![
                ("user", "Earlier theme decision"),
                ("assistant", "Noted the theme."),
                ("user", pending),
                ("assistant", poison),
            ],
            completion: None,
            expect_pending: true,
        },
        Case {
            name: "exact credit banner with credits_exceeded completion state",
            messages: vec![
                ("user", "Earlier theme decision"),
                ("assistant", "Noted the theme."),
                ("user", pending),
                ("assistant", poison),
            ],
            completion: Some(("credits_exceeded", Some(poison), Some("credits"))),
            expect_pending: true,
        },
        Case {
            name: "no assistant reply with credits completion state",
            messages: vec![
                ("user", "Earlier theme decision"),
                ("assistant", "Noted the theme."),
                ("user", pending),
            ],
            completion: Some(("credits_exceeded", Some(poison), Some("credits"))),
            expect_pending: true,
        },
        Case {
            name: "completion failure with partial assistant content",
            messages: vec![
                ("user", "Earlier theme decision"),
                ("assistant", "Noted the theme."),
                ("user", pending),
                ("assistant", "Working on the migration now..."),
            ],
            completion: Some(("credits_exceeded", Some("credits exhausted"), Some("credits"))),
            expect_pending: true,
        },
        Case {
            name: "healthy completed assistant reply is not pending",
            messages: vec![
                ("user", "Earlier theme decision"),
                ("assistant", "Noted the theme."),
                ("user", pending),
                ("assistant", "Implemented the per-stage model selection and tests."),
            ],
            completion: Some(("completed", None, None)),
            expect_pending: false,
        },
        Case {
            name: "normal reply mentioning rate limits is not an error banner",
            messages: vec![
                ("user", pending),
                ("assistant", "I added rate limit handling and retry backoff to the API client."),
            ],
            completion: Some(("completed", None, None)),
            expect_pending: false,
        },
        Case {
            name: "explicitly cancelled turn without reply is not replayed",
            messages: vec![("user", pending)],
            completion: Some(("cancelled", None, Some("user_cancel"))),
            expect_pending: false,
        },
    ];

    for case in cases {
        let session = create_session(
            &db,
            None,
            format!("Pending detect: {}", case.name),
            Some(agent_a.clone()),
        )
        .await
        .expect("create session");
        let mut last_user_id = None;
        for (role, text) in &case.messages {
            let id = seed_message(&db, &session.id, role, text).await;
            if *role == "user" {
                last_user_id = Some(id);
            }
        }
        if let Some((state, error, category)) = case.completion {
            record_session_completion(&acp_manager, &db, &session.id, state, error, category).await;
        }

        let switch_res = switch_session_context_with_replay(
            None,
            &db,
            &acp_manager,
            session.id.clone(),
            Some(agent_b.clone()),
            None,
            None,
            ContextTransferMode::Recent,
            None,
            Some(false),
        )
        .await
        .expect("switch for pending detection");

        assert_eq!(
            switch_res.pending_request_detected, case.expect_pending,
            "case '{}': detected mismatch",
            case.name
        );
        assert!(!switch_res.pending_request_replayed, "case '{}'", case.name);
        if case.expect_pending {
            assert_eq!(
                switch_res.pending_request_message_id.as_deref(),
                last_user_id.as_deref(),
                "case '{}': pending message id mismatch",
                case.name
            );
            assert_eq!(
                switch_res.pending_request_replay_reason.as_deref(),
                Some("pending request replay was disabled"),
                "case '{}'",
                case.name
            );
        } else {
            assert_eq!(switch_res.pending_request_message_id, None, "case '{}'", case.name);
            assert_eq!(switch_res.pending_request_replay_reason, None, "case '{}'", case.name);
        }
    }
}

#[tokio::test]
async fn switch_session_context_replays_pending_request_once_and_manual_resend_does_not_replay_again()
{
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), vec![model_config_option("claude-sonnet")]);

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Pending workflows feature request from the user";
    let session = create_session(
        &db,
        None,
        "Replay once".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "We use Tailwind CSS for styling").await;
    seed_message(&db, &session.id, "assistant", "Noted. I have reviewed the design system.").await;
    let pending_id = seed_message(&db, &session.id, "user", pending).await;
    seed_message(&db, &session.id, "assistant", poison).await;

    let source_transport = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_summary_transport = MockTransferTransport::new(VALID_TARGET_SUMMARY);
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), target_summary_transport.clone());
    let replay_transport = MockTransferTransport::new("Replayed answer.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("switch with default replay");

    assert!(!switch_res.summary_degraded);
    assert!(switch_res.pending_request_detected);
    assert_eq!(
        switch_res.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(switch_res.pending_request_replayed);
    let reason = switch_res
        .pending_request_replay_reason
        .as_deref()
        .expect("replay reason");
    assert!(reason.contains("dispatched"), "reason: {}", reason);

    // Even though the target-generated summary omitted the pending request, the persisted
    // handoff payload carries it exactly once.
    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with(VALID_TARGET_SUMMARY));
    assert!(payload.contains(&format!("[Pending User Request]\n{}", pending)));
    assert_eq!(payload.matches("[Pending User Request]").count(), 1);
    let divider: HandoffDividerPayload =
        serde_json::from_str(&switch_res.handoff_message.content).expect("parse divider");
    assert_eq!(divider.summary.as_deref(), Some(payload));

    // Summarizer path unchanged: exhausted source never prompted, target summarised once.
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
    assert_eq!(
        target_summary_transport
            .prompts_received
            .lock()
            .unwrap()
            .len(),
        1
    );
    assert!(target_summary_transport.closed.load(Ordering::SeqCst));
    assert_eq!(
        target_summary_transport
            .initialize_calls
            .load(Ordering::SeqCst),
        1
    );

    // Replay is dispatched through the normal prompt path to the new agent, exactly once.
    wait_until_sync(std::time::Duration::from_secs(30), || {
        replay_transport.prompts_received.lock().unwrap().len() == 1
    })
    .await;
    let replay_prompts = replay_transport.prompts_received.lock().unwrap().clone();
    assert!(replay_prompts[0].contains(HANDOFF_REPLAY_PROMPT_PREFIX));
    assert!(replay_prompts[0].contains(pending));
    assert!(replay_prompts[0].contains("[Session Handoff Summary]\n"));
    assert_eq!(replay_prompts[0].matches("[Pending User Request]").count(), 1);
    assert!(!replay_prompts[0].contains("credits balance is too low"));
    assert_eq!(
        replay_transport.initialize_calls.load(Ordering::SeqCst),
        1
    );
    assert_eq!(
        replay_transport.session_new_calls.load(Ordering::SeqCst),
        1
    );

    // The replay turn persists its assistant reply and consumes the pending context.
    let msgs = wait_for_message(&db, &session.id, "assistant", "Replayed answer.").await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let current = get_session(&db, session.id.clone())
            .await
            .expect("session after replay");
        if current.pending_context_mode.is_none() && current.pending_context_payload.is_none() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for replay to consume pending context"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }

    // Durable replay-once marker is recorded on the original pending user message.
    let pending_msg = msgs
        .iter()
        .find(|m| m.id == pending_id)
        .expect("pending message still persisted");
    let meta: Value = serde_json::from_str(
        pending_msg
            .metadata_json
            .as_deref()
            .expect("pending replay metadata"),
    )
    .expect("metadata json");
    assert!(
        meta.get("handoffReplay").is_some(),
        "missing handoffReplay marker: {}",
        meta
    );

    // Manual resend is a new explicit turn: one extra prompt, no extra auto-replay.
    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        pending.to_string(),
        None,
    )
    .await
    .expect("manual resend");
    let prompts = replay_transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 2, "manual resend must not trigger a second auto-replay");
    assert_eq!(prompts[1].trim(), pending);
    assert!(!prompts[1].contains(HANDOFF_REPLAY_PROMPT_PREFIX));

    // A later switch sees a successful last turn and does not replay anything again.
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_a.clone(), Vec::new());
    let agent_a_replay = MockTransferTransport::new("Agent A answer.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_a.clone(), agent_a_replay.clone());
    let second = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_a.clone()),
        None,
        None,
        ContextTransferMode::Recent,
        None,
        None,
    )
    .await
    .expect("second switch");
    assert!(!second.pending_request_detected);
    assert!(!second.pending_request_replayed);
    assert_eq!(second.pending_request_message_id, None);
    assert_eq!(second.pending_request_replay_reason, None);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(agent_a_replay.prompts_received.lock().unwrap().is_empty());
    assert_eq!(replay_transport.prompts_received.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn switch_session_context_replay_prompt_failure_clears_marker_and_allows_retry() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    let agent_c = create_replay_agent(&db, &acp_manager, "Third Agent", "mock-c").await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let (session_id, pending_id, _pending, source_transport) =
        seed_pending_replay_session(&db, &acp_manager, &agent_a, "Replay prompt failure").await;
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), MockTransferTransport::new(VALID_TARGET_SUMMARY));
    let replay_b = MockTransferTransport::failing_prompt("unused");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_b.clone());

    let first = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session_id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("first switch");
    assert!(first.pending_request_detected);
    assert_eq!(
        first.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(first.pending_request_replayed);
    assert!(
        first
            .pending_request_replay_reason
            .as_deref()
            .unwrap_or("")
            .contains("dispatched")
    );

    wait_for_replay_idle(&acp_manager, &session_id).await;
    assert!(
        handoff_replay_marker(&db, &session_id, &pending_id)
            .await
            .is_none(),
        "failed replay must clear the durable replay-once marker"
    );
    let notifications = helix_core::notifications::list_notifications(
        &db,
        helix_core::notifications::ListNotificationsFilter {
            session_id: Some(session_id.clone()),
            ..Default::default()
        },
    )
    .await
    .expect("list notifications");
    assert!(
        notifications.iter().any(|n| {
            n.kind == helix_core::notifications::NOTIFICATION_KIND_ERROR
                && n.title.contains("Pending request replay failed")
        }),
        "replay failure must surface an error notification: {notifications:?}"
    );
    let msgs = list_messages_for_session(&db, session_id.clone())
        .await
        .unwrap_or_default();
    assert!(
        msgs.iter().any(|m| m.role == "error"),
        "replay failure must persist an error message in the session"
    );

    // Retry to another agent is allowed because the durable marker was cleared.
    let replay_c = MockTransferTransport::new("Retried answer.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_c.clone(), replay_c.clone());
    let second = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session_id.clone(),
        Some(agent_c.clone()),
        None,
        None,
        ContextTransferMode::Recent,
        None,
        None,
    )
    .await
    .expect("retry switch");
    assert!(second.pending_request_detected);
    assert_eq!(
        second.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(
        second.pending_request_replayed,
        "retry must be dispatched after failure, reason: {:?}",
        second.pending_request_replay_reason
    );
    let second_reason = second.pending_request_replay_reason.as_deref().unwrap_or("");
    assert!(
        second_reason.contains("dispatched") && !second_reason.contains("already"),
        "reason: {second_reason}"
    );
    wait_for_message(&db, &session_id, "assistant", "Retried answer.").await;
    wait_for_replay_idle(&acp_manager, &session_id).await;
    let marker = handoff_replay_marker(&db, &session_id, &pending_id)
        .await
        .expect("successful replay records the marker");
    assert_eq!(
        marker.get("targetAgentConnectionId").and_then(Value::as_str),
        Some(agent_c.as_str())
    );
    assert_eq!(
        marker.get("handoffMessageId").and_then(Value::as_str),
        Some(second.handoff_message.id.as_str())
    );
    assert_eq!(replay_c.prompts_received.lock().unwrap().len(), 1);
    assert!(replay_b.prompts_received.lock().unwrap().is_empty());
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
}

#[tokio::test]
async fn switch_session_context_replay_connect_failure_leaves_marker_unset_and_allows_retry() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    let agent_c = create_replay_agent(&db, &acp_manager, "Connect Retry Agent", "mock-c").await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let (session_id, pending_id, _pending, source_transport) =
        seed_pending_replay_session(&db, &acp_manager, &agent_a, "Replay connect failure").await;
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), MockTransferTransport::new(VALID_TARGET_SUMMARY));
    let replay_b = MockTransferTransport::failing_session_new("unused", "end_turn");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_b.clone());

    let first = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session_id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("first switch");
    assert!(first.pending_request_detected);
    assert_eq!(
        first.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(first.pending_request_replayed);

    wait_for_replay_idle(&acp_manager, &session_id).await;
    assert!(
        handoff_replay_marker(&db, &session_id, &pending_id)
            .await
            .is_none(),
        "dispatch failure before turn start must not write the replay marker"
    );
    let notifications = helix_core::notifications::list_notifications(
        &db,
        helix_core::notifications::ListNotificationsFilter {
            session_id: Some(session_id.clone()),
            ..Default::default()
        },
    )
    .await
    .expect("list notifications");
    assert!(
        notifications.iter().any(|n| {
            n.kind == helix_core::notifications::NOTIFICATION_KIND_ERROR
                && n.title.contains("Pending request replay failed")
        }),
        "replay connect failure must surface an error notification: {notifications:?}"
    );

    let replay_c = MockTransferTransport::new("Connect retry answer.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_c.clone(), replay_c.clone());
    let second = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session_id.clone(),
        Some(agent_c.clone()),
        None,
        None,
        ContextTransferMode::Recent,
        None,
        None,
    )
    .await
    .expect("retry switch");
    assert!(second.pending_request_detected);
    assert_eq!(
        second.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(
        second.pending_request_replayed,
        "retry must be allowed after connect failure, reason: {:?}",
        second.pending_request_replay_reason
    );
    wait_for_message(&db, &session_id, "assistant", "Connect retry answer.").await;
    wait_for_replay_idle(&acp_manager, &session_id).await;
    let marker = handoff_replay_marker(&db, &session_id, &pending_id)
        .await
        .expect("retry success records the marker");
    assert_eq!(
        marker.get("targetAgentConnectionId").and_then(Value::as_str),
        Some(agent_c.as_str())
    );
    assert_eq!(replay_c.prompts_received.lock().unwrap().len(), 1);
    assert!(replay_b.prompts_received.lock().unwrap().is_empty());
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
}

#[tokio::test]
async fn switch_session_context_concurrent_double_replay_is_guarded() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let (session_id, pending_id, _pending, _source_transport) =
        seed_pending_replay_session(&db, &acp_manager, &agent_a, "Concurrent double replay").await;
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), MockTransferTransport::new(VALID_TARGET_SUMMARY));
    let replay_b = MockTransferTransport::new("Replayed once.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_b.clone());
    let gate = Arc::new(SessionOpenPostInsertGate::new());
    *acp_manager.pending_replay_start_gate.lock().await = Some(Arc::clone(&gate));

    let first = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session_id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("first switch");
    assert!(first.pending_request_detected);
    assert!(first.pending_request_replayed);
    assert!(acp_manager.is_pending_request_replay_in_flight(&session_id));
    tokio::time::timeout(
        std::time::Duration::from_secs(30),
        gate.entered.notified(),
    )
    .await
    .expect("replay task reached the start gate");

    // A concurrent switch while the replay is in flight must not dispatch a second
    // replay; the durable marker is not written until the turn actually starts.
    let second = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session_id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Recent,
        None,
        None,
    )
    .await
    .expect("second switch");
    assert!(second.pending_request_detected);
    assert!(!second.pending_request_replayed);
    let reason = second
        .pending_request_replay_reason
        .as_deref()
        .unwrap_or("");
    assert!(reason.contains("in flight"), "reason: {reason}");
    assert!(
        handoff_replay_marker(&db, &session_id, &pending_id)
            .await
            .is_none(),
        "marker must not be written before the replay turn starts"
    );

    gate.release.notify_one();
    wait_for_message(&db, &session_id, "assistant", "Replayed once.").await;
    wait_for_replay_idle(&acp_manager, &session_id).await;
    assert_eq!(replay_b.prompts_received.lock().unwrap().len(), 1);
    let marker = handoff_replay_marker(&db, &session_id, &pending_id)
        .await
        .expect("marker recorded once");
    assert_eq!(
        marker.get("handoffMessageId").and_then(Value::as_str),
        Some(first.handoff_message.id.as_str())
    );
}

#[tokio::test]
async fn switch_session_context_does_not_replay_durably_marked_pending_request() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let (session_id, pending_id, pending, source_transport) =
        seed_pending_replay_session(&db, &acp_manager, &agent_a, "Durable marker skip").await;
    sqlx::query("UPDATE messages SET metadata_json = ? WHERE id = ?")
        .bind(
            json!({
                "handoffReplay": {
                    "handoffMessageId": "h-durable",
                    "replayedAt": "2026-01-01T00:00:00Z",
                    "targetAgentConnectionId": agent_b.clone(),
                }
            })
            .to_string(),
        )
        .bind(&pending_id)
        .execute(&db)
        .await
        .expect("seed durable replay marker");
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), MockTransferTransport::new(VALID_TARGET_SUMMARY));
    let replay_b = MockTransferTransport::new("Must not be replayed.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_b.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session_id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("switch");
    assert!(switch_res.pending_request_detected);
    assert_eq!(
        switch_res.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(!switch_res.pending_request_replayed);
    let reason = switch_res
        .pending_request_replay_reason
        .as_deref()
        .expect("replay reason");
    assert!(reason.contains("already replayed"), "reason: {reason}");
    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.contains(&format!("[Pending User Request]\n{}", pending)));
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(replay_b.prompts_received.lock().unwrap().is_empty());
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
}

#[tokio::test]
async fn switch_session_context_replay_disabled_keeps_pending_context_and_sends_nothing() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), vec![model_config_option("claude-sonnet")]);

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Pending workflows feature request from the user";
    let session = create_session(
        &db,
        None,
        "Replay disabled".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "We use Tailwind CSS for styling").await;
    seed_message(&db, &session.id, "assistant", "Noted. I have reviewed the design system.").await;
    let pending_id = seed_message(&db, &session.id, "user", pending).await;
    seed_message(&db, &session.id, "assistant", poison).await;

    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(
            agent_a.clone(),
            MockTransferTransport::new("Source summary that must not be used."),
            true,
            Vec::new(),
        ),
    );
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), MockTransferTransport::new(VALID_TARGET_SUMMARY));
    let replay_transport = MockTransferTransport::new("Must not be sent.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("switch with replay disabled");

    assert!(switch_res.pending_request_detected);
    assert_eq!(
        switch_res.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(!switch_res.pending_request_replayed);
    assert_eq!(
        switch_res.pending_request_replay_reason.as_deref(),
        Some("pending request replay was disabled")
    );
    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.contains(&format!("[Pending User Request]\n{}", pending)));
    let divider: HandoffDividerPayload =
        serde_json::from_str(&switch_res.handoff_message.content).expect("parse divider");
    assert_eq!(divider.summary.as_deref(), Some(payload));

    let msgs = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    let pending_msg = msgs.iter().find(|m| m.id == pending_id).expect("pending msg");
    assert!(
        pending_msg
            .metadata_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|v| v.get("handoffReplay").cloned())
            .is_none(),
        "replay disabled must not mark the message replayed"
    );

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(replay_transport.prompts_received.lock().unwrap().is_empty());
    assert_eq!(replay_transport.initialize_calls.load(Ordering::SeqCst), 0);
    assert!(acp_manager.sessions.lock().await.is_empty());

    // The next manual prompt still receives the pending request through the pending context.
    let transport_b = MockTransferTransport::new("Continuing.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_b.clone(), transport_b.clone(), false, Vec::new()),
    );
    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "Do it now".to_string(),
        None,
    )
    .await
    .expect("send_prompt with pending context");
    let prompts_b = transport_b.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts_b.len(), 1);
    assert!(prompts_b[0].contains(&format!("[Pending User Request]\n{}", pending)));
    assert_eq!(prompts_b[0].matches("[Pending User Request]").count(), 1);
    assert!(prompts_b[0].contains("Do it now"));
}

#[tokio::test]
async fn switch_session_context_replay_consumes_matching_paused_queue_item_and_preserves_unrelated()
{
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), vec![model_config_option("claude-sonnet")]);

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Pending workflows feature request from the user";
    let session = create_session(
        &db,
        None,
        "Replay queue".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    let pending_id = seed_message(&db, &session.id, "user", pending).await;
    seed_message(&db, &session.id, "assistant", poison).await;

    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(
            agent_a.clone(),
            MockTransferTransport::new("Source summary that must not be used."),
            true,
            Vec::new(),
        ),
    );
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), MockTransferTransport::new(VALID_TARGET_SUMMARY));
    let replay_transport = MockTransferTransport::new("Queue replay answer.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_transport.clone());

    // Paused queue contains a duplicate of the failed request plus an unrelated item.
    let (queued_match, _) = acp_manager.pending_messages.enqueue(
        &session.id,
        PendingMessageInput {
            text: pending.to_string(),
            persisted_user_content: Some(pending.to_string()),
            prompt_text: Some(pending.to_string()),
            ..Default::default()
        },
    );
    let (queued_other, _) = acp_manager.pending_messages.enqueue(
        &session.id,
        PendingMessageInput {
            text: "Unrelated queued follow-up".to_string(),
            ..Default::default()
        },
    );
    let (changed, state) = acp_manager.pending_messages.set_paused(&session.id, true);
    assert!(changed && state.paused);

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("switch with paused queue");

    assert!(switch_res.pending_request_detected);
    assert_eq!(
        switch_res.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(switch_res.pending_request_replayed);

    // Matching queued copy consumed immediately; unrelated item + paused state preserved.
    let queue_after_switch = get_pending_messages(&acp_manager, session.id.clone());
    assert_eq!(queue_after_switch.items.len(), 1, "queued: {:?}", queue_after_switch.items);
    assert_eq!(queue_after_switch.items[0].id, queued_other.id);
    assert!(queue_after_switch.paused);
    assert!(queue_after_switch.items.iter().all(|i| i.id != queued_match.id));

    wait_until_sync(std::time::Duration::from_secs(30), || {
        replay_transport.prompts_received.lock().unwrap().len() == 1
    })
    .await;
    let prompts = replay_transport.prompts_received.lock().unwrap().clone();
    assert!(prompts[0].contains(HANDOFF_REPLAY_PROMPT_PREFIX));
    assert!(prompts[0].contains(pending));
    assert!(!prompts[0].contains("Unrelated queued follow-up"));

    wait_for_message(&db, &session.id, "assistant", "Queue replay answer.").await;
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    let queue_after_replay = get_pending_messages(&acp_manager, session.id.clone());
    assert_eq!(queue_after_replay.items.len(), 1);
    assert_eq!(queue_after_replay.items[0].id, queued_other.id);
    assert!(queue_after_replay.paused, "unrelated paused queue must stay paused");
    assert_eq!(
        replay_transport.prompts_received.lock().unwrap().len(),
        1,
        "unrelated queued item must not be auto-drained by the replay"
    );
}

#[tokio::test]
async fn switch_session_context_combined_degraded_summary_and_replay_fields() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), vec![model_config_option("claude-sonnet")]);

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Pending workflows feature request from the user";
    let session = create_session(
        &db,
        None,
        "Combined degraded and replay".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "We use Tailwind CSS for styling").await;
    seed_message(&db, &session.id, "assistant", "Noted. I have reviewed the design system.").await;
    let pending_id = seed_message(&db, &session.id, "user", pending).await;
    seed_message(&db, &session.id, "assistant", poison).await;

    let source_transport = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    // Target summariser fails -> deterministic degraded summary; replay transport succeeds.
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), MockTransferTransport::failing_prompt("unused"));
    let replay_transport = MockTransferTransport::new("Replay after degraded.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("switch should degrade and replay");

    assert!(switch_res.summary_degraded);
    let degraded_reason = switch_res
        .summary_degraded_reason
        .as_deref()
        .expect("degraded reason");
    assert!(degraded_reason.contains("the outgoing agent's last turn failed"));
    assert!(degraded_reason.contains("the target agent failed"));
    assert!(!degraded_reason.contains("credits balance is too low"));

    assert!(switch_res.pending_request_detected);
    assert_eq!(
        switch_res.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(switch_res.pending_request_replayed);
    assert!(switch_res
        .pending_request_replay_reason
        .as_deref()
        .is_some_and(|r| r.contains("dispatched")));

    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER));
    assert!(payload.contains(&format!("[Pending User Request]\n{}", pending)));
    assert_eq!(payload.matches("[Pending User Request]").count(), 1);
    assert!(!payload.contains(poison));
    assert!(!payload.contains("credits balance is too low"));
    let divider: HandoffDividerPayload =
        serde_json::from_str(&switch_res.handoff_message.content).expect("parse divider");
    assert_eq!(divider.summary.as_deref(), Some(payload));

    let serialized = serde_json::to_value(&switch_res).expect("serialize result");
    assert_eq!(serialized["summaryDegraded"], true);
    assert!(serialized["summaryDegradedReason"].as_str().is_some());
    assert_eq!(serialized["pendingRequestDetected"], true);
    assert_eq!(serialized["pendingRequestMessageId"], json!(pending_id));
    assert_eq!(serialized["pendingRequestReplayed"], true);
    assert!(serialized["pendingRequestReplayReason"].as_str().is_some());
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());

    wait_until_sync(std::time::Duration::from_secs(30), || {
        replay_transport.prompts_received.lock().unwrap().len() == 1
    })
    .await;
    let prompts = replay_transport.prompts_received.lock().unwrap().clone();
    assert!(prompts[0].contains("[Session Handoff Summary]\n[Degraded Handoff Summary]"));
    assert!(prompts[0].contains(HANDOFF_REPLAY_PROMPT_PREFIX));
    assert!(prompts[0].contains(&format!("[Pending User Request]\n{}", pending)));
    assert_eq!(prompts[0].matches("[Pending User Request]").count(), 1);
    assert!(!prompts[0].contains("credits balance is too low"));

    wait_for_message(&db, &session.id, "assistant", "Replay after degraded.").await;
}

#[tokio::test]
async fn switch_session_context_same_acp_failed_source_skips_native_compact_and_replays_pending_request() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let agent = create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-claude" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    acp_manager.probed_available_commands.lock().await.insert(
        agent.id.clone(),
        vec![AvailableCommand {
            name: "compact".to_string(),
            description: "Compact context".to_string(),
            input_hint: None,
        }],
    );

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Now add per-stage model selection";
    let session = create_session(
        &db,
        None,
        "Native compact replay".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Implement the workflows generator").await;
    seed_message(&db, &session.id, "assistant", "Added the schema parser.").await;
    let pending_id = seed_message(&db, &session.id, "user", pending).await;
    seed_message(&db, &session.id, "assistant", poison).await;

    let transport = MockTransferTransport::build(
        "Native compact replay answer.",
        "end_turn",
        Some("Native compact summary text."),
        None,
        false,
    );
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(
            agent.id.clone(),
            transport.clone(),
            true,
            vec![model_config_option("claude-sonnet")],
        ),
    );
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent.id.clone(), vec![model_config_option("claude-sonnet")]);
    let replay_transport = MockTransferTransport::new("Degraded replay answer.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent.id.clone(), replay_transport.clone());

    let result = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent.id.clone()),
        Some("model".to_string()),
        Some("claude-opus".to_string()),
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("failed source should skip native compact, degrade, and replay");

    assert!(!result.used_native_compact);
    assert!(result.summary_degraded);
    let degraded_reason = result
        .summary_degraded_reason
        .as_deref()
        .expect("degraded reason");
    assert!(
        degraded_reason.contains("same failed outgoing agent"),
        "unexpected reason: {}",
        degraded_reason
    );
    assert!(result.pending_request_detected);
    assert_eq!(
        result.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(result.pending_request_replayed);
    assert!(result
        .pending_request_replay_reason
        .as_deref()
        .is_some_and(|r| r.contains("dispatched")));

    // The failed cached source session was never prompted with /compact and was torn down.
    assert!(
        transport.prompts_received.lock().unwrap().is_empty(),
        "failed source must not receive /compact"
    );
    assert!(transport.closed.load(Ordering::SeqCst));
    assert!(acp_manager.sessions.lock().await.is_empty());

    let divider: HandoffDividerPayload =
        serde_json::from_str(&result.handoff_message.content).expect("parse divider");
    let summary = divider.summary.as_deref().expect("divider summary");
    assert!(summary.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER));
    assert!(summary.contains(&format!("[Pending User Request]\n{}", pending)));
    assert_eq!(summary.matches("[Pending User Request]").count(), 1);
    assert!(!summary.contains("credits balance is too low"));
    assert!(!summary.contains("Native compact summary text."));

    // Replay runs once on the new model session connection (test transport for this agent).
    wait_until_sync(std::time::Duration::from_secs(30), || {
        replay_transport.prompts_received.lock().unwrap().len() == 1
    })
    .await;
    let prompts = replay_transport.prompts_received.lock().unwrap().clone();
    assert!(prompts[0].contains(HANDOFF_REPLAY_PROMPT_PREFIX), "prompt: {}", prompts[0]);
    assert!(prompts[0].contains(pending), "prompt: {}", prompts[0]);
    assert!(!prompts[0].contains("credits balance is too low"));

    wait_for_message(&db, &session.id, "assistant", "Degraded replay answer.").await;
}

#[tokio::test]
async fn switch_session_context_recent_mode_replay_uses_raw_history_without_duplicate_pending_section()
{
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Pending workflows feature request from the user";
    let session = create_session(
        &db,
        None,
        "Recent replay".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Earlier theme question").await;
    seed_message(&db, &session.id, "assistant", "Earlier theme answer.").await;
    let pending_id = seed_message(&db, &session.id, "user", pending).await;
    seed_message(&db, &session.id, "assistant", poison).await;

    let replay_transport = MockTransferTransport::new("Recent replay answer.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Recent,
        None,
        None,
    )
    .await
    .expect("recent switch with default replay");

    assert_eq!(switch_res.session.pending_context_mode.as_deref(), Some("recent"));
    assert_eq!(switch_res.session.pending_context_payload, None);
    assert!(switch_res.pending_request_detected);
    assert_eq!(
        switch_res.pending_request_message_id.as_deref(),
        Some(pending_id.as_str())
    );
    assert!(switch_res.pending_request_replayed);

    wait_until_sync(std::time::Duration::from_secs(30), || {
        replay_transport.prompts_received.lock().unwrap().len() == 1
    })
    .await;
    let prompts = replay_transport.prompts_received.lock().unwrap().clone();
    assert!(prompts[0].contains(HANDOFF_REPLAY_PROMPT_PREFIX));
    assert!(prompts[0].contains("[Conversation History]"));
    assert!(prompts[0].contains("User: Earlier theme question"));
    assert!(prompts[0].contains("Assistant: Earlier theme answer."));
    assert!(prompts[0].contains(&format!("User: {}", pending)));
    // Raw history already contains the pending user message: no duplicate section.
    assert!(!prompts[0].contains("[Pending User Request]"));
    assert_eq!(prompts[0].matches(pending).count(), 2);

    wait_for_message(&db, &session.id, "assistant", "Recent replay answer.").await;
}

#[tokio::test]
async fn switch_session_context_compacted_rejects_poisoned_summary_override() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let session = create_session(
        &db,
        None,
        "Poisoned override".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Earlier context").await;
    seed_message(&db, &session.id, "assistant", "Earlier answer.").await;
    seed_message(&db, &session.id, "user", "Pending request from the user").await;
    seed_message(&db, &session.id, "assistant", poison).await;

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        Some(poison.to_string()),
        Some(false),
    )
    .await
    .expect("poisoned override must degrade, not persist");

    assert!(switch_res.summary_degraded);
    let reason = switch_res
        .summary_degraded_reason
        .as_deref()
        .expect("degraded reason");
    assert!(
        reason.contains("Outgoing agent returned an error instead of a handoff summary"),
        "unexpected reason: {}",
        reason
    );
    assert!(!reason.contains("credits balance is too low"));

    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER), "payload: {}", payload);
    assert!(payload.contains("Earlier answer."));
    assert!(payload.contains("[Pending User Request]\nPending request from the user"));
    assert!(!payload.contains(poison));
    assert!(!payload.contains("credits balance is too low"));

    let divider: HandoffDividerPayload =
        serde_json::from_str(&switch_res.handoff_message.content).expect("parse divider");
    assert_eq!(divider.summary.as_deref(), Some(payload));

    let persisted = get_session(&db, session.id.clone())
        .await
        .expect("session after switch");
    assert_eq!(persisted.pending_context_payload.as_deref(), Some(payload));
    let serialized = serde_json::to_value(&switch_res).expect("serialize result");
    assert_eq!(serialized["summaryDegraded"], true);
}

#[tokio::test]
async fn switch_session_context_same_agent_native_compact_skips_failed_source() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let poison = "⚠ Your AI credits balance is too low to continue.";

    let agent_a = create_agent_connection(
        &db,
        "Agent A".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent A");
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_a.id.clone(), Vec::new());
    acp_manager.probed_available_commands.lock().await.insert(
        agent_a.id.clone(),
        vec![AvailableCommand {
            name: "compact".to_string(),
            description: "Compact context".to_string(),
            input_hint: None,
        }],
    );

    let session = create_session(
        &db,
        None,
        "Failed native compact".to_string(),
        Some(agent_a.id.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Pending request that failed").await;
    seed_message(&db, &session.id, "assistant", poison).await;

    let transport_a =
        MockTransferTransport::with_compaction_summary("", "Native summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.id.clone(), transport_a.clone(), true, Vec::new()),
    );

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_a.id.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("same-agent failed source should degrade without native /compact");

    assert!(!switch_res.used_native_compact);
    assert!(
        transport_a.prompts_received.lock().unwrap().is_empty(),
        "failed outgoing source must not receive /compact"
    );
    assert!(switch_res.summary_degraded);
    let reason = switch_res
        .summary_degraded_reason
        .as_deref()
        .expect("degraded reason");
    assert!(
        reason.contains("same failed outgoing agent"),
        "unexpected reason: {}",
        reason
    );
    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER));
    assert!(payload.contains("[Pending User Request]\nPending request that failed"));
    assert!(!payload.contains(poison));
    assert!(transport_a.closed.load(Ordering::SeqCst));
    assert!(acp_manager.sessions.lock().await.is_empty());
}

#[tokio::test]
async fn switch_session_context_ask_question_completed_turn_is_not_pending_and_preserves_question_context() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());

    let session = create_session(
        &db,
        None,
        "Ask question completed".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(
        &db,
        &session.id,
        "user",
        "Should we deploy the workflow scheduler to staging?",
    )
    .await;
    seed_message(
        &db,
        &session.id,
        "tool",
        &ask_question_tool_content(
            "Deploy the workflow scheduler to staging?",
            "in_progress",
        ),
    )
    .await;
    record_session_completion(&acp_manager, &db, &session.id, "completed", None, None).await;

    // Healthy (completed) source is allowed to be prompted, but the returned banner fails
    // validation and degrades to an excerpt that must retain the ask_question content.
    let source_transport =
        MockTransferTransport::new("⚠ Your AI credits balance is too low to continue.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    let replay_transport = MockTransferTransport::new("Must not replay.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("switch completed ask_question turn");

    assert!(!switch_res.pending_request_detected);
    assert!(!switch_res.pending_request_replayed);
    assert_eq!(switch_res.pending_request_message_id, None);
    assert_eq!(switch_res.pending_request_replay_reason, None);
    assert_eq!(source_transport.prompts_received.lock().unwrap().len(), 1);
    assert!(switch_res.summary_degraded);

    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER));
    assert!(
        payload.contains("[ask_question] Deploy the workflow scheduler to staging?"),
        "question context was omitted from degraded summary: {}",
        payload
    );
    assert!(payload.contains("User: Should we deploy the workflow scheduler to staging?"));
    assert!(!payload.contains("[Pending User Request]"));
    assert!(!payload.contains("credits balance is too low"));

    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(replay_transport.prompts_received.lock().unwrap().is_empty());
    assert_eq!(replay_transport.initialize_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn switch_session_context_ask_question_answer_failure_preserves_question_in_target_context() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let session = create_session(
        &db,
        None,
        "Ask question answer failed".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Should we deploy the workflow scheduler?").await;
    seed_message(
        &db,
        &session.id,
        "tool",
        &ask_question_tool_content("Deploy the workflow scheduler to staging?", "in_progress"),
    )
    .await;
    let answer_id = seed_message(&db, &session.id, "user", "Yes").await;
    seed_message(&db, &session.id, "assistant", poison).await;
    record_session_completion(
        &acp_manager,
        &db,
        &session.id,
        "credits_exceeded",
        Some(poison),
        Some("credits"),
    )
    .await;

    let source_transport = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_transport = MockTransferTransport::new(VALID_TARGET_SUMMARY);
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), target_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("switch target summarizer");

    assert!(!switch_res.summary_degraded);
    assert!(switch_res.pending_request_detected);
    assert_eq!(
        switch_res.pending_request_message_id.as_deref(),
        Some(answer_id.as_str())
    );
    assert!(!switch_res.pending_request_replayed);
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());

    let target_prompts = target_transport.prompts_received.lock().unwrap().clone();
    assert_eq!(target_prompts.len(), 1);
    assert!(
        target_prompts[0]
            .contains("[ask_question] Deploy the workflow scheduler to staging?"),
        "target prompt omitted question context: {}",
        target_prompts[0]
    );
    assert!(target_prompts[0].contains("[Pending User Request]\nYes"));
    assert!(target_prompts[0].contains("User: Should we deploy the workflow scheduler?"));
    assert!(!target_prompts[0].contains("credits balance is too low"));
    assert!(target_transport.closed.load(Ordering::SeqCst));

    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with(VALID_TARGET_SUMMARY));
    assert!(payload.contains("[Pending User Request]\nYes"));
    assert!(!payload.contains("credits balance is too low"));
}

#[tokio::test]
async fn switch_session_context_stale_credit_banner_before_last_user_does_not_mark_healthy_turn_failed() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let poison = "⚠ Your AI credits balance is too low to continue.";

    let session = create_session(
        &db,
        None,
        "Stale banner scoped".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Old request that failed").await;
    seed_message(&db, &session.id, "assistant", poison).await;
    seed_message(&db, &session.id, "user", "New healthy request").await;
    seed_message(&db, &session.id, "assistant", "New healthy reply.").await;
    record_session_completion(&acp_manager, &db, &session.id, "completed", None, None).await;

    let source_transport = MockTransferTransport::new("Healthy source summary.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_transport = MockTransferTransport::new("Target summary that must not be used.");
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), target_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("healthy turn must use source summary");

    assert!(!switch_res.summary_degraded);
    assert_eq!(switch_res.summary_degraded_reason, None);
    assert!(!switch_res.pending_request_detected);
    assert_eq!(
        switch_res.session.pending_context_payload.as_deref(),
        Some("Healthy source summary.")
    );
    assert_eq!(source_transport.prompts_received.lock().unwrap().len(), 1);
    assert!(target_transport.prompts_received.lock().unwrap().is_empty());
    assert_eq!(target_transport.initialize_calls.load(Ordering::SeqCst), 0);

    // Legacy row without completion_state: the stale banner is still before the last user
    // boundary, so only the current outgoing turn is inspected and the source is used.
    let legacy = create_session(
        &db,
        None,
        "Stale banner legacy".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create legacy session");
    seed_message(&db, &legacy.id, "user", "Old request").await;
    seed_message(&db, &legacy.id, "assistant", poison).await;
    seed_message(&db, &legacy.id, "user", "Follow-up request").await;
    seed_message(&db, &legacy.id, "assistant", "Follow-up healthy reply.").await;
    let source_transport_legacy = MockTransferTransport::new("Legacy healthy source summary.");
    acp_manager.sessions.lock().await.insert(
        legacy.id.clone(),
        make_cached_session(agent_a.clone(), source_transport_legacy.clone(), true, Vec::new()),
    );
    let legacy_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        legacy.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("legacy healthy turn must use source summary");
    assert!(!legacy_res.summary_degraded);
    assert_eq!(
        legacy_res.session.pending_context_payload.as_deref(),
        Some("Legacy healthy source summary.")
    );
    assert_eq!(source_transport_legacy.prompts_received.lock().unwrap().len(), 1);
    assert!(target_transport.prompts_received.lock().unwrap().is_empty());

    // A legacy completed state must not hide a trailing error banner in the CURRENT outgoing
    // turn: that is still a failed source and must route to the target summarizer.
    let current_banner = create_session(
        &db,
        None,
        "Current banner with completed state".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create current banner session");
    seed_message(&db, &current_banner.id, "user", "Earlier request").await;
    seed_message(&db, &current_banner.id, "assistant", "Earlier healthy reply.").await;
    seed_message(&db, &current_banner.id, "user", "Current request").await;
    seed_message(&db, &current_banner.id, "assistant", poison).await;
    record_session_completion(&acp_manager, &db, &current_banner.id, "completed", None, None)
        .await;
    let source_transport_current = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        current_banner.id.clone(),
        make_cached_session(agent_a.clone(), source_transport_current.clone(), true, Vec::new()),
    );
    let current_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        current_banner.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        Some(false),
    )
    .await
    .expect("current trailing banner must use target summarizer");
    assert!(!current_res.summary_degraded);
    assert!(source_transport_current.prompts_received.lock().unwrap().is_empty());
    assert_eq!(target_transport.prompts_received.lock().unwrap().len(), 1);
    let payload = current_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with("Target summary that must not be used."));
    assert!(payload.contains("[Pending User Request]\nCurrent request"));
}

#[tokio::test]
async fn switch_session_context_modal_degraded_override_retries_target_summarizer_for_failed_source() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let poison = "⚠ Your AI credits balance is too low to continue.";

    let session = create_session(
        &db,
        None,
        "Modal preview retries target".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Pending workflows request").await;
    seed_message(&db, &session.id, "assistant", poison).await;
    record_session_completion(
        &acp_manager,
        &db,
        &session.id,
        "credits_exceeded",
        Some(poison),
        Some("credits"),
    )
    .await;

    let source_transport = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_transport = MockTransferTransport::new(VALID_TARGET_SUMMARY);
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), target_transport.clone());

    // Modal preview path returns a degraded placeholder without prompting the failed source.
    let preview = generate_session_handoff_summary(None, &db, &acp_manager, session.id.clone())
        .await
        .expect("preview summary");
    assert!(preview.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER));
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
    assert!(target_transport.prompts_received.lock().unwrap().is_empty());

    // Confirming the switch with that placeholder must still invoke target summarisation.
    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        Some(preview),
        Some(false),
    )
    .await
    .expect("switch with modal degraded override");

    assert!(!switch_res.summary_degraded);
    assert_eq!(switch_res.summary_degraded_reason, None);
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
    let target_prompts = target_transport.prompts_received.lock().unwrap().clone();
    assert_eq!(target_prompts.len(), 1);
    assert!(target_transport.closed.load(Ordering::SeqCst));
    assert!(acp_manager.sessions.lock().await.is_empty());

    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with(VALID_TARGET_SUMMARY));
    assert!(payload.contains("[Pending User Request]\nPending workflows request"));
}

#[tokio::test]
async fn raw_compact_persistence_replaces_poisoned_compaction_summary() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let agent = create_agent_connection(
        &db,
        "Agent A".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-a" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        None,
        "Raw compact sanitize".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Earlier request").await;
    seed_message(&db, &session.id, "assistant", "Earlier reply.").await;

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let transport =
        MockTransferTransport::with_completed_compaction_summary_and_error("", poison, poison);
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent.id.clone(), transport.clone(), true, Vec::new()),
    );

    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "/compact".to_string(),
        None,
    )
    .await
    .expect("send /compact");

    let msgs = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    let compaction_msgs: Vec<&Message> = msgs.iter().filter(|m| m.role == "compaction").collect();
    assert_eq!(
        compaction_msgs.len(),
        1,
        "expected one persisted compaction message"
    );
    let compaction: PersistedCompaction =
        serde_json::from_str(&compaction_msgs[0].content).expect("parse persisted compaction");
    assert_eq!(compaction.status, "completed");
    assert!(
        compaction.error.is_none(),
        "completed sanitized compaction must clear error: {:?}",
        compaction.error
    );
    let summary = compaction.summary.as_deref().expect("sanitized summary");
    assert!(
        summary.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER),
        "summary was not degraded: {}",
        summary
    );
    assert!(summary.contains("Earlier request") || summary.contains("Earlier reply."));
    assert!(!summary.contains(poison));
    assert!(!summary.contains("credits balance is too low"));

    // The sanitized compaction row remains a valid anchor for later recent/full transfers.
    let out = build_transfer_context(&msgs, "Next prompt", ContextTransferMode::Recent, None);
    assert!(out.contains("[Prior Context Summary]\n[Degraded Handoff Summary]"));
    assert!(!out.contains(poison));
}

#[tokio::test]
async fn switch_session_context_replay_triggers_post_turn_pending_queue_drain_for_unpaused_queue() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Pending workflows feature request";
    let session = create_session(
        &db,
        None,
        "Replay drains unpaused queue".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", pending).await;
    seed_message(&db, &session.id, "assistant", poison).await;

    let source_transport = MockTransferTransport::new("Source summary that must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), MockTransferTransport::new(VALID_TARGET_SUMMARY));
    let replay_transport = MockTransferTransport::new("Replay answer.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_transport.clone());

    // Unpaused unrelated queued item; replay's post-turn hook should drain it.
    let _ = acp_manager.pending_messages.enqueue(
        &session.id,
        PendingMessageInput {
            text: "Unrelated queued follow-up".to_string(),
            ..Default::default()
        },
    );

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("switch with default replay");
    assert!(switch_res.pending_request_detected);
    assert!(switch_res.pending_request_replayed);

    wait_until_sync(std::time::Duration::from_secs(30), || {
        replay_transport.prompts_received.lock().unwrap().len() >= 2
    })
    .await;
    let prompts = replay_transport.prompts_received.lock().unwrap().clone();
    assert!(prompts[0].contains(HANDOFF_REPLAY_PROMPT_PREFIX));
    assert!(prompts[0].contains(pending));
    assert!(prompts[1].contains("Unrelated queued follow-up"));

    wait_until_sync(std::time::Duration::from_secs(30), || {
        get_pending_messages(&acp_manager, session.id.clone())
            .items
            .is_empty()
    })
    .await;
}

#[test]
fn attachment_only_pending_user_message_is_detected_and_included() {
    let mut attachment_only = make_msg("user", "");
    attachment_only.attachments = json!([
        {
            "id": "att-1",
            "kind": "file",
            "mimeType": "image/png",
            "name": "spec.png"
        }
    ])
    .to_string();
    let msgs = vec![
        make_msg("user", "Earlier request"),
        make_msg("assistant", "Earlier reply."),
        attachment_only,
    ];
    let compacted = build_transfer_context(
        &msgs,
        "Proceed",
        ContextTransferMode::Compacted,
        Some("Goal: continue with the attached spec."),
    );
    assert!(compacted.contains("[Pending User Request]\n[Attached files: spec.png]"));
    assert!(compacted.contains("Goal: continue with the attached spec."));

    for mode in [ContextTransferMode::Recent, ContextTransferMode::Full] {
        let out = build_transfer_context(&msgs, "Proceed", mode, None);
        assert!(out.contains("User: [Attached files: spec.png]"), "mode {:?}", mode);
        assert!(!out.contains("[Pending User Request]"), "mode {:?}", mode);
    }
}

#[test]
fn boundary_aware_banner_detection_keeps_healthy_replies_completed() {
    for reply in [
        "Rate limit exceeded handling was added with backoff.",
        "Invalid API key handling was fixed in the provider client.",
        "Quota exceeded: fixed by resetting the counter.",
        "Quota exceeded handling now retries with exponential backoff.",
        "Request failed handling was improved with retries.",
        "Request failed due to a missing env var; I fixed it and reran the tests.",
        "Request failed due to a missing env var.\nI fixed it and reran the tests.",
        "Request failed due to a missing env var - I fixed it and reran the tests.",
        "Rate limit exceeded for 3 requests; I added backoff.",
        "Rate limit exceeded for 3 requests.\nI added backoff.",
        "HTTP 500 response was fixed by retrying.",
        "Request failed: retry succeeded.",
        "Rate limit exceeded; retry eventually succeeded.",
        "Rate limit exceeded; retry has succeeded.",
        "Rate limit exceeded; retry finally succeeded.",
        "Request failed: retry has succeeded.",
        "Request failed: I fixed the timeout bug.",
        "Request failed: I fixed the failing test.",
        "Rate limit exceeded for 3 requests; I fixed the failing test.",
        "Request failed: I added timeout handling.",
        "Tool execution failed: tests failed and I fixed it.",
        "Rate limit exceeded; retry failed and I fixed it.",
        "Request failed: retry succeeded after it failed twice.",
        "Request failed: retry failed once, then succeeded.",
        "Rate limit exceeded; retry failed once, then succeeded.",
        "Request failed: retry succeeded after the first attempt failed.",
        "Request failed: retry succeeded after the initial attempt failed.",
        "Request failed: retry passed.",
        "Request failed: retry is successful.",
        "Request failed: retry now successful.",
        "Request failed: retry finally worked.",
        "Request failed: second attempt succeeded.",
        "Request failed: the second attempt succeeded.",
        "Request failed: retry completed successfully.",
        "HTTP 500 response was fixed after an earlier attempt failed.",
        "HTTP 500 response was fixed after a previous retry failed.",
        "HTTP 500 response was fixed after an initial attempt failed.",
        "Request failed: response was fixed after an earlier attempt failed.",
        "Request failed: retry eventually passed.",
        "Request failed: retry eventually worked.",
        "Request failed: retry eventually completed successfully.",
        "Request failed: attempt eventually passed.",
        "Request failed: second attempt eventually passed.",
        "Request failed: retry has eventually succeeded.",
        "Rate limit exceeded; retry eventually passed.",
        "tests passed zero errors",
        "retry passed zero errors",
        "tests passed no errors",
        "Request failed: retry passed not only unit tests but also integration tests.",
        "Request failed: tests have not failed.",
        "I handled rate limit exceeded errors in the client with exponential backoff.",
    ] {
        assert_eq!(classify_terminal_content(reply), None, "healthy reply: {}", reply);
        let (state, _, category) = classify_turn_completion(false, "end_turn", reply, &[]);
        assert_eq!(state, "completed", "healthy reply: {}", reply);
        assert_eq!(category, None, "healthy reply: {}", reply);
    }

    for (reply, expected_state, expected_category) in [
        (
            "⚠ Your AI credits balance is too low to continue.",
            "credits_exceeded",
            "credits",
        ),
        (
            "Your credits balance is too low to continue.",
            "credits_exceeded",
            "credits",
        ),
        (
            "Error: Your AI credits balance is too low to continue.",
            "credits_exceeded",
            "credits",
        ),
        (
            "Warning: Your credit balance is too low",
            "credits_exceeded",
            "credits",
        ),
        (
            "!!! Error: Your AI credits balance is too low to continue.",
            "credits_exceeded",
            "credits",
        ),
        ("You have reached your usage limit.", "quota_exceeded", "quota"),
        ("Failed to generate response.", "failed", "provider_error"),
        ("Request failed with status 500", "failed", "provider_error"),
        (
            "You have exceeded your quota of 1000 requests.",
            "quota_exceeded",
            "quota",
        ),
        ("Rate limit exceeded; retries exhausted", "failed", "rate_limit"),
        ("Rate limit exceeded; retries are exhausted", "failed", "rate_limit"),
        (
            "Tool execution failed: tests failed with exit code 1",
            "failed",
            "provider_error",
        ),
        ("Tool execution failed: tests have failed", "failed", "provider_error"),
        ("Tool execution failed: tests are failing", "failed", "provider_error"),
        ("Request failed: tests failed", "failed", "provider_error"),
        ("Request failed: tests are failing", "failed", "provider_error"),
        ("Tool execution failed: passed=false", "failed", "provider_error"),
        ("Request failed: passed false", "failed", "provider_error"),
        ("Tool execution failed: passed: false", "failed", "provider_error"),
        ("Request failed: succeeded=false", "failed", "provider_error"),
        (
            "Tool execution failed: passed 0 tests",
            "failed",
            "provider_error",
        ),
        ("Request failed: passed 0 tests", "failed", "provider_error"),
        (
            "Request failed: tests passed earlier after the retry the tool ultimately failed.",
            "failed",
            "provider_error",
        ),
        (
            "Request failed: prefixed by an error code",
            "failed",
            "provider_error",
        ),
        (
            "Request failed: response was fixed upstream but still failed with status 500",
            "failed",
            "provider_error",
        ),
        (
            "Rate limit exceeded; retry eventually succeeded, but then failed.",
            "failed",
            "rate_limit",
        ),
        (
            "Request failed: response was fixed, but still failed.",
            "failed",
            "provider_error",
        ),
        (
            "Request failed: I fixed it, but it still failed with status 500.",
            "failed",
            "provider_error",
        ),
        (
            "Rate limit exceeded; retry succeeded, but failed again.",
            "failed",
            "rate_limit",
        ),
        (
            "Rate limit exceeded; retry failed with exit code 1",
            "failed",
            "rate_limit",
        ),
        ("Request failed: retry eventually failed.", "failed", "provider_error"),
        (
            "Request failed: retry eventually passed 0 tests.",
            "failed",
            "provider_error",
        ),
        ("Request failed: retry passed zero tests.", "failed", "provider_error"),
    ] {
        assert_eq!(
            classify_terminal_content(reply),
            Some(expected_category),
            "banner: {}",
            reply
        );
        let (state, _, category) = classify_turn_completion(false, "end_turn", reply, &[]);
        assert_eq!(state, expected_state, "banner: {}", reply);
        assert_eq!(category.as_deref(), Some(expected_category), "banner: {}", reply);
    }
}

#[test]
fn pending_detection_handles_tool_then_banner_and_completed_tool_only_turns() {
    let poison = "⚠ Your AI credits balance is too low to continue.";
    let completed_tool =
        make_msg("tool", &json!({ "name": "bash", "status": "completed" }).to_string());
    let failed_tool =
        make_msg("tool", &json!({ "name": "bash", "status": "failed" }).to_string());

    // A completed tool followed by a trailing credit banner is still an unanswered turn.
    let tool_then_banner = vec![
        make_msg("user", "Run tests and fix"),
        completed_tool.clone(),
        make_msg("assistant", poison),
    ];
    let summary = build_degraded_handoff_summary(&tool_then_banner, "test fallback");
    assert!(
        summary.contains("[Pending User Request]\nRun tests and fix"),
        "pending request lost after tool+banner: {}",
        summary
    );
    assert!(!summary.contains("credits balance is too low"));

    // A non-ask completed tool-only turn is not a pending request.
    let tool_only = vec![make_msg("user", "Run tests"), completed_tool.clone()];
    let summary = build_degraded_handoff_summary(&tool_only, "test fallback");
    assert!(!summary.contains("[Pending User Request]"));
    assert!(summary.contains("User: Run tests"));

    // A failed tool-only turn remains pending.
    let failed_tool_only = vec![make_msg("user", "Run tests"), failed_tool.clone()];
    let summary = build_degraded_handoff_summary(&failed_tool_only, "test fallback");
    assert!(summary.contains("[Pending User Request]\nRun tests"));

    // A turn with one failed and one completed tool has a tool-shaped answer, so only
    // an all-failed tool turn is pending.
    let mixed_tools = vec![
        make_msg("user", "Run tests"),
        failed_tool,
        completed_tool.clone(),
    ];
    let summary = build_degraded_handoff_summary(&mixed_tools, "test fallback");
    assert!(
        !summary.contains("[Pending User Request]"),
        "mixed failed+completed tool turn should not be pending: {}",
        summary
    );

    // Older assistant banners are filtered from excerpts, while a healthy reply that
    // merely mentions rate limits is preserved.
    let poison = "⚠ Your AI credits balance is too low to continue.";
    let mixed = vec![
        make_msg("user", "Old request"),
        make_msg("assistant", poison),
        make_msg("user", "New request"),
        make_msg("assistant", "Rate limit exceeded handling was added with backoff."),
    ];
    let summary = build_degraded_handoff_summary(&mixed, "test fallback");
    assert!(summary.contains("Assistant: Rate limit exceeded handling was added with backoff."));
    assert!(!summary.contains("credits balance is too low"));
    assert!(!summary.contains("[Pending User Request]"));
}

#[test]
fn pending_section_is_not_suppressed_by_an_older_anchor_pending_header() {
    let old_summary = "Prior summary.\n\n[Pending User Request]\nOld pending request";
    let current_pending = make_msg("user", "Current pending request");
    let msgs = vec![
        make_handoff_message(Some(old_summary)),
        make_msg("assistant", "Recent reply"),
    ];
    for mode in [ContextTransferMode::Recent, ContextTransferMode::Full] {
        let out = build_transfer_context_with_pending(
            &msgs,
            "Next prompt",
            mode,
            None,
            Some(&current_pending),
        );
        assert!(
            out.contains("[Pending User Request]\nOld pending request"),
            "mode {:?}: anchor summary missing: {}",
            mode,
            out
        );
        assert!(
            out.contains("[Pending User Request]\nCurrent pending request"),
            "mode {:?}: current pending suppressed by older header: {}",
            mode,
            out
        );
    }

    let failed = vec![
        make_msg("user", "Current pending request"),
        make_msg("assistant", "⚠ Your AI credits balance is too low to continue."),
    ];
    let out = build_transfer_context(
        &failed,
        "Next prompt",
        ContextTransferMode::Compacted,
        Some(old_summary),
    );
    assert!(out.contains("[Pending User Request]\nOld pending request"));
    assert!(out.contains("[Pending User Request]\nCurrent pending request"));
}

#[tokio::test]
async fn switch_session_context_healthy_rate_limit_reply_is_not_pending_or_failed() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let session = create_session(
        &db,
        None,
        "Healthy rate limit reply".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Add retry/backoff for rate limits").await;
    seed_message(
        &db,
        &session.id,
        "assistant",
        "Rate limit exceeded handling was added with backoff.",
    )
    .await;
    record_session_completion(&acp_manager, &db, &session.id, "completed", None, None).await;

    let source_transport = MockTransferTransport::new("Healthy source summary.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_transport = MockTransferTransport::new("Target summary must not be used.");
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), target_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("healthy reply must use source summary");

    assert!(!switch_res.pending_request_detected);
    assert!(!switch_res.pending_request_replayed);
    assert!(!switch_res.summary_degraded);
    assert_eq!(
        switch_res.session.pending_context_payload.as_deref(),
        Some("Healthy source summary.")
    );
    assert_eq!(source_transport.prompts_received.lock().unwrap().len(), 1);
    assert!(target_transport.prompts_received.lock().unwrap().is_empty());
    assert_eq!(target_transport.initialize_calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn switch_session_context_completed_bash_tool_only_turn_is_not_pending() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let session = create_session(
        &db,
        None,
        "Completed tool-only turn".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Run the test suite").await;
    seed_message(
        &db,
        &session.id,
        "tool",
        &json!({ "name": "bash", "status": "completed", "title": "Run tests" }).to_string(),
    )
    .await;
    record_session_completion(&acp_manager, &db, &session.id, "completed", None, None).await;

    let source_transport = MockTransferTransport::new("Tool-only source summary.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    let replay_transport = MockTransferTransport::new("Must not replay.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("switch completed tool-only turn");

    assert!(!switch_res.pending_request_detected);
    assert!(!switch_res.pending_request_replayed);
    assert_eq!(switch_res.pending_request_message_id, None);
    assert!(!switch_res.summary_degraded);
    assert_eq!(
        switch_res.session.pending_context_payload.as_deref(),
        Some("Tool-only source summary.")
    );
    assert_eq!(source_transport.prompts_received.lock().unwrap().len(), 1);
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(replay_transport.prompts_received.lock().unwrap().is_empty());
}

#[tokio::test]
async fn switch_session_context_rejects_poisoned_degraded_marker_override() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());
    let session = create_session(
        &db,
        None,
        "Poisoned degraded override".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Pending request").await;
    seed_message(
        &db,
        &session.id,
        "assistant",
        "⚠ Your AI credits balance is too low to continue.",
    )
    .await;

    let poisoned = format!(
        "{}\n⚠ Your AI credits balance is too low to continue.",
        DEGRADED_HANDOFF_SUMMARY_HEADER
    );
    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        Some(poisoned.clone()),
        Some(false),
    )
    .await
    .expect("poisoned degraded marker override should be replaced");

    assert!(switch_res.summary_degraded);
    assert!(switch_res
        .summary_degraded_reason
        .as_deref()
        .is_some_and(|reason| reason.contains("Outgoing agent returned an error")));
    let payload = switch_res
        .session
        .pending_context_payload
        .as_deref()
        .expect("pending payload");
    assert!(payload.starts_with(DEGRADED_HANDOFF_SUMMARY_HEADER));
    assert!(payload.contains("Automatic handoff summary was unavailable: "));
    assert!(payload.contains("[Recent Transcript Excerpt]"));
    assert!(payload.contains("[Pending User Request]\nPending request"));
    assert!(!payload.contains("credits balance is too low"));
    assert_ne!(payload, poisoned);
    let divider: HandoffDividerPayload =
        serde_json::from_str(&switch_res.handoff_message.content).expect("parse divider");
    assert_eq!(divider.summary.as_deref(), Some(payload));
}

#[tokio::test]
async fn raw_compact_persistence_drops_non_completed_poisoned_summary() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let agent = create_agent_connection(
        &db,
        "Agent Drops".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-d" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        None,
        "Raw compact failed drop".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Earlier request").await;
    seed_message(&db, &session.id, "assistant", "Earlier reply.").await;

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let transport = MockTransferTransport::with_compaction_error("", poison, "compaction failed");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent.id.clone(), transport.clone(), true, Vec::new()),
    );

    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "/compact".to_string(),
        None,
    )
    .await
    .expect("send /compact");

    let msgs = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    let compaction_msgs: Vec<&Message> = msgs.iter().filter(|m| m.role == "compaction").collect();
    assert_eq!(compaction_msgs.len(), 1);
    let compaction: PersistedCompaction =
        serde_json::from_str(&compaction_msgs[0].content).expect("parse persisted compaction");
    assert_eq!(compaction.status, "failed");
    assert!(
        compaction.summary.is_none(),
        "non-completed compact summary must be dropped: {:?}",
        compaction.summary
    );
    assert!(!compaction_msgs[0].content.contains("credits balance is too low"));
}

#[tokio::test]
async fn raw_compact_persistence_sanitizes_banner_error_without_summary() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let agent = create_agent_connection(
        &db,
        "Agent Sanitize".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock-sanitize" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        None,
        "Raw compact failed error sanitize".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Earlier request").await;
    seed_message(&db, &session.id, "assistant", "Earlier reply.").await;

    let poison = "⚠ Your AI credits balance is too low to continue.";
    let transport = MockTransferTransport::build("", "end_turn", None, Some(poison), false);
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent.id.clone(), transport.clone(), true, Vec::new()),
    );

    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "/compact".to_string(),
        None,
    )
    .await
    .expect("send /compact");

    let msgs = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    let compaction_msgs: Vec<&Message> = msgs.iter().filter(|m| m.role == "compaction").collect();
    assert_eq!(compaction_msgs.len(), 1);
    let compaction: PersistedCompaction =
        serde_json::from_str(&compaction_msgs[0].content).expect("parse persisted compaction");
    assert_eq!(compaction.status, "failed");
    assert!(compaction.summary.is_none());
    assert!(
        compaction
            .error
            .as_deref()
            .is_none_or(|error| !error.contains("credits balance is too low")),
        "banner error text persisted: {:?}",
        compaction.error
    );
    assert!(compaction.error.is_some(), "failed compaction keeps a sanitized error");
    assert!(!compaction_msgs[0].content.contains("credits balance is too low"));
}

#[tokio::test]
async fn switch_session_context_ask_question_with_failed_state_is_not_pending() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let (agent_a, agent_b) = create_replay_agents(&db).await;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(agent_b.clone(), Vec::new());

    let session = create_session(
        &db,
        None,
        "Ask question with failed state".to_string(),
        Some(agent_a.clone()),
    )
    .await
    .expect("create session");
    seed_message(&db, &session.id, "user", "Should we deploy the workflow scheduler?").await;
    seed_message(
        &db,
        &session.id,
        "tool",
        &ask_question_tool_content("Deploy the workflow scheduler to staging?", "in_progress"),
    )
    .await;
    record_session_completion(
        &acp_manager,
        &db,
        &session.id,
        "failed",
        Some("provider_error"),
        Some("earlier unrelated failure"),
    )
    .await;

    let source_transport = MockTransferTransport::new("Source summary must not be used.");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(agent_a.clone(), source_transport.clone(), true, Vec::new()),
    );
    let target_transport = MockTransferTransport::new("Target question summary.");
    acp_manager
        .target_summary_transports
        .lock()
        .await
        .insert(agent_b.clone(), target_transport.clone());
    let replay_transport = MockTransferTransport::new("Must not replay.");
    acp_manager
        .session_test_transports
        .lock()
        .await
        .insert(agent_b.clone(), replay_transport.clone());

    let switch_res = switch_session_context_with_replay(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.clone()),
        None,
        None,
        ContextTransferMode::Compacted,
        None,
        None,
    )
    .await
    .expect("switch ask_question with failed state");

    assert!(!switch_res.pending_request_detected);
    assert!(!switch_res.pending_request_replayed);
    assert_eq!(switch_res.pending_request_message_id, None);
    assert_eq!(switch_res.pending_request_replay_reason, None);
    assert!(source_transport.prompts_received.lock().unwrap().is_empty());
    assert_eq!(target_transport.prompts_received.lock().unwrap().len(), 1);
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(replay_transport.prompts_received.lock().unwrap().is_empty());
}

async fn create_replay_agent(
    db: &Db,
    acp_manager: &AcpSessionManager,
    name: &str,
    command: &str,
) -> String {
    let id = create_agent_connection(
        db,
        name.to_string(),
        "stdio".to_string(),
        json!({ "command": command }).to_string(),
        None,
    )
    .await
    .expect("create agent")
    .id;
    acp_manager
        .probed_options
        .lock()
        .await
        .insert(id.clone(), Vec::new());
    id
}

async fn seed_pending_replay_session(
    db: &Db,
    acp_manager: &AcpSessionManager,
    agent_a: &str,
    title: &str,
) -> (String, String, String, Arc<MockTransferTransport>) {
    let poison = "⚠ Your AI credits balance is too low to continue.";
    let pending = "Pending workflows feature request from the user";
    let session = create_session(
        db,
        None,
        title.to_string(),
        Some(agent_a.to_string()),
    )
    .await
    .expect("create session");
    let pending_id = seed_message(db, &session.id, "user", pending).await;
    seed_message(db, &session.id, "assistant", poison).await;
    let source_transport = MockTransferTransport::failing_prompt("unused");
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        make_cached_session(
            agent_a.to_string(),
            source_transport.clone(),
            true,
            Vec::new(),
        ),
    );
    (
        session.id,
        pending_id,
        pending.to_string(),
        source_transport,
    )
}

async fn wait_for_replay_idle(acp_manager: &AcpSessionManager, session_id: &str) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        if !acp_manager.is_pending_request_replay_in_flight(session_id) {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for pending request replay to finish"
        );
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

async fn handoff_replay_marker(db: &Db, session_id: &str, message_id: &str) -> Option<Value> {
    let msgs = list_messages_for_session(db, session_id.to_string())
        .await
        .unwrap_or_default();
    let msg = msgs.into_iter().find(|m| m.id == message_id)?;
    let raw = msg.metadata_json?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    value
        .get("handoffReplay")
        .cloned()
        .filter(|marker| !marker.is_null())
}
