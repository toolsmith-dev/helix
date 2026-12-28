use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

use async_trait::async_trait;
use helix_core::acp::client::AcpClient;
use helix_core::acp::protocol::{
    parse_session_update_notification, InitializeParams, SessionUpdate,
};
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::service::{
    append_compaction_summary_chunk, apply_compaction_update, create_agent_connection,
    create_project, create_session, is_compact_command, is_slash_command,
    list_messages_for_session, send_prompt, AcpSessionManager, CachedAcpSession,
    PersistedCompaction, MAX_LIVE_COMPACTION_FIELD_BYTES,
};
use serde_json::{json, Value};

#[test]
fn initialize_params_advertises_session_compaction_capability() {
    let params = InitializeParams::default_for("helix");
    let serialized = serde_json::to_value(&params).expect("serialize initialize params");
    assert_eq!(serialized["clientCapabilities"]["terminal"], json!(true));
    assert_eq!(
        serialized["clientCapabilities"]["session"]["compaction"],
        json!({})
    );
}

#[test]
fn parses_compaction_update_and_summary_chunk() {
    let in_progress = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "compaction_update",
                "compactionId": "c-1",
                "status": "in_progress"
            }
        }
    })
    .to_string();
    assert_eq!(
        parse_session_update_notification(&in_progress),
        Some(SessionUpdate::CompactionUpdate {
            compaction_id: "c-1".to_string(),
            status: "in_progress".to_string(),
            summary: None,
            error: None,
            before_tokens: None,
            after_tokens: None,
        })
    );

    let chunk = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "compaction_summary_chunk",
                "compactionId": "c-1",
                "content": { "type": "text", "text": "Key decisions: " }
            }
        }
    })
    .to_string();
    assert_eq!(
        parse_session_update_notification(&chunk),
        Some(SessionUpdate::CompactionSummaryChunk {
            compaction_id: "c-1".to_string(),
            delta: "Key decisions: ".to_string(),
        })
    );

    let completed = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "compaction_update",
                "compactionId": "c-1",
                "status": "completed",
                "summary": [
                    { "type": "text", "text": "Retained architecture notes." },
                    { "type": "text", "text": "Open task: add tests." }
                ],
                "_meta": {
                    "beforeTokenCount": 142000,
                    "afterTokenCount": 18500
                }
            }
        }
    })
    .to_string();
    assert_eq!(
        parse_session_update_notification(&completed),
        Some(SessionUpdate::CompactionUpdate {
            compaction_id: "c-1".to_string(),
            status: "completed".to_string(),
            summary: Some("Retained architecture notes.\n\nOpen task: add tests.".to_string()),
            error: None,
            before_tokens: Some(142_000),
            after_tokens: Some(18_500),
        })
    );

    let failed = json!({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {
            "sessionId": "s1",
            "update": {
                "sessionUpdate": "compaction_update",
                "compactionId": "c-2",
                "status": "failed",
                "error": "Model unavailable"
            }
        }
    })
    .to_string();
    assert_eq!(
        parse_session_update_notification(&failed),
        Some(SessionUpdate::CompactionUpdate {
            compaction_id: "c-2".to_string(),
            status: "failed".to_string(),
            summary: None,
            error: Some("Model unavailable".to_string()),
            before_tokens: None,
            after_tokens: None,
        })
    );
}

