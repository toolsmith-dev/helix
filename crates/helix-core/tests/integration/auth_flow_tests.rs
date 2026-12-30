use std::collections::HashMap;
use std::fs;
use std::sync::{Arc, Mutex};

use chrono::Utc;
use helix_core::acp::auth_flow::{
    extract_https_urls, extract_marked_auth_url, forward_loopback_callback,
    list_auth_methods_for_agent, parse_antigravity_auth_url, strip_ansi_codes,
    validate_antigravity_code_response, validate_loopback_callback_url, AgentAuthManager,
    AgentAuthStateEvent, AuthSubmitPayload, ANTIGRAVITY_AUTH_STDOUT_PREFIX, AUTH_URL_MARKER,
};
use helix_core::db::init_db_at;
use helix_core::events::EventSink;
use helix_core::models::AgentConnection;
use helix_core::secrets::SecretStore;
use helix_core::service::{
    create_agent_connection, error_indicates_needs_auth, get_agent_connection,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

struct CaptureSink {
    events: Arc<Mutex<Vec<(String, serde_json::Value)>>>,
}

impl CaptureSink {
    fn new() -> (Self, Arc<Mutex<Vec<(String, serde_json::Value)>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        (
            Self {
                events: events.clone(),
            },
            events,
        )
    }
}

impl EventSink for CaptureSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        self.events
            .lock()
            .unwrap()
            .push((event.to_string(), payload));
    }
}

#[test]
fn parse_and_validate_antigravity_code_oauth_flow() {
    let url = "https://accounts.google.com/o/oauth2/auth?response_type=code&state=abc123&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";
    let pending = parse_antigravity_auth_url(url, true).expect("valid code oauth url");
    assert_eq!(pending.state, "abc123");
    assert_eq!(
        pending.redirect_uri,
        "https://antigravity.google/oauth-callback"
    );

    // Raw code token accepted
    assert_eq!(
        validate_antigravity_code_response(&pending, "4/0AeaYSH_test-code.123").unwrap(),
        "4/0AeaYSH_test-code.123"
    );

    // Full matching callback URL accepted
    let cb = "https://antigravity.google/oauth-callback?state=abc123&code=mycode";
    assert_eq!(validate_antigravity_code_response(&pending, cb).unwrap(), cb);

    // Mismatched state rejected
    let bad_state = "https://antigravity.google/oauth-callback?state=wrong&code=mycode";
    assert!(validate_antigravity_code_response(&pending, bad_state).is_err());

    // Wrong host rejected
    let evil = "https://evil.example/o/oauth2/auth?response_type=code&state=abc&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback";
    assert!(parse_antigravity_auth_url(evil, true).is_err());
}

#[tokio::test]
async fn validate_and_forward_loopback_callback_prevents_ssrf_and_delivers_locally() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();

    let auth_url = format!(
        "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=xyz789&redirect_uri=http%3A%2F%2F127.0.0.1%3A{}%2F",
        port
    );
    let pending = parse_antigravity_auth_url(&auth_url, false).expect("valid loopback url");

    // SSRF attempt to non-loopback host rejected
    assert!(validate_loopback_callback_url(
        &pending,
        &format!("http://169.254.169.254:{}/?state=xyz789&code=123", port)
    )
    .is_err());

    // Wrong port rejected
    assert!(validate_loopback_callback_url(
        &pending,
        "http://127.0.0.1:9999/?state=xyz789&code=123"
    )
    .is_err());

    // Valid callback URL accepted and forwarded to local TcpListener
    let valid_cb = format!("http://127.0.0.1:{}/?state=xyz789&code=ok_code", port);
    let validated = validate_loopback_callback_url(&pending, &valid_cb).expect("valid cb");

    let server_task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 1024];
        let n = socket.read(&mut buf).await.unwrap();
        let req = String::from_utf8_lossy(&buf[..n]).to_string();
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK")
            .await
            .unwrap();
        req
    });

    forward_loopback_callback(&validated)
        .await
        .expect("forward callback");

    let received_req = server_task.await.unwrap();
    assert!(received_req.starts_with("GET /?state=xyz789&code=ok_code HTTP/1.1"));
}

