use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::{json, Value};

use helix_core::acp::client::AcpClient;
use helix_core::acp::transports::{
    Result as TransportResult, ServerRequestHandler, TrafficLogger, Transport,
};
use helix_core::db::init_memory_db;
use helix_core::service::{
    self, build_title_generation_prompt, can_auto_update_session_title, is_default_session_title,
    sanitize_generated_title, shorten_session_title, strip_prompt_metadata_for_title,
    AcpSessionManager, CachedAcpSession,
};

#[test]
fn detects_default_session_titles() {
    assert!(is_default_session_title("New chat"));
    assert!(is_default_session_title("New Chat"));
    assert!(is_default_session_title("  new chat  "));
    assert!(is_default_session_title("Quick chat"));
    assert!(is_default_session_title("Quick Chat"));
    assert!(is_default_session_title("Team session"));
    assert!(is_default_session_title("Team Session"));
    // Captain threads keep their explicit default names unless manually renamed by the user
    assert!(!is_default_session_title("Workspace Captain"));
    assert!(!is_default_session_title("Workspace Captain 2"));
    assert!(!is_default_session_title("helix-acp Captain"));
    assert!(!is_default_session_title("Health Captain"));
    assert!(!is_default_session_title("Audit Repository"));
}

#[test]
fn allows_auto_update_only_for_default_or_provisional_title() {
    assert!(can_auto_update_session_title("New chat", None));
    assert!(can_auto_update_session_title(
        "Audit this repository in parallel",
        Some("Audit this repository in parallel")
    ));
    assert!(!can_auto_update_session_title(
        "My Custom Name",
        Some("Audit this repository in parallel")
    ));
}

#[test]
fn strips_badge_comments_and_leading_slash_command_for_titles() {
    let raw = "<!--HELIX_CHAT_BADGES:{\"command\":{\"name\":\"swarm\"}}-->\n/swarm Audit this repository in parallel with 3 workers";
    assert_eq!(
        strip_prompt_metadata_for_title(raw),
        "Audit this repository in parallel with 3 workers"
    );
    assert_eq!(
        shorten_session_title(raw),
        "Audit this repository in parallel"
    );
}

#[test]
fn sanitizes_generated_titles_from_acp_replies() {
    assert_eq!(
        sanitize_generated_title("Title: \"Parallel Repository Audit.\"\nExtra explanation"),
        "Parallel Repository Audit"
    );
    assert_eq!(
        sanitize_generated_title("## `Fix Tab Focus Bug`"),
        "Fix Tab Focus Bug"
    );
    assert_eq!(
        sanitize_generated_title("Plan title: \"Voice Mode\""),
        "Voice Mode"
    );
}

#[test]
fn rejects_internal_and_bracketed_titles() {
    for raw in [
        "[Helix 0-Token Wakeups]",
        "Title: [Helix 0-Token Wakeups]",
        "## `[Helix 0-Token Wakeups]`",
        "Helix 0-Token Wakeups",
        "[Helix 0-Token Wakeups]\nThe `helix-wakeups` tools are available",
        "[Automation]",
        "[Helix Agent Teamwork — Planning Phase]",
    ] {
        assert_eq!(
            sanitize_generated_title(raw),
            "",
            "internal/bracketed title must be rejected: {:?}",
            raw
        );
    }
    assert_eq!(
        sanitize_generated_title("Christmas Image With Dogs, Cat, and Parrot"),
        "Christmas Image With Dogs, Cat, and Parrot"
    );
}

#[test]
fn strips_wakeup_and_system_preamble_blocks_from_composite_prompts() {
    let composite = "[Helix 0-Token Wakeups]\n\
The `helix-wakeups` tools (`app_schedule_wakeup`, `app_list_wakeups`, `app_cancel_wakeup`) are available in this session.\n\
When waiting on CI checks, ALWAYS call `app_schedule_wakeup` and end your turn cleanly.\n\
Host shell for `checkCommand`: Windows PowerShell.\n\n\
[Host Environment]\nOS: windows\nPreferred shell: powershell\n\n\
Generate me a nice christmas image containing a few dogs a cat and a parrot";
    assert_eq!(
        strip_prompt_metadata_for_title(composite),
        "Generate me a nice christmas image containing a few dogs a cat and a parrot"
    );
    assert_eq!(
        shorten_session_title(composite),
        "Generate me a nice christmas"
    );
    let prompt = build_title_generation_prompt(composite, "");
    assert!(prompt.contains("Generate me a nice christmas image"));
    assert!(!prompt.contains("0-Token Wakeups"));
    assert!(!prompt.contains("Host Environment"));
}