#[test]
fn compaction_helpers_track_chunks_and_slash_command() {
    assert!(is_slash_command("/compact"));
    assert!(is_slash_command("  /help arg"));
    assert!(!is_slash_command("hello /compact"));
    assert!(!is_slash_command("/ path"));
    assert!(is_compact_command("/compact"));
    assert!(is_compact_command("  /COMPACT focus on API changes  "));
    assert!(!is_compact_command("/compactor"));
    assert!(!is_compact_command("please compact this"));

    let mut list = Vec::new();
    apply_compaction_update(
        &mut list,
        "c-1".to_string(),
        "in_progress".to_string(),
        None,
        None,
        None,
        None,
    );
    append_compaction_summary_chunk(&mut list, "c-1".to_string(), "Part 1. ");
    append_compaction_summary_chunk(&mut list, "c-1".to_string(), "Part 2.");
    let final_item = apply_compaction_update(
        &mut list,
        "c-1".to_string(),
        "completed".to_string(),
        None,
        None,
        Some(100_000),
        Some(12_000),
    );
    assert_eq!(list.len(), 1);
    assert_eq!(final_item.status, "completed");
    assert_eq!(final_item.summary.as_deref(), Some("Part 1. Part 2."));
    assert_eq!(final_item.before_tokens, Some(100_000));
    assert_eq!(final_item.after_tokens, Some(12_000));
}

#[test]
fn live_compaction_summary_and_error_are_capped_with_utf8_safe_head() {
    let mut list: Vec<PersistedCompaction> = Vec::new();
    let suffix = "\n... [truncated]";
    let prefix = "SUMMARY-START ";

    let huge_chunk = format!(
        "{}{}TAIL-DROPPED",
        prefix,
        "🚀".repeat(MAX_LIVE_COMPACTION_FIELD_BYTES / 4 + 64)
    );
    let first = append_compaction_summary_chunk(&mut list, "cmp-cap".to_string(), &huge_chunk);
    let summary = first.summary.as_deref().expect("summary");
    assert!(summary.len() <= MAX_LIVE_COMPACTION_FIELD_BYTES);
    assert!(summary.starts_with(prefix));
    assert!(summary.ends_with(suffix));
    assert_eq!(summary.matches("... [truncated]").count(), 1);
    assert!(!summary.contains("TAIL-DROPPED"));

    // Additional chunks after the cap keep the head and stay capped.
    append_compaction_summary_chunk(&mut list, "cmp-cap".to_string(), " More summary");
    append_compaction_summary_chunk(&mut list, "cmp-cap".to_string(), &"z".repeat(16 * 1024));
    let appended = list[0].summary.as_deref().expect("appended summary");
    assert!(appended.len() <= MAX_LIVE_COMPACTION_FIELD_BYTES);
    assert!(appended.starts_with(prefix));
    assert!(appended.ends_with(suffix));
    assert_eq!(appended.matches("... [truncated]").count(), 1);
    assert!(!appended.contains("TAIL-DROPPED"));

    let huge_error = format!(
        "ERROR-START {}",
        "e".repeat(MAX_LIVE_COMPACTION_FIELD_BYTES + 512)
    );
    let completed = apply_compaction_update(
        &mut list,
        "cmp-cap".to_string(),
        "failed".to_string(),
        Some(format!(
            "REPLACED-START {}",
            "🚀".repeat(MAX_LIVE_COMPACTION_FIELD_BYTES / 4 + 64)
        )),
        Some(huge_error),
        Some(100_000),
        Some(12_000),
    );
    let summary = completed.summary.as_deref().expect("replaced summary");
    assert!(summary.len() <= MAX_LIVE_COMPACTION_FIELD_BYTES);
    assert!(summary.starts_with("REPLACED-START "));
    assert!(summary.ends_with(suffix));
    let error = completed.error.as_deref().expect("capped error");
    assert!(error.len() <= MAX_LIVE_COMPACTION_FIELD_BYTES);
    assert!(error.starts_with("ERROR-START "));
    assert!(error.ends_with(suffix));
}

struct CompactionMockTransport {
    prompts_received: StdMutex<Vec<String>>,
    turn_index: AtomicUsize,
    emit_protocol_compaction_on_turn: Option<usize>,
    advertise_compact_on_turn: Option<usize>,
    silent_turn: Option<usize>,
}

