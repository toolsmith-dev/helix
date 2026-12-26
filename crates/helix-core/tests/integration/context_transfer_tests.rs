use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use async_trait::async_trait;
use chrono::Utc;
use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::{AvailableCommand, ConfigOptionChoice, PlanEntry, SessionConfigOption};
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::db::{
    clear_session_pending_context, get_session_pending_context, init_memory_db,
    set_session_pending_context,
};
use helix_core::models::{ContextTransferMode, HandoffDividerPayload, Message};
use helix_core::service::{
    build_transfer_context, create_agent_connection, create_project, create_session,
    generate_session_handoff_summary, get_session, list_messages_for_session, send_prompt,
    set_session_config_option, switch_session_context, AcpSessionManager, CachedAcpSession,
    FileChangeEntry, PersistedCompaction,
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

struct MockTransferTransport {
    prompts_received: StdMutex<Vec<String>>,
    config_calls: StdMutex<Vec<(String, String)>>,
    closed: AtomicBool,
    reply_text: String,
    emit_compaction_summary: Option<String>,
}

impl MockTransferTransport {
    fn new(reply_text: &str) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            config_calls: StdMutex::new(Vec::new()),
            closed: AtomicBool::new(false),
            reply_text: reply_text.to_string(),
            emit_compaction_summary: None,
        })
    }

    fn with_compaction_summary(reply_text: &str, summary: &str) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            config_calls: StdMutex::new(Vec::new()),
            closed: AtomicBool::new(false),
            reply_text: reply_text.to_string(),
            emit_compaction_summary: Some(summary.to_string()),
        })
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
        if method == "session/set_config_option" {
            return self.request_response(request).await;
        }
        let id = Self::extract_id(&request);
        let prompt_text = Self::extract_prompt_text(&request);
        if method == "session/prompt" {
            self.prompts_received.lock().unwrap().push(prompt_text.clone());
        }

        if prompt_text.trim() == "/compact" {
            if let Some(ref summary) = self.emit_compaction_summary {
                let notif = json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-sess",
                        "update": {
                            "sessionUpdate": "compaction_update",
                            "compactionId": "cmp-native-1",
                            "status": "completed",
                            "summary": [{ "type": "text", "text": summary }]
                        }
                    }
                })
                .to_string();
                on_notification(notif);
            }
            return Ok(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": { "stopReason": "end_turn" }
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
            "result": { "stopReason": "end_turn" }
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
    let acp_manager = AcpSessionManager::default();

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

    let switch_res = switch_session_context(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        Some(agent_b.id.clone()),
        None,
        None,
        ContextTransferMode::Fresh,
        None,
    )
    .await
    .expect("fresh switch");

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
