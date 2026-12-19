use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

use helix_core::db::init_memory_db;
use helix_core::events::EventSink;
use helix_core::secrets::{SecretKeySource, SecretStore};
use helix_core::service::{self, AcpSessionManager, PendingPermission};
use helix_core::voice_live::{
    create_voice_live_session_token_with_endpoints, execute_voice_live_tool,
    get_voice_live_key_status, load_voice_live_config, resolve_provider_api_key,
    save_voice_live_config, voice_live_tool_declarations, CreateVoiceLiveTokenRequest,
    VoiceLiveConfig, VoiceLiveEndpoints, VoiceLiveInputMode, VoiceLiveProactiveEvents,
    VoiceLiveProvider, DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_SECRET_NAME, DEFAULT_OPENAI_SECRET_NAME,
    MAX_IDLE_TIMEOUT_SECONDS, MIN_IDLE_TIMEOUT_SECONDS,
};

struct RecordingSink {
    events: Mutex<Vec<(String, Value)>>,
}

impl RecordingSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            events: Mutex::new(Vec::new()),
        })
    }

    fn take_events(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }
}

impl EventSink for RecordingSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

/// Spawns a single-request mock HTTP server that captures the raw request and replies with the given status & JSON body.
async fn spawn_mock_http_server(
    status_line: &'static str,
    response_body: String,
) -> (String, oneshot::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (tx, rx) = oneshot::channel();

    tokio::spawn(async move {
        if let Ok((mut socket, _)) = listener.accept().await {
            let mut buf = vec![0u8; 16384];
            let n = socket.read(&mut buf).await.unwrap_or(0);
            let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
            let _ = tx.send(req_str);

            let resp = format!(
                "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                status_line,
                response_body.len(),
                response_body
            );
            let _ = socket.write_all(resp.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });

    (format!("http://{}", addr), rx)
}

#[tokio::test]
async fn voice_live_config_defaults_normalization_and_persistence() {
    let db = init_memory_db().await.expect("init db");

    let default_cfg = load_voice_live_config(&db).await;
    assert!(!default_cfg.enabled);
    assert_eq!(default_cfg.provider, VoiceLiveProvider::Gemini);
    assert_eq!(default_cfg.model, DEFAULT_GEMINI_MODEL);
    assert_eq!(default_cfg.gemini_secret_name, DEFAULT_GEMINI_SECRET_NAME);
    assert_eq!(default_cfg.openai_secret_name, DEFAULT_OPENAI_SECRET_NAME);
    assert_eq!(default_cfg.idle_timeout_seconds, 300);
    assert_eq!(default_cfg.input_mode, VoiceLiveInputMode::Continuous);
    assert!(default_cfg.proactive_events.permissions);
    assert!(default_cfg.proactive_events.questions);
    assert!(default_cfg.proactive_events.completions);
    assert!(default_cfg.proactive_events.errors);
    assert!(!default_cfg.proactive_events.tool_chatter);

    // Legacy 09-2025 preview model auto-upgrades to 12-2025 default on normalize
    let legacy = VoiceLiveConfig {
        provider: VoiceLiveProvider::Gemini,
        model: "gemini-2.5-flash-native-audio-preview-09-2025".to_string(),
        ..VoiceLiveConfig::default()
    }
    .normalized();
    assert_eq!(legacy.model, DEFAULT_GEMINI_MODEL);

    // Save custom config with out-of-range timeout & blank secret name -> should normalize
    let custom = VoiceLiveConfig {
        enabled: true,
        provider: VoiceLiveProvider::Openai,
        model: "  gpt-realtime  ".to_string(),
        voice: "  verse ".to_string(),
        gemini_secret_name: "   ".to_string(),
        openai_secret_name: "MY_OPENAI_KEY".to_string(),
        proactive_events: VoiceLiveProactiveEvents {
            permissions: true,
            questions: false,
            completions: true,
            errors: true,
            tool_chatter: true,
        },
        idle_timeout_seconds: 5, // below min
        input_mode: VoiceLiveInputMode::PushToTalk,
    };

    let saved = save_voice_live_config(&db, custom).await.expect("save config");
    assert!(saved.enabled);
    assert_eq!(saved.provider, VoiceLiveProvider::Openai);
    assert_eq!(saved.model, "gpt-realtime");
    assert_eq!(saved.voice, "verse");
    assert_eq!(saved.gemini_secret_name, DEFAULT_GEMINI_SECRET_NAME);
    assert_eq!(saved.openai_secret_name, "MY_OPENAI_KEY");
    assert_eq!(saved.idle_timeout_seconds, MIN_IDLE_TIMEOUT_SECONDS);
    assert_eq!(saved.input_mode, VoiceLiveInputMode::PushToTalk);
    assert!(!saved.proactive_events.questions);
    assert!(saved.proactive_events.tool_chatter);

    let reloaded = load_voice_live_config(&db).await;
    assert_eq!(reloaded, saved);

    // Clamp above max
    let mut high = reloaded;
    high.idle_timeout_seconds = 99_999;
    let saved_high = save_voice_live_config(&db, high).await.unwrap();
    assert_eq!(saved_high.idle_timeout_seconds, MAX_IDLE_TIMEOUT_SECONDS);
}

#[tokio::test]
async fn voice_live_api_key_resolution_uses_secret_store_and_never_leaks_key() {
    let db = init_memory_db().await.expect("init db");
    let store = SecretStore::with_master_key([7u8; 32], SecretKeySource::Ephemeral);

    // Use unique secret names to avoid colliding with any host environment variables.
    let mut cfg = VoiceLiveConfig::default();
    cfg.gemini_secret_name = "HELIX_TEST_GEMINI_SECRET_ONLY".to_string();
    cfg.openai_secret_name = "HELIX_TEST_OPENAI_SECRET_ONLY".to_string();
    save_voice_live_config(&db, cfg.clone()).await.unwrap();

    store
        .create_secret(
            &db,
            "HELIX_TEST_GEMINI_SECRET_ONLY",
            "raw-gemini-key-12345",
            "Test Gemini key",
        )
        .await
        .unwrap();

    let (resolved, source) =
        resolve_provider_api_key(&db, &store, &cfg, VoiceLiveProvider::Gemini)
            .await
            .expect("resolve gemini key");
    assert_eq!(resolved.as_str(), "raw-gemini-key-12345");
    assert_eq!(source, "secret_store");

    let status = get_voice_live_key_status(&db, &store).await;
    assert!(status.gemini.configured);
    assert_eq!(status.gemini.source, "secret_store");
    let status_json = serde_json::to_string(&status).unwrap();
    assert!(!status_json.contains("raw-gemini-key-12345"));
}

#[tokio::test]
async fn create_gemini_ephemeral_token_and_redact_errors() {
    let db = init_memory_db().await.expect("init db");
    let store = SecretStore::with_master_key([11u8; 32], SecretKeySource::Ephemeral);

    let mut cfg = VoiceLiveConfig::default();
    cfg.gemini_secret_name = "HELIX_TEST_GEMINI_TOKEN_KEY".to_string();
    save_voice_live_config(&db, cfg).await.unwrap();

    store
        .create_secret(
            &db,
            "HELIX_TEST_GEMINI_TOKEN_KEY",
            "AIza-super-secret-raw-key",
            "Gemini test key",
        )
        .await
        .unwrap();

    let (mock_url, req_rx) = spawn_mock_http_server(
        "200 OK",
        json!({
            "name": "auth_tokens/ephemeral-gemini-token-abc",
            "expireTime": "2026-12-19T15:00:00Z"
        })
        .to_string(),
    )
    .await;

    let endpoints = VoiceLiveEndpoints {
        gemini_auth_token_url: format!("{}/v1alpha/auth_tokens", mock_url),
        gemini_ws_url: "wss://example.test/gemini-live".to_string(),
        ..VoiceLiveEndpoints::default()
    };

    let token = create_voice_live_session_token_with_endpoints(
        &db,
        &store,
        CreateVoiceLiveTokenRequest {
            provider: Some(VoiceLiveProvider::Gemini),
            model: Some("gemini-2.5-flash-native-audio-preview-09-2025".to_string()),
            voice: Some("Aoede".to_string()),
        },
        &endpoints,
    )
    .await
    .expect("mint gemini ephemeral token");

    assert_eq!(token.provider, VoiceLiveProvider::Gemini);
    assert_eq!(token.token, "auth_tokens/ephemeral-gemini-token-abc");
    assert_eq!(token.voice, "Aoede");
    assert_eq!(token.endpoint_url, "wss://example.test/gemini-live");
    assert_eq!(token.expires_at.as_deref(), Some("2026-12-19T15:00:00Z"));
    assert!(!serde_json::to_string(&token)
        .unwrap()
        .contains("AIza-super-secret-raw-key"));

    let captured_req = req_rx.await.unwrap();
    assert!(captured_req.to_ascii_lowercase().contains("x-goog-api-key: aiza-super-secret-raw-key"));
    assert!(captured_req.contains("\"uses\":1"));

    // Error path must redact raw API key if echoed back by upstream
    let (err_url, _err_rx) = spawn_mock_http_server(
        "401 Unauthorized",
        json!({
            "error": { "message": "Invalid key AIza-super-secret-raw-key" }
        })
        .to_string(),
    )
    .await;
    let err_endpoints = VoiceLiveEndpoints {
        gemini_auth_token_url: format!("{}/v1alpha/auth_tokens", err_url),
        ..endpoints
    };
    let err = create_voice_live_session_token_with_endpoints(
        &db,
        &store,
        CreateVoiceLiveTokenRequest {
            provider: Some(VoiceLiveProvider::Gemini),
            ..Default::default()
        },
        &err_endpoints,
    )
    .await
    .expect_err("expected 401 failure");
    assert!(!err.contains("AIza-super-secret-raw-key"));
    assert!(err.contains("[REDACTED]"));
}

#[tokio::test]
async fn create_openai_ephemeral_token_and_redact_errors() {
    let db = init_memory_db().await.expect("init db");
    let store = SecretStore::with_master_key([13u8; 32], SecretKeySource::Ephemeral);

    let mut cfg = VoiceLiveConfig::default();
    cfg.provider = VoiceLiveProvider::Openai;
    cfg.openai_secret_name = "HELIX_TEST_OPENAI_TOKEN_KEY".to_string();
    save_voice_live_config(&db, cfg).await.unwrap();

    store
        .create_secret(
            &db,
            "HELIX_TEST_OPENAI_TOKEN_KEY",
            "sk-live-secret-openai-999",
            "OpenAI test key",
        )
        .await
        .unwrap();

    let (mock_url, req_rx) = spawn_mock_http_server(
        "200 OK",
        json!({
            "value": "ek_ephemeral_openai_secret_xyz",
            "expires_at": 1797692400
        })
        .to_string(),
    )
    .await;

    let endpoints = VoiceLiveEndpoints {
        openai_client_secrets_url: format!("{}/v1/realtime/client_secrets", mock_url),
        openai_realtime_calls_url: "https://example.test/v1/realtime/calls".to_string(),
        ..VoiceLiveEndpoints::default()
    };

    let token = create_voice_live_session_token_with_endpoints(
        &db,
        &store,
        CreateVoiceLiveTokenRequest {
            provider: Some(VoiceLiveProvider::Openai),
            model: Some("gpt-realtime".to_string()),
            voice: Some("alloy".to_string()),
        },
        &endpoints,
    )
    .await
    .expect("mint openai ephemeral token");

    assert_eq!(token.provider, VoiceLiveProvider::Openai);
    assert_eq!(token.token, "ek_ephemeral_openai_secret_xyz");
    assert_eq!(token.model, "gpt-realtime");
    assert_eq!(token.voice, "alloy");
    assert_eq!(token.endpoint_url, "https://example.test/v1/realtime/calls");
    assert!(token.expires_at.is_some());
    assert!(!serde_json::to_string(&token)
        .unwrap()
        .contains("sk-live-secret-openai-999"));

    let captured_req = req_rx.await.unwrap();
    assert!(captured_req
        .to_ascii_lowercase()
        .contains("authorization: bearer sk-live-secret-openai-999"));
    assert!(captured_req.contains("\"type\":\"realtime\""));
    assert!(captured_req.contains("\"voice\":\"alloy\""));
}

#[tokio::test]
async fn execute_voice_live_tools_workspace_controller_and_guardrails() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingSink::new();
    let event_sink: Arc<dyn EventSink> = sink.clone();

    // Verify all 11 canonical tools are declared
    let decls = voice_live_tool_declarations();
    assert_eq!(decls.as_array().unwrap().len(), 11);

    // Seed a project
    let project = service::create_project(
        &db,
        "Helix Voice".to_string(),
        "Voice controller project".to_string(),
        "".to_string(),
        "C:\\dev\\helix-acp".to_string(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // 1. list_projects
    let res = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "list_projects".to_string(),
        json!({}),
    )
    .await
    .unwrap();
    assert!(res.ok);
    assert_eq!(res.data.as_ref().unwrap()["count"], 1);
    assert_eq!(res.data.as_ref().unwrap()["projects"][0]["id"], project.id);

    // 2. create_session
    let created = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "create_session".to_string(),
        json!({
            "projectId": project.id,
            "title": "Build Voice UI"
        }),
    )
    .await
    .unwrap();
    assert!(created.ok);
    let session_id = created.data.as_ref().unwrap()["session"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        created.ui_action.as_ref().unwrap()["action"],
        "switch_session"
    );

    // Also create a standalone session
    let standalone = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "create_session".to_string(),
        json!({ "title": "Quick Voice Note" }),
    )
    .await
    .unwrap();
    let standalone_id = standalone.data.as_ref().unwrap()["session"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // 3. list_sessions (project-filtered and all)
    let proj_sessions = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "list_sessions".to_string(),
        json!({ "projectId": project.id }),
    )
    .await
    .unwrap();
    assert_eq!(proj_sessions.data.as_ref().unwrap()["count"], 1);

    let all_sessions = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "list_sessions".to_string(),
        json!({}),
    )
    .await
    .unwrap();
    assert_eq!(all_sessions.data.as_ref().unwrap()["count"], 2);

    // 4. switch_session
    let _ = sink.take_events();
    let switched = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "switch_session".to_string(),
        json!({ "sessionId": session_id }),
    )
    .await
    .unwrap();
    assert!(switched.ok);
    let events = sink.take_events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].0, "voice-live-ui-action");
    assert_eq!(events[0].1["sessionId"], session_id);

    // 5. send_prompt & answer_question persist user messages
    let prompt_res = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "send_prompt".to_string(),
        json!({
            "sessionId": session_id,
            "content": "Summarize recent changes"
        }),
    )
    .await
    .unwrap();
    assert!(prompt_res.ok);
    assert_eq!(prompt_res.data.as_ref().unwrap()["dispatched"], true);

    let answer_res = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "answer_question".to_string(),
        json!({
            "sessionId": session_id,
            "answer": "Use Gemini Live as default"
        }),
    )
    .await
    .unwrap();
    assert!(answer_res.ok);
    assert_eq!(answer_res.data.as_ref().unwrap()["answered"], true);

    // 6. get_session_status returns recent messages
    let status = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "get_session_status".to_string(),
        json!({ "sessionId": session_id }),
    )
    .await
    .unwrap();
    assert!(status.ok);
    assert_eq!(status.data.as_ref().unwrap()["messageCount"], 2);

    // 7. navigate_ui
    let _ = sink.take_events();
    let nav = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "navigate_ui".to_string(),
        json!({ "target": "settings", "settingsTab": "voice" }),
    )
    .await
    .unwrap();
    assert!(nav.ok);
    assert_eq!(nav.ui_action.as_ref().unwrap()["target"], "settings");
    assert_eq!(nav.ui_action.as_ref().unwrap()["settingsTab"], "voice");
    let nav_events = sink.take_events();
    assert_eq!(nav_events.len(), 1);
    assert_eq!(nav_events[0].0, "voice-live-ui-action");

    // 8. cancel_session guardrail
    let cancel_unconfirmed = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "cancel_session".to_string(),
        json!({ "sessionId": session_id }),
    )
    .await
    .unwrap();
    assert!(!cancel_unconfirmed.ok);
    assert!(cancel_unconfirmed.confirmation_required);

    let cancel_confirmed = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "cancel_session".to_string(),
        json!({ "sessionId": session_id, "confirmed": true }),
    )
    .await
    .unwrap();
    assert!(cancel_confirmed.ok);
    assert!(!cancel_confirmed.confirmation_required);
    assert_eq!(cancel_confirmed.data.as_ref().unwrap()["cancelled"], true);

    // 9. respond_permission guardrail
    let (perm_tx, mut perm_rx) = oneshot::channel::<Option<String>>();
    acp_manager.pending_permissions.lock().await.insert(
        "req-perm-1".to_string(),
        PendingPermission {
            session_id: session_id.clone(),
            project_id: Some(project.id.clone()),
            tool_name: "run_command".to_string(),
            event_payload: json!({
                "requestId": "req-perm-1",
                "sessionId": session_id,
                "title": "Run git status",
                "toolName": "run_command",
                "options": [
                    { "optionId": "allow_once", "name": "Allow once", "kind": "allow_once" },
                    { "optionId": "reject_once", "name": "Reject", "kind": "reject_once" }
                ]
            }),
            tx: perm_tx,
        },
    );

    let perm_unconfirmed = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "respond_permission".to_string(),
        json!({
            "requestId": "req-perm-1",
            "decision": "allow"
        }),
    )
    .await
    .unwrap();
    assert!(!perm_unconfirmed.ok);
    assert!(perm_unconfirmed.confirmation_required);
    // Permission must still be pending and channel must NOT have received a value
    assert!(perm_rx.try_recv().is_err());
    assert!(acp_manager
        .pending_permissions
        .lock()
        .await
        .contains_key("req-perm-1"));

    let perm_confirmed = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "respond_permission".to_string(),
        json!({
            "requestId": "req-perm-1",
            "decision": "allow",
            "confirmed": true
        }),
    )
    .await
    .unwrap();
    assert!(perm_confirmed.ok);
    assert!(!perm_confirmed.confirmation_required);
    assert_eq!(perm_rx.await.unwrap(), Some("allow_once".to_string()));

    // 10. delete_session guardrail
    let del_unconfirmed = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "delete_session".to_string(),
        json!({ "sessionId": standalone_id }),
    )
    .await
    .unwrap();
    assert!(!del_unconfirmed.ok);
    assert!(del_unconfirmed.confirmation_required);
    // Session must still exist
    assert!(service::get_session(&db, standalone_id.clone()).await.is_ok());

    let del_confirmed = execute_voice_live_tool(
        Some(event_sink.clone()),
        &db,
        acp_manager.clone(),
        "delete_session".to_string(),
        json!({ "sessionId": standalone_id, "confirmed": true }),
    )
    .await
    .unwrap();
    assert!(del_confirmed.ok);
    assert!(!del_confirmed.confirmation_required);
    assert!(service::get_session(&db, standalone_id.clone()).await.is_err());

    // 11. Unknown tool returns error
    let unknown = execute_voice_live_tool(
        Some(event_sink),
        &db,
        acp_manager,
        "drop_all_tables".to_string(),
        json!({}),
    )
    .await;
    assert!(unknown.is_err());
}