impl CompactionMockTransport {
    fn new(emit_protocol_compaction_on_turn: Option<usize>) -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            turn_index: AtomicUsize::new(0),
            emit_protocol_compaction_on_turn,
            advertise_compact_on_turn: None,
            silent_turn: None,
        })
    }

    fn with_advertised_compact() -> Arc<Self> {
        Arc::new(Self {
            prompts_received: StdMutex::new(Vec::new()),
            turn_index: AtomicUsize::new(0),
            emit_protocol_compaction_on_turn: None,
            advertise_compact_on_turn: Some(0),
            silent_turn: Some(0),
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
}

#[async_trait]
impl Transport for CompactionMockTransport {
    async fn send(&self, _message: String) -> TransportResult<()> {
        Ok(())
    }

    async fn recv(&self) -> TransportResult<Option<String>> {
        Ok(None)
    }

    async fn request_response(&self, request: String) -> TransportResult<String> {
        let id = Self::extract_id(&request);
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
        let id = Self::extract_id(&request);
        let turn = self.turn_index.fetch_add(1, Ordering::SeqCst);
        let prompt = Self::extract_prompt_text(&request);
        self.prompts_received.lock().unwrap().push(prompt);

        if self.advertise_compact_on_turn == Some(turn) {
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-compact-session",
                        "update": {
                            "sessionUpdate": "available_commands_update",
                            "availableCommands": [
                                { "name": "/compact", "description": "Compact context" }
                            ]
                        }
                    }
                })
                .to_string(),
            );
        }

        if self.emit_protocol_compaction_on_turn == Some(turn) {
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-compact-session",
                        "update": {
                            "sessionUpdate": "compaction_update",
                            "compactionId": "cmp-1",
                            "status": "in_progress"
                        }
                    }
                })
                .to_string(),
            );
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-compact-session",
                        "update": {
                            "sessionUpdate": "compaction_summary_chunk",
                            "compactionId": "cmp-1",
                            "content": { "type": "text", "text": "Summarized earlier work." }
                        }
                    }
                })
                .to_string(),
            );
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-compact-session",
                        "update": {
                            "sessionUpdate": "compaction_update",
                            "compactionId": "cmp-1",
                            "status": "completed",
                            "_meta": {
                                "beforeTokenCount": 120000,
                                "afterTokenCount": 16000
                            }
                        }
                    }
                })
                .to_string(),
            );
        }

        if self.silent_turn != Some(turn) {
            on_notification(
                json!({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "sessionId": "acp-compact-session",
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": { "type": "text", "text": format!("Reply {}", turn) }
                        }
                    }
                })
                .to_string(),
            );
        }

        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }).to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

#[tokio::test]
async fn protocol_compaction_persists_message_and_reinjects_project_context_once() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let project = create_project(
        &db,
        "CompactionProj".to_string(),
        String::new(),
        "ALWAYS_KEEP_THIS_PROJECT_RULE".to_string(),
        std::env::temp_dir().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let agent = create_agent_connection(
        &db,
        "Mock".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Compaction test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");

    let transport = CompactionMockTransport::new(Some(0));
    let client = Arc::new(AcpClient::from_transport(transport.clone()));
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        CachedAcpSession {
            agent_id: agent.id.clone(),
            client,
            acp_session_id: "acp-compact-session".to_string(),
            config_options: Vec::new(),
            context_sent: true,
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
        },
    );

    // Turn 0: agent emits compaction_update (completed).
    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "First message".to_string(),
        None,
    )
    .await
    .expect("turn 0");

    // Verify persisted compaction message
    let msgs = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    let compaction_msg = msgs
        .iter()
        .find(|m| m.role == "compaction")
        .expect("compaction message persisted");
    let parsed: PersistedCompaction =
        serde_json::from_str(&compaction_msg.content).expect("valid compaction json");
    assert_eq!(parsed.compaction_id, "cmp-1");
    assert_eq!(parsed.status, "completed");
    assert_eq!(parsed.summary.as_deref(), Some("Summarized earlier work."));
    assert_eq!(parsed.before_tokens, Some(120_000));
    assert_eq!(parsed.after_tokens, Some(16_000));

    // Turn 1: should re-inject project instructions WITHOUT [Conversation History].
    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "Second message".to_string(),
        None,
    )
    .await
    .expect("turn 1");

    // Turn 2: should NOT re-inject project instructions again.
    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "Third message".to_string(),
        None,
    )
    .await
    .expect("turn 2");

    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(prompts.len(), 3);
    assert!(!prompts[0].contains("ALWAYS_KEEP_THIS_PROJECT_RULE"));
    assert!(
        prompts[1].contains("ALWAYS_KEEP_THIS_PROJECT_RULE"),
        "Expected project instructions to be re-injected after compaction, got: {}",
        prompts[1]
    );
    assert!(
        !prompts[1].contains("[Conversation History]"),
        "Should not replay raw conversation history after compaction"
    );
    assert!(
        !prompts[2].contains("ALWAYS_KEEP_THIS_PROJECT_RULE"),
        "Should only re-inject once after compaction"
    );
}