#[test]
fn ansi_stripping_and_url_extraction_work_on_cli_output() {
    let raw = "\x1b[32mOpen:\x1b[0m https://claude.ai/oauth/authorize?code=123.\n";
    let clean = strip_ansi_codes(raw);
    assert_eq!(clean, "Open: https://claude.ai/oauth/authorize?code=123.\n");

    let urls = extract_https_urls(raw);
    assert_eq!(urls, vec!["https://claude.ai/oauth/authorize?code=123"]);

    let marked = format!(
        "{}\"https://accounts.google.com/o/oauth2/auth?state=1\"",
        AUTH_URL_MARKER
    );
    assert_eq!(
        extract_marked_auth_url(&marked).as_deref(),
        Some("https://accounts.google.com/o/oauth2/auth?state=1")
    );

    let prefixed = format!(
        "{}https://accounts.google.com/o/oauth2/v2/auth?state=2",
        ANTIGRAVITY_AUTH_STDOUT_PREFIX
    );
    assert_eq!(
        extract_marked_auth_url(&prefixed).as_deref(),
        Some("https://accounts.google.com/o/oauth2/v2/auth?state=2")
    );
}

#[tokio::test]
async fn list_auth_methods_returns_provider_specific_options() {
    let agy = AgentConnection {
        id: "1".to_string(),
        name: "Antigravity".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"/usr/local/bin/agy","args":["acp"]}"#.to_string(),
        is_default: true,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };
    let agy_methods = list_auth_methods_for_agent(&agy).await;
    assert!(agy_methods.iter().any(|m| m.id == "agy-google-code"));
    assert!(agy_methods.iter().any(|m| m.id == "agy-google-loopback"));
    assert!(agy_methods.iter().any(|m| m.id == "agy-api-key"));

    let omp = AgentConnection {
        id: "2".to_string(),
        name: "Oh My Pi (OMP)".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"C:\\Users\\a\\omp.cmd","args":["acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };
    let omp_methods = list_auth_methods_for_agent(&omp).await;
    assert!(omp_methods.iter().any(|m| m.id == "omp-terminal"));
    assert_eq!(omp_methods[0].id, "acp-verify");

    let deepseek = AgentConnection {
        id: "3".to_string(),
        name: "DeepSeek Harness".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"C:\\Users\\a\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd","args":["--profile","acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };
    let ds_methods = list_auth_methods_for_agent(&deepseek).await;
    assert_eq!(ds_methods[0].id, "acp-verify");
    assert!(ds_methods.iter().any(|m| m.id == "deepseek-api-key"));
    assert!(!ds_methods.iter().any(|m| m.id == "acp-authenticate"));

    let opencode = AgentConnection {
        id: "4".to_string(),
        name: "OpenCode".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"C:\\nvm4w\\nodejs\\opencode.cmd","args":["acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };
    let oc_methods = list_auth_methods_for_agent(&opencode).await;
    assert_eq!(oc_methods[0].id, "acp-verify");
    assert!(oc_methods.iter().any(|m| m.id == "generic-api-key"));
    assert!(oc_methods.iter().any(|m| m.id == "opencode-terminal"));

    let hermes = AgentConnection {
        id: "5".to_string(),
        name: "Hermes (Local)".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"C:\\Users\\a\\AppData\\Local\\hermes\\bin\\hermes.exe","args":["acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };
    let hermes_methods = list_auth_methods_for_agent(&hermes).await;
    assert_eq!(hermes_methods[0].id, "acp-verify");
    let hermes_term = hermes_methods
        .iter()
        .find(|m| m.id == "hermes-terminal")
        .expect("hermes-terminal method");
    assert!(
        hermes_term
            .description
            .as_deref()
            .unwrap_or_default()
            .contains("hermes setup"),
        "hermes-terminal should use `hermes setup`, not removed `hermes login`"
    );
}

#[test]
fn error_indicates_needs_auth_detects_auth_errors_only() {
    assert!(error_indicates_needs_auth(
        "This client is no longer supported for Gemini Code Assist for individuals."
    ));
    assert!(error_indicates_needs_auth("IneligibleTierError: UNSUPPORTED_CLIENT"));
    assert!(error_indicates_needs_auth("Error 401 Unauthorized: invalid API key"));
    assert!(error_indicates_needs_auth("User is not logged in"));
    assert!(error_indicates_needs_auth("Authentication required for session/new"));

    assert!(!error_indicates_needs_auth("Timed out waiting for ACP initialize after 20s"));
    assert!(!error_indicates_needs_auth("Failed to spawn process: program not found"));
    assert!(!error_indicates_needs_auth("Connection refused"));
}

#[tokio::test]
async fn deepseek_api_key_flow_stores_encrypted_secret_and_binds_env() {
    let dir = std::env::temp_dir().join(format!("helix_auth_ds_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let db = init_db_at(&dir.join("test.db")).await.unwrap();
    let store = Arc::new(SecretStore::init_from_keyfile_dir(&dir).unwrap());

    let conn = create_agent_connection(
        &db,
        "DeepSeek Harness".to_string(),
        "stdio".to_string(),
        r#"{"command":"dsh.cmd","args":["--profile","acp"]}"#.to_string(),
        None,
    )
    .await
    .unwrap();

    let (sink, events) = CaptureSink::new();
    let sink: Arc<dyn EventSink> = Arc::new(sink);
    let mgr = AgentAuthManager::new();

    let started = mgr
        .start_flow(
            db.clone(),
            Some(store.clone()),
            conn.clone(),
            "deepseek-api-key".to_string(),
            "local".to_string(),
            sink.clone(),
        )
        .await
        .unwrap();

    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    let mut values = HashMap::new();
    values.insert("DEEPSEEK_API_KEY".to_string(), "sk-ds-test-key".to_string());
    mgr.submit_response(&started.flow_id, AuthSubmitPayload::Credentials { values })
        .await
        .unwrap();

    for _ in 0..40 {
        let done = events.lock().unwrap().iter().any(|(name, val)| {
            name == "agent-auth-state"
                && serde_json::from_value::<AgentAuthStateEvent>(val.clone())
                    .map(|e| e.phase == "succeeded")
                    .unwrap_or(false)
        });
        if done {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }

    let updated = get_agent_connection(&db, conn.id).await.unwrap();
    assert!(
        updated
            .config
            .contains("{{secret:deepseek-harness-deepseek-api-key}}"),
        "expected secret ref in config, got: {}",
        updated.config
    );
    assert!(!updated.config.contains("sk-ds-test-key"));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn credentials_auth_flow_stores_encrypted_secret_and_updates_agent_env() {
    let dir = std::env::temp_dir().join(format!("helix_auth_cred_{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    let db = init_db_at(&dir.join("test.db")).await.unwrap();
    let store = Arc::new(SecretStore::init_from_keyfile_dir(&dir).unwrap());

    let conn = create_agent_connection(
        &db,
        "Antigravity".to_string(),
        "stdio".to_string(),
        r#"{"command":"agy","args":["acp"]}"#.to_string(),
        None,
    )
    .await
    .unwrap();

    let (sink, events) = CaptureSink::new();
    let sink: Arc<dyn EventSink> = Arc::new(sink);
    let mgr = AgentAuthManager::new();

    let started = mgr
        .start_flow(
            db.clone(),
            Some(store.clone()),
            conn.clone(),
            "agy-api-key".to_string(),
            "remote".to_string(),
            sink.clone(),
        )
        .await
        .unwrap();

    // Wait briefly for the driver to emit waiting state
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;

    let mut values = HashMap::new();
    values.insert("GEMINI_API_KEY".to_string(), "AIza-test-secret-key".to_string());
    mgr.submit_response(&started.flow_id, AuthSubmitPayload::Credentials { values })
        .await
        .unwrap();

    // Wait for completion
    for _ in 0..40 {
        let done = events.lock().unwrap().iter().any(|(name, val)| {
            name == "agent-auth-state"
                && serde_json::from_value::<AgentAuthStateEvent>(val.clone())
                    .map(|e| e.phase == "succeeded")
                    .unwrap_or(false)
        });
        if done {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }

    let updated = get_agent_connection(&db, conn.id).await.unwrap();
    assert!(
        updated.config.contains("{{secret:antigravity-gemini-api-key}}"),
        "expected secret ref in config, got: {}",
        updated.config
    );
    assert!(!updated.config.contains("AIza-test-secret-key"));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn list_auth_methods_for_copilot_includes_verify_login_device_and_token() {
    let copilot = AgentConnection {
        id: "copilot-test".to_string(),
        name: "GitHub Copilot CLI".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"copilot","args":["--acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };

    let methods = list_auth_methods_for_agent(&copilot).await;
    let ids: Vec<&str> = methods.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "acp-verify",
            "copilot-terminal",
            "copilot-device",
            "generic-api-key"
        ]
    );
    assert_eq!(methods[0].kind, "acp_agent");
    assert_eq!(methods[1].kind, "terminal");
    assert_eq!(methods[2].kind, "terminal");
    assert_eq!(methods[3].kind, "credentials");
    assert!(
        methods
            .iter()
            .find(|m| m.id == "copilot-device")
            .and_then(|m| m.description.as_deref())
            .unwrap_or_default()
            .contains("copilot login --device-code"),
        "copilot-device should run `copilot login --device-code`"
    );

    // npx @github/copilot and path-qualified copilot.cmd classify as Copilot too
    let npx_conn = AgentConnection {
        id: "copilot-npx".to_string(),
        name: "My Custom Agent".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"npx","args":["-y","@github/copilot","--acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };
    let npx_ids: Vec<String> = list_auth_methods_for_agent(&npx_conn)
        .await
        .into_iter()
        .map(|m| m.id)
        .collect();
    assert_eq!(
        npx_ids,
        vec![
            "acp-verify",
            "copilot-terminal",
            "copilot-device",
            "generic-api-key"
        ]
    );

    let cmd_conn = AgentConnection {
        id: "copilot-cmd".to_string(),
        name: "Agent".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"C:\\nvm4w\\nodejs\\copilot.cmd","args":["--acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };
    let cmd_ids: Vec<String> = list_auth_methods_for_agent(&cmd_conn)
        .await
        .into_iter()
        .map(|m| m.id)
        .collect();
    assert_eq!(
        cmd_ids,
        vec![
            "acp-verify",
            "copilot-terminal",
            "copilot-device",
            "generic-api-key"
        ]
    );

    // Unrelated agents keep their own provider kind
    let claude = AgentConnection {
        id: "claude-test".to_string(),
        name: "Claude Code".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"npx","args":["-y","@agentclientprotocol/claude-agent-acp"]}"#
            .to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };
    let claude_ids: Vec<String> = list_auth_methods_for_agent(&claude)
        .await
        .into_iter()
        .map(|m| m.id)
        .collect();
    assert_eq!(
        claude_ids,
        vec!["acp-verify", "claude-terminal", "claude-api-key"]
    );
}

#[tokio::test]
async fn list_auth_methods_for_jcode_includes_verify_terminal_and_api_key() {
    let conn = AgentConnection {
        id: "jcode-test".to_string(),
        name: "Jcode".to_string(),
        transport: "stdio".to_string(),
        config: r#"{"command":"jcode","args":["acp"]}"#.to_string(),
        is_default: false,
        default_config_options: "{}".to_string(),
        created_at: Utc::now(),
        agent_kind: None,
    };

    let methods = list_auth_methods_for_agent(&conn).await;
    let ids: Vec<&str> = methods.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(ids, vec!["acp-verify", "jcode-terminal", "generic-api-key"]);
}