#[tokio::test]
async fn voice_live_fuzzy_project_session_agent_resolution_and_filtering() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingSink::new();

    // Create default agent and second agent
    let agent1 = service::create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        json!({ "command": "echo" }).to_string(),
        None,
    )
    .await
    .unwrap();
    let _agent2 = service::create_agent_connection(
        &db,
        "Claude Code".to_string(),
        "stdio".to_string(),
        json!({ "command": "echo" }).to_string(),
        None,
    )
    .await
    .unwrap();

    // Create two projects
    let skyward = service::create_project(
        &db,
        "SKYWARD SALVAGE".to_string(),
        "Game project".to_string(),
        String::new(),
        String::new(),
        Some(agent1.id.clone()),
        None,
        None,
    )
    .await
    .unwrap();
    let health = service::create_project(
        &db,
        "Health".to_string(),
        "Health notes".to_string(),
        String::new(),
        String::new(),
        None,
        None,
        None,
    )
    .await
    .unwrap();

    // Create sessions via voice live using slugged project name & agent name
    let created_biome = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "create_session".to_string(),
        json!({
            "projectId": "skyward_salvage",
            "title": "New Biome",
            "agentConnectionId": "Antigravity"
        }),
    )
    .await
    .expect("create_session by project slug & agent name");
    assert!(created_biome.ok);
    let biome_id = created_biome.data.as_ref().unwrap()["session"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        created_biome.data.as_ref().unwrap()["session"]["projectId"],
        skyward.id
    );
    assert_eq!(
        created_biome.data.as_ref().unwrap()["session"]["projectName"],
        "SKYWARD SALVAGE"
    );
    assert_eq!(
        created_biome.data.as_ref().unwrap()["session"]["agentConnectionId"],
        agent1.id
    );

    // Create session in Health by projectName without agent -> inherits global default agent
    let created_health = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "create_session".to_string(),
        json!({
            "projectName": "health",
            "title": "Morning Stretch"
        }),
    )
    .await
    .expect("create_session by projectName");
    assert_eq!(
        created_health.data.as_ref().unwrap()["session"]["projectId"],
        health.id
    );
    assert!(
        created_health.data.as_ref().unwrap()["session"]["agentConnectionId"]
            .as_str()
            .is_some(),
        "expected default agent fallback"
    );

    // Create standalone session
    let created_standalone = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "create_session".to_string(),
        json!({ "title": "Quick Note" }),
    )
    .await
    .unwrap();
    let standalone_id = created_standalone.data.as_ref().unwrap()["session"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // list_sessions by slugged projectId returns Skyward sessions with projectName
    let skyward_list = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "list_sessions".to_string(),
        json!({ "projectId": "skyward_salvage" }),
    )
    .await
    .unwrap();
    let skyward_sessions = skyward_list.data.as_ref().unwrap()["sessions"]
        .as_array()
        .unwrap();
    assert_eq!(skyward_sessions.len(), 1);
    assert_eq!(skyward_sessions[0]["id"], biome_id);
    assert_eq!(skyward_sessions[0]["projectName"], "SKYWARD SALVAGE");

    // list_sessions with query & limit across all projects
    let queried = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "list_sessions".to_string(),
        json!({ "query": "stretch", "limit": 5 }),
    )
    .await
    .unwrap();
    let q_sessions = queried.data.as_ref().unwrap()["sessions"].as_array().unwrap();
    assert_eq!(q_sessions.len(), 1);
    assert_eq!(q_sessions[0]["title"], "Morning Stretch");
    assert_eq!(q_sessions[0]["projectName"], "Health");

    // list_sessions with standalone alias
    let quick_list = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "list_sessions".to_string(),
        json!({ "projectName": "standalone" }),
    )
    .await
    .unwrap();
    let q_standalone = quick_list.data.as_ref().unwrap()["sessions"]
        .as_array()
        .unwrap();
    assert_eq!(q_standalone.len(), 1);
    assert_eq!(q_standalone[0]["id"], standalone_id);

    // switch_session using composite "project_slug:title_slug"
    let switched = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "switch_session".to_string(),
        json!({ "sessionId": "skyward_salvage:new_biome" }),
    )
    .await
    .expect("switch_session by composite slug");
    assert_eq!(switched.data.as_ref().unwrap()["sessionId"], biome_id);
    assert_eq!(switched.data.as_ref().unwrap()["projectName"], "SKYWARD SALVAGE");

    // get_session_status prioritizes user/assistant messages over tool JSON
    service::create_message(&db, biome_id.clone(), "user".to_string(), "Design a desert biome".to_string(), None).await.unwrap();
    service::create_message(&db, biome_id.clone(), "assistant".to_string(), "Here is the desert biome plan.".to_string(), None).await.unwrap();
    for i in 0..8 {
        service::create_message(
            &db,
            biome_id.clone(),
            "tool".to_string(),
            format!("{{\"tool\":\"read_file\",\"i\":{}}}", i),
            None,
        )
        .await
        .unwrap();
    }
    let status = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "get_session_status".to_string(),
        json!({ "sessionId": "skyward_salvage:new_biome" }),
    )
    .await
    .unwrap();
    let recent = status.data.as_ref().unwrap()["recentMessages"]
        .as_array()
        .unwrap();
    assert_eq!(recent.len(), 2);
    assert_eq!(recent[0]["role"], "user");
    assert_eq!(recent[1]["role"], "assistant");
    assert_eq!(status.data.as_ref().unwrap()["toolMessageCount"], 8);

    // navigate_ui resolves project name to UUID
    let nav = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "navigate_ui".to_string(),
        json!({ "target": "project", "projectId": "SKYWARD SALVAGE" }),
    )
    .await
    .unwrap();
    assert_eq!(nav.ui_action.as_ref().unwrap()["projectId"], skyward.id);

    // delete_session by title enforces confirmation guardrail and resolves cleanly
    let del_unconfirmed = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "delete_session".to_string(),
        json!({ "sessionId": "Morning Stretch" }),
    )
    .await
    .unwrap();
    assert!(del_unconfirmed.confirmation_required);

    let del_confirmed = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "delete_session".to_string(),
        json!({ "sessionId": "Morning Stretch", "confirmed": true }),
    )
    .await
    .unwrap();
    assert!(del_confirmed.ok);
    assert_eq!(del_confirmed.data.as_ref().unwrap()["deleted"], true);

    // Nonexistent project returns friendly error (never raw SQLx error)
    let missing_proj = execute_voice_live_tool(
        Some(sink),
        &db,
        acp_manager,
        "list_sessions".to_string(),
        json!({ "projectId": "nonexistent_proj" }),
    )
    .await
    .unwrap_err();
    assert!(missing_proj.contains("Available projects"));
    assert!(!missing_proj.contains("no rows returned"));
}