#[tokio::test]
async fn slash_compact_without_protocol_update_persists_divider_and_reinjects_context() {
    let db = init_memory_db().await.expect("init memory db");
    let acp_manager = Arc::new(AcpSessionManager::default());

    let project = create_project(
        &db,
        "SlashCompactProj".to_string(),
        String::new(),
        "SLASH_COMPACT_PROJECT_RULE".to_string(),
        std::env::temp_dir().to_string_lossy().to_string(),
        None,
        None,
        None,
    )
    .await
    .expect("create project");
    let agent = create_agent_connection(
        &db,
        "Mock".to_string(),
        "stdio".to_string(),
        json!({ "command": "mock" }).to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = create_session(
        &db,
        Some(project.id.clone()),
        "Slash compact test".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create session");

    let transport = CompactionMockTransport::with_advertised_compact();
    let client = Arc::new(AcpClient::from_transport(transport.clone()));
    acp_manager.sessions.lock().await.insert(
        session.id.clone(),
        CachedAcpSession {
            agent_id: agent.id.clone(),
            client,
            acp_session_id: "acp-compact-session".to_string(),
            config_options: Vec::new(),
            context_sent: false,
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
        },
    );

    struct RecordingSink(StdMutex<Vec<(String, Value)>>);
    impl EventSink for RecordingSink {
        fn emit(&self, event: &str, payload: Value) {
            self.0.lock().unwrap().push((event.to_string(), payload));
        }
    }
    let sink = Arc::new(RecordingSink(StdMutex::new(Vec::new())));

    send_prompt(
        Some(sink.clone()),
        &db,
        &acp_manager,
        session.id.clone(),
        "  /compact keep API details  ".to_string(),
        None,
    )
    .await
    .expect("slash compact turn");

    let emitted = sink.0.lock().unwrap().clone();
    assert!(
        !emitted.iter().any(|(ev, p)| ev == "prompt-update" && p["type"] == "error"),
        "Silent /compact should not emit a 'no text response' error event: {:?}",
        emitted
    );
    assert!(
        emitted
            .iter()
            .any(|(ev, p)| ev == "prompt-update" && p["type"] == "compactionUpdate"),
        "Expected compactionUpdate event on silent /compact"
    );

    let msgs = list_messages_for_session(&db, session.id.clone())
        .await
        .expect("list messages");
    assert!(
        msgs.iter().any(|m| m.role == "compaction"),
        "Expected synthetic compaction divider message for advertised /compact"
    );

    send_prompt(
        None,
        &db,
        &acp_manager,
        session.id.clone(),
        "Follow-up".to_string(),
        None,
    )
    .await
    .expect("follow-up turn");

    let prompts = transport.prompts_received.lock().unwrap().clone();
    assert_eq!(
        prompts[0], "/compact keep API details",
        "Slash command must be sent raw without context prefixes"
    );
    assert!(prompts[1].contains("SLASH_COMPACT_PROJECT_RULE"));
}