struct MockWakeupTitleTransport {
    prompts: StdMutex<Vec<String>>,
    agent_title: String,
}

impl MockWakeupTitleTransport {
    fn new(agent_title: &str) -> Arc<Self> {
        Arc::new(Self {
            prompts: StdMutex::new(Vec::new()),
            agent_title: agent_title.to_string(),
        })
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
            .and_then(|v| v.get("method").and_then(|m| m.as_str()).map(str::to_string))
            .unwrap_or_default()
    }

    fn extract_prompt_text(request: &str) -> String {
        serde_json::from_str::<Value>(request)
            .ok()
            .and_then(|v| {
                v.get("params")
                    .and_then(|p| p.get("prompt"))
                    .and_then(|arr| arr.as_array())
                    .and_then(|arr| arr.first())
                    .and_then(|block| block.get("text"))
                    .and_then(|t| t.as_str())
                    .map(str::to_string)
            })
            .unwrap_or_default()
    }
}

#[async_trait]
impl Transport for MockWakeupTitleTransport {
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
        let method = Self::extract_method(&request);
        if method != "session/prompt" {
            return Ok(json!({ "jsonrpc": "2.0", "id": id, "result": {} }).to_string());
        }
        self.prompts
            .lock()
            .unwrap()
            .push(Self::extract_prompt_text(&request));
        // Mirrors Copilot CLI ACP: the agent titles the session from the first prompt
        // text, which starts with the Helix wakeups preamble on a fresh chat.
        on_notification(
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": "acp-session-wakeup-title",
                    "update": {
                        "sessionUpdate": "session_info_update",
                        "title": self.agent_title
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
                    "sessionId": "acp-session-wakeup-title",
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": "Here is your image." }
                    }
                }
            })
            .to_string(),
        );
        Ok(json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }).to_string())
    }

    async fn close(&self) -> TransportResult<()> {
        Ok(())
    }
}

#[tokio::test]
async fn fresh_chat_with_wakeups_keeps_prompt_derived_title_when_agent_emits_bracketed_title() {
    let db = init_memory_db().await.expect("init memory db");
    let agent = service::create_agent_connection(
        &db,
        "Copilot ACP Mock".to_string(),
        "stdio".to_string(),
        "{}".to_string(),
        None,
    )
    .await
    .expect("create agent");
    let session = service::create_session(
        &db,
        None,
        "New chat".to_string(),
        Some(agent.id.clone()),
    )
    .await
    .expect("create fresh chat");
    let acp = Arc::new(AcpSessionManager::default());
    let transport = MockWakeupTitleTransport::new("[Helix 0-Token Wakeups]");
    let cached = CachedAcpSession {
        agent_id: agent.id.clone(),
        client: Arc::new(AcpClient::from_transport(transport.clone())),
        acp_session_id: "acp-session-wakeup-title".to_string(),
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
        last_activity: Arc::new(StdMutex::new(Instant::now())),
    };
    acp.sessions
        .lock()
        .await
        .insert(session.id.clone(), cached);
    acp.session_wakeups_mcp
        .lock()
        .unwrap()
        .insert(session.id.clone(), true);

    service::send_prompt(
        None,
        &db,
        &acp,
        session.id.clone(),
        "Generate me a nice christmas image containing a few dogs a cat and a parrot"
            .to_string(),
        None,
    )
    .await
    .expect("send first prompt");
    // Let any detached title-refresh task settle; a failed/empty generation must not
    // clobber the provisional prompt-derived title either.
    tokio::time::sleep(Duration::from_millis(100)).await;

    let updated = service::get_session(&db, session.id.clone())
        .await
        .expect("load session");
    assert_eq!(updated.title, "Generate me a nice christmas");
    assert!(!updated.title.contains("Helix 0-Token Wakeups"));
    assert!(!updated.title.starts_with('['));

    let prompts = transport.prompts.lock().unwrap();
    assert!(
        prompts[0].contains("[Helix 0-Token Wakeups]"),
        "fresh chat prompt should include wakeup guidance; got: {}",
        prompts[0]
    );
}

#[test]
fn builds_title_generation_prompt_with_and_without_reply() {
    let without_reply = build_title_generation_prompt("/plan Add slash command pills", "");
    assert!(without_reply.contains("Add slash command pills"));
    assert!(!without_reply.contains("Assistant reply:"));

    let with_reply = build_title_generation_prompt(
        "/plan Add slash command pills",
        "Here is the implementation plan.",
    );
    assert!(with_reply.contains("Add slash command pills"));
    assert!(with_reply.contains("Assistant reply:"));
    assert!(with_reply.contains("Here is the implementation plan."));
}