#[tokio::test]
async fn voice_live_send_prompt_auto_titles_and_emits_turn_started_and_error_events() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingSink::new();

    // Create default "New Voice Chat" session (no agent configured -> send_prompt will fail asynchronously)
    let created = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "create_session".to_string(),
        json!({}),
    )
    .await
    .unwrap();
    let session_id = created.data.as_ref().unwrap()["session"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        created.data.as_ref().unwrap()["session"]["title"],
        "New Voice Chat"
    );
    let _ = sink.take_events();

    let sent = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "send_prompt".to_string(),
        json!({
            "sessionId": session_id,
            "content": "Summarize the latest Rust release notes"
        }),
    )
    .await
    .unwrap();
    assert!(sent.ok);
    assert_eq!(
        sent.data.as_ref().unwrap()["title"],
        "Summarize the latest Rust release notes"
    );
    assert!(sent.ui_action.as_ref().unwrap()["messageId"].is_string());

    // Give spawned task a moment to emit error events since no agent is configured
    tokio::time::sleep(std::time::Duration::from_millis(80)).await;
    let events = sink.take_events();
    assert!(
        events.iter().any(|(name, payload)| {
            name == "prompt-update"
                && payload["session_id"] == session_id
                && payload["type"] == "turnStarted"
        }),
        "expected prompt-update turnStarted event, got: {:?}",
        events
    );
    assert!(
        events.iter().any(|(name, payload)| {
            name == "prompt-update"
                && payload["session_id"] == session_id
                && payload["type"] == "error"
        }),
        "expected prompt-update error event when send_prompt fails, got: {:?}",
        events
    );
    assert!(
        events.iter().any(|(name, payload)| {
            name == "acp-error" && payload["sessionId"] == session_id
        }),
        "expected acp-error event when send_prompt fails, got: {:?}",
        events
    );
}

#[tokio::test]
async fn voice_live_create_session_with_initial_prompt_atomically_creates_titles_and_dispatches() {
    let db = init_memory_db().await.expect("init db");
    let acp_manager = Arc::new(AcpSessionManager::default());
    let sink = RecordingSink::new();

    let created = execute_voice_live_tool(
        Some(sink.clone()),
        &db,
        acp_manager.clone(),
        "create_session".to_string(),
        json!({
            "prompt": "What is the best way to structure state in React?"
        }),
    )
    .await
    .expect("create_session with prompt");

    assert!(created.ok);
    let data = created.data.as_ref().unwrap();
    let session_id = data["session"]["id"].as_str().unwrap().to_string();
    assert_eq!(data["promptDispatched"], true);
    assert!(data["messageId"].is_string());
    assert_eq!(
        data["session"]["title"],
        "What is the best way to structure state in..."
    );
    assert_eq!(created.ui_action.as_ref().unwrap()["action"], "switch_session");
    assert_eq!(created.ui_action.as_ref().unwrap()["sessionId"], session_id);
    assert!(created.ui_action.as_ref().unwrap()["messageId"].is_string());

    let msgs = service::list_messages_for_session(&db, session_id.clone())
        .await
        .unwrap();
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0].role, "user");
    assert_eq!(
        msgs[0].content,
        "What is the best way to structure state in React?"
    );

    let events = sink.take_events();
    assert!(
        events.iter().any(|(name, payload)| {
            name == "prompt-update"
                && payload["session_id"] == session_id
                && payload["type"] == "turnStarted"
        }),
        "expected turnStarted event on atomic create_session + prompt, got: {:?}",
        events
    );
}
