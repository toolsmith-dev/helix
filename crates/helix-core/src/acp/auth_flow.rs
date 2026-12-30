use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, Mutex};
use url::Url;
use uuid::Uuid;

use crate::acp::client::AcpClient;
use crate::acp::discovery::resolve_executable_path;
use crate::acp::transports::enriched_process_path;
use crate::db::Db;
use crate::events::EventSink;
use crate::models::AgentConnection;
use crate::secrets::SecretStore;

pub const AUTH_URL_HELPER_FLAG: &str = "--print-auth-url";
pub const AUTH_URL_MARKER: &str = "__HELIX_AUTH_URL__";
pub const ANTIGRAVITY_AUTH_STDOUT_PREFIX: &str =
    "Open the following link to authenticate the ACP server: ";
pub const ANTIGRAVITY_CODE_REDIRECT_URI: &str = "https://antigravity.google/oauth-callback";
const AUTH_FLOW_TIMEOUT_SECS: u64 = 300;
const MAX_URL_LENGTH: usize = 16_384;
const MAX_TRANSCRIPT_BYTES: usize = 24 * 1024;

/// Entrypoint hook for `helix-server` / Tauri binary when spawned as `BROWSER`
/// to suppress headless browser launches and report the auth URL over stderr.
pub fn maybe_run_browser_helper() -> bool {
    let args: Vec<String> = std::env::args().collect();
    for i in 1..args.len() {
        if args[i] == AUTH_URL_HELPER_FLAG {
            if let Some(target_url) = args.get(i + 1) {
                if let Ok(encoded) = serde_json::to_string(target_url) {
                    let _ = writeln!(std::io::stderr(), "{}{}", AUTH_URL_MARKER, encoded);
                    let _ = std::io::stderr().flush();
                }
            }
            return true;
        }
    }
    false
}

/// Build a `BROWSER` env string that invokes the current executable with `--print-auth-url`.
pub fn build_browser_helper_command() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let exe_str = exe.to_string_lossy();
    if exe_str.contains('\n') || exe_str.contains('\r') || exe_str.contains('\0') {
        return None;
    }
    #[cfg(windows)]
    {
        let normalized = exe_str.replace('\\', "/");
        if normalized.contains(';') {
            return None;
        }
        Some(format!("'{}' '{}' '%s'", normalized.replace('\'', ""), AUTH_URL_HELPER_FLAG))
    }
    #[cfg(not(windows))]
    {
        if exe_str.contains(':') {
            return None;
        }
        let quoted = format!("'{}'", exe_str.replace('\'', "'\"'\"'"));
        Some(format!("{} {} '%s'", quoted, AUTH_URL_HELPER_FLAG))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentAuthMethodInfo {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// `"oauth_code"`, `"oauth_loopback"`, `"acp_agent"`, `"terminal"`, or `"credentials"`
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuthCredentialField {
    pub key: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
    pub secret: bool,
    pub required: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentAuthInteraction {
    BrowserUrl {
        url: String,
        /// `"auto_callback"`, `"paste_code"`, or `"paste_callback_url"`
        mode: String,
        prompt: String,
    },
    Terminal {
        #[serde(rename = "outputChunk")]
        output_chunk: String,
        transcript: String,
        #[serde(rename = "detectedUrls")]
        detected_urls: Vec<String>,
    },
    Credentials {
        fields: Vec<AuthCredentialField>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentAuthStateEvent {
    pub flow_id: String,
    pub agent_connection_id: String,
    /// `"idle"`, `"starting"`, `"waiting"`, `"verifying"`, `"succeeded"`, `"failed"`, `"cancelled"`
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interaction: Option<AgentAuthInteraction>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AuthSubmitPayload {
    Code { code: String },
    CallbackUrl { url: String },
    TerminalInput { data: String },
    TerminalResize { cols: u16, rows: u16 },
    Credentials { values: HashMap<String, String> },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingOAuthUrl {
    pub authorization_url: String,
    pub redirect_uri: String,
    pub state: String,
}

/// Parse and strictly validate a Google OAuth authorization URL emitted by `agy`.
pub fn parse_antigravity_auth_url(
    raw: &str,
    expect_code_redirect: bool,
) -> Result<PendingOAuthUrl, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_URL_LENGTH
        || trimmed.chars().any(char::is_whitespace)
    {
        return Err("Antigravity returned an invalid Google sign-in URL.".to_string());
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| "Antigravity returned an invalid Google sign-in URL.".to_string())?;
    let expected_path = if expect_code_redirect {
        "/o/oauth2/auth"
    } else {
        "/o/oauth2/v2/auth"
    };
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("accounts.google.com")
        || (parsed.path() != expected_path && parsed.path() != "/o/oauth2/v2/auth" && parsed.path() != "/o/oauth2/auth")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
    {
        return Err("Antigravity returned an invalid Google sign-in URL.".to_string());
    }

    let mut states = Vec::new();
    let mut redirects = Vec::new();
    let mut response_types = Vec::new();
    for (k, v) in parsed.query_pairs() {
        match k.as_ref() {
            "state" => states.push(v.into_owned()),
            "redirect_uri" => redirects.push(v.into_owned()),
            "response_type" => response_types.push(v.into_owned()),
            _ => {}
        }
    }

    if states.len() != 1 || redirects.len() != 1 || response_types.len() != 1 {
        return Err("Antigravity returned an incomplete Google sign-in URL.".to_string());
    }
    if response_types[0] != "code" {
        return Err("Antigravity sign-in URL did not request an OAuth code.".to_string());
    }
    let state = states.remove(0);
    let redirect_uri = redirects.remove(0);
    if state.is_empty() || state.len() > 512 || state.chars().any(char::is_whitespace) {
        return Err("Antigravity returned an invalid OAuth state parameter.".to_string());
    }

    if expect_code_redirect {
        if redirect_uri != ANTIGRAVITY_CODE_REDIRECT_URI {
            return Err("Antigravity did not use the expected code redirect URI.".to_string());
        }
    } else {
        let redirect = Url::parse(&redirect_uri)
            .map_err(|_| "Antigravity returned an invalid loopback redirect URI.".to_string())?;
        let port = redirect.port().unwrap_or(0);
        if redirect.scheme() != "http"
            || redirect.host_str() != Some("127.0.0.1")
            || port < 1024
            || redirect.path() != "/"
        {
            return Err("Antigravity returned an invalid loopback redirect URI.".to_string());
        }
    }

    Ok(PendingOAuthUrl {
        authorization_url: trimmed.to_string(),
        redirect_uri,
        state,
    })
}

/// Validate what the user pastes after completing `agy acp --login`:
/// either the raw code token or the full `https://antigravity.google/oauth-callback?...` URL.
pub fn validate_antigravity_code_response(
    pending: &PendingOAuthUrl,
    response: &str,
) -> Result<String, String> {
    let trimmed = response.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("Paste the sign-in code or full callback URL from the Antigravity page.".to_string());
    }
    // Raw code token
    if trimmed.len() <= 2048
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '~' | '-'))
    {
        return Ok(trimmed.to_string());
    }
    // Full callback URL
    if trimmed.len() > MAX_URL_LENGTH || trimmed.chars().any(char::is_whitespace) {
        return Err("Invalid sign-in code or callback URL.".to_string());
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| "Paste a valid sign-in code or full Antigravity callback URL.".to_string())?;
    let base = format!(
        "{}://{}{}",
        parsed.scheme(),
        parsed.host_str().unwrap_or_default(),
        parsed.path()
    );
    if base != pending.redirect_uri || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("This callback URL does not match the active Antigravity sign-in.".to_string());
    }
    let mut states = Vec::new();
    let mut codes = Vec::new();
    for (k, v) in parsed.query_pairs() {
        if k == "state" {
            states.push(v.into_owned());
        } else if k == "code" {
            codes.push(v.into_owned());
        }
    }
    if states.len() != 1 || states[0] != pending.state || codes.len() != 1 || codes[0].is_empty() {
        return Err("This callback URL does not match the active sign-in state.".to_string());
    }
    Ok(trimmed.to_string())
}

/// Validate a pasted loopback redirect URL (e.g., `http://127.0.0.1:54321/?code=...&state=...`)
/// against the pending OAuth flow so the forwarder can never be used for SSRF.
pub fn validate_loopback_callback_url(
    pending: &PendingOAuthUrl,
    callback_url: &str,
) -> Result<Url, String> {
    let trimmed = callback_url.trim();
    if trimmed.len() > MAX_URL_LENGTH {
        return Err("The sign-in callback URL is too long.".to_string());
    }
    let callback = Url::parse(trimmed)
        .map_err(|_| "Paste the complete http://127.0.0.1:... redirect URL from your browser.".to_string())?;
    let expected = Url::parse(&pending.redirect_uri)
        .map_err(|_| "Internal error: invalid pending redirect URI.".to_string())?;

    if callback.scheme() != "http"
        || callback.host_str() != Some("127.0.0.1")
        || callback.port() != expected.port()
        || callback.path() != expected.path()
        || !callback.username().is_empty()
        || callback.password().is_some()
        || callback.fragment().is_some()
    {
        return Err("This redirect URL does not belong to the active sign-in flow.".to_string());
    }

    let mut states = Vec::new();
    let mut codes = Vec::new();
    let mut errors = Vec::new();
    let mut issuers = Vec::new();
    for (k, v) in callback.query_pairs() {
        match k.as_ref() {
            "state" => states.push(v.into_owned()),
            "code" => codes.push(v.into_owned()),
            "error" => errors.push(v.into_owned()),
            "iss" => issuers.push(v.into_owned()),
            _ => {}
        }
    }
    if states.len() != 1 || states[0] != pending.state {
        return Err("The OAuth state in this redirect URL does not match the active sign-in.".to_string());
    }
    let valid_code = codes.len() == 1 && !codes[0].is_empty() && errors.is_empty();
    let valid_error = errors.len() == 1 && !errors[0].is_empty() && codes.is_empty();
    if !valid_code && !valid_error {
        return Err("The redirect URL must contain an OAuth code or error parameter.".to_string());
    }
    if issuers.len() > 1
        || (issuers.len() == 1 && issuers[0] != "https://accounts.google.com")
    {
        return Err("The redirect URL issuer is not valid.".to_string());
    }

    Ok(callback)
}

/// Forward a validated loopback OAuth callback URL to the local CLI listener on `127.0.0.1`.
pub async fn forward_loopback_callback(callback: &Url) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Failed to initialize callback client: {}", e))?;

    let resp = client
        .get(callback.as_str())
        .send()
        .await
        .map_err(|_| "Could not deliver the sign-in response to the local agent listener. Start sign-in again.".to_string())?;

    if resp.status().is_success() || resp.status().is_redirection() {
        Ok(())
    } else {
        Err(format!(
            "Local sign-in listener rejected the callback (HTTP {}).",
            resp.status().as_u16()
        ))
    }
}

/// Strip ANSI VT escape sequences from terminal output for clean URL extraction / display.
pub fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek() {
                Some('[') => {
                    chars.next();
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '\x07' {
                            break;
                        }
                        if ch == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {
                    let _ = chars.next();
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Extract safe `https://` URLs from CLI / PTY output (deduplicated, preserving order).
pub fn extract_https_urls(text: &str) -> Vec<String> {
    let clean = strip_ansi_codes(text);
    let mut urls = Vec::new();
    for token in clean.split_whitespace() {
        let trimmed = token.trim_matches(|c: char| {
            matches!(c, '"' | '\'' | '<' | '>' | '(' | ')' | '[' | ']' | ',' | ';')
        });
        let trimmed = trimmed.trim_end_matches('.');
        if !trimmed.starts_with("https://") || trimmed.len() > MAX_URL_LENGTH {
            continue;
        }
        if let Ok(parsed) = Url::parse(trimmed) {
            if parsed.scheme() == "https"
                && parsed.username().is_empty()
                && parsed.password().is_none()
                && parsed.host_str().is_some()
            {
                let s = parsed.to_string();
                if !urls.contains(&s) {
                    urls.push(s);
                }
            }
        }
    }
    urls
}

/// Extract a URL emitted via our `--print-auth-url` helper marker or `agy`'s stdout prefix.
pub fn extract_marked_auth_url(line: &str) -> Option<String> {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    if let Some(rest) = trimmed.strip_prefix(AUTH_URL_MARKER) {
        return serde_json::from_str::<String>(rest).ok();
    }
    if let Some(rest) = trimmed.strip_prefix(ANTIGRAVITY_AUTH_STDOUT_PREFIX) {
        return Some(rest.trim().to_string());
    }
    None
}

#[cfg(target_os = "linux")]
fn resolve_linux_ca_bundle() -> Option<String> {
    if std::env::var_os("SSL_CERT_FILE").is_some() || std::env::var_os("SSL_CERT_DIR").is_some() {
        return None;
    }
    let nix = std::env::var("NIX_SSL_CERT_FILE").ok();
    let candidates = [
        nix.as_deref(),
        Some("/etc/ssl/certs/ca-bundle.crt"),
        Some("/etc/ssl/certs/ca-certificates.crt"),
        Some("/etc/pki/tls/certs/ca-bundle.crt"),
        Some("/etc/ssl/cert.pem"),
    ];
    for cand in candidates.into_iter().flatten() {
        let p = Path::new(cand);
        if p.is_absolute() && p.is_file() {
            return Some(cand.to_string());
        }
    }
    None
}

#[cfg(not(target_os = "linux"))]
fn resolve_linux_ca_bundle() -> Option<String> {
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ProviderKind {
    Antigravity,
    ClaudeCode,
    Codex,
    DeepSeekHarness,
    OpenCode,
    Omp,
    Jcode,
    Hermes,
    GeminiCli,
    Devin,
    Copilot,
    Generic,
}

fn classify_agent(conn: &AgentConnection) -> (ProviderKind, String, Vec<String>, HashMap<String, String>) {
    let parsed = serde_json::from_str::<Value>(&conn.config).unwrap_or(Value::Null);
    let command = parsed
        .get("command")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let args: Vec<String> = parsed
        .get("args")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let env: HashMap<String, String> = parsed
        .get("env")
        .and_then(|v| v.as_object())
        .map(|obj| {
            obj.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default();

    let stem = Path::new(&command)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(&command)
        .to_ascii_lowercase();
    let joined_args = args.join(" ").to_ascii_lowercase();
    let name_lower = conn.name.to_ascii_lowercase();

    let kind = if stem == "agy" || name_lower.contains("antigravity") {
        ProviderKind::Antigravity
    } else if stem.contains("claude")
        || joined_args.contains("claude-agent-acp")
        || name_lower.contains("claude")
    {
        ProviderKind::ClaudeCode
    } else if stem.contains("codex")
        || joined_args.contains("codex-acp")
        || name_lower.contains("codex")
    {
        ProviderKind::Codex
    } else if stem == "dsh"
        || stem.contains("deepseek")
        || joined_args.contains("deepseek")
        || name_lower.contains("deepseek")
    {
        ProviderKind::DeepSeekHarness
    } else if stem == "opencode" || name_lower.contains("opencode") {
        ProviderKind::OpenCode
    } else if stem == "omp" || name_lower.contains("omp") || name_lower.contains("oh my pi") {
        ProviderKind::Omp
    } else if stem == "jcode" || name_lower.contains("jcode") {
        ProviderKind::Jcode
    } else if stem == "hermes" || name_lower.contains("hermes") {
        ProviderKind::Hermes
    } else if stem == "gemini"
        || joined_args.contains("gemini-cli")
        || name_lower.contains("gemini")
    {
        ProviderKind::GeminiCli
    } else if stem == "devin" || name_lower.contains("devin") {
        ProviderKind::Devin
    } else if stem == "copilot"
        || joined_args.contains("@github/copilot")
        || name_lower.contains("copilot")
    {
        ProviderKind::Copilot
    } else {
        ProviderKind::Generic
    };

    (kind, command, args, env)
}

/// Return available sign-in methods for an agent connection.
pub async fn list_auth_methods_for_agent(
    conn: &AgentConnection,
) -> Vec<AgentAuthMethodInfo> {
    if conn.transport != "stdio" {
        return vec![];
    }
    let (kind, _cmd, _args, _env) = classify_agent(conn);
    match kind {
        ProviderKind::Antigravity => vec![
            AgentAuthMethodInfo {
                id: "agy-google-code".to_string(),
                name: "Google Account (Headless / Code Paste)".to_string(),
                description: Some(
                    "Works on remote headless servers and locally. Opens Google sign-in on your device and pastes the one-time code back.".to_string(),
                ),
                kind: "oauth_code".to_string(),
            },
            AgentAuthMethodInfo {
                id: "agy-google-loopback".to_string(),
                name: "Google Account (Browser Redirect)".to_string(),
                description: Some(
                    "Automatic callback locally, or paste the http://127.0.0.1 redirect URL when authenticating a remote server.".to_string(),
                ),
                kind: "oauth_loopback".to_string(),
            },
            AgentAuthMethodInfo {
                id: "agy-api-key".to_string(),
                name: "Gemini API Key".to_string(),
                description: Some(
                    "Store GEMINI_API_KEY in Helix Secrets and bind it to this agent.".to_string(),
                ),
                kind: "credentials".to_string(),
            },
        ],
        ProviderKind::ClaudeCode => vec![
            AgentAuthMethodInfo {
                id: "acp-verify".to_string(),
                name: "Verify Existing Local Credentials".to_string(),
                description: Some(
                    "Check whether Claude Code is already authenticated locally without starting a new sign-in.".to_string(),
                ),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "claude-terminal".to_string(),
                name: "Claude Account Login (CLI)".to_string(),
                description: Some(
                    "Runs `claude auth login` in an interactive terminal with clickable sign-in URLs.".to_string(),
                ),
                kind: "terminal".to_string(),
            },
            AgentAuthMethodInfo {
                id: "claude-api-key".to_string(),
                name: "Anthropic API Key".to_string(),
                description: Some(
                    "Store ANTHROPIC_API_KEY in Helix Secrets and bind it to this agent.".to_string(),
                ),
                kind: "credentials".to_string(),
            },
        ],
        ProviderKind::Codex => vec![
            AgentAuthMethodInfo {
                id: "acp-verify".to_string(),
                name: "Verify Existing Local Credentials".to_string(),
                description: Some(
                    "Check whether Codex is already authenticated locally without starting a new sign-in.".to_string(),
                ),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "codex-device".to_string(),
                name: "ChatGPT / OpenAI Device Login (Headless)".to_string(),
                description: Some(
                    "Runs `codex login --device-auth` for remote headless servers and local machines.".to_string(),
                ),
                kind: "terminal".to_string(),
            },
            AgentAuthMethodInfo {
                id: "codex-api-key".to_string(),
                name: "OpenAI API Key".to_string(),
                description: Some(
                    "Store OPENAI_API_KEY in Helix Secrets and bind it to this agent.".to_string(),
                ),
                kind: "credentials".to_string(),
            },
        ],
        ProviderKind::DeepSeekHarness => vec![
            AgentAuthMethodInfo {
                id: "acp-verify".to_string(),
                name: "Verify Existing Local Credentials".to_string(),
                description: Some(
                    "Check whether DeepSeek Harness is already authenticated locally via ACP.".to_string(),
                ),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "deepseek-api-key".to_string(),
                name: "DeepSeek API Key".to_string(),
                description: Some(
                    "Store DEEPSEEK_API_KEY in Helix Secrets and bind it to this agent.".to_string(),
                ),
                kind: "credentials".to_string(),
            },
            AgentAuthMethodInfo {
                id: "generic-api-key".to_string(),
                name: "API Key (Environment)".to_string(),
                description: Some(
                    "Store a custom API key in Helix Secrets and bind it to this agent.".to_string(),
                ),
                kind: "credentials".to_string(),
            },
        ],
        ProviderKind::OpenCode => vec![
            AgentAuthMethodInfo {
                id: "acp-verify".to_string(),
                name: "Verify Existing Local Credentials".to_string(),
                description: Some(
                    "Check whether OpenCode is already authenticated locally (environment keys or saved credentials).".to_string(),
                ),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "generic-api-key".to_string(),
                name: "API Key (Environment)".to_string(),
                description: Some(
                    "Store an API key (e.g. OPENAI_API_KEY, ANTHROPIC_API_KEY) in Helix Secrets and bind it to OpenCode.".to_string(),
                ),
                kind: "credentials".to_string(),
            },
            AgentAuthMethodInfo {
                id: "opencode-terminal".to_string(),
                name: "OpenCode Interactive Login (CLI)".to_string(),
                description: Some(
                    "Runs `opencode auth login` in an interactive terminal to connect a new provider.".to_string(),
                ),
                kind: "terminal".to_string(),
            },
        ],
        ProviderKind::Omp => vec![
            AgentAuthMethodInfo {
                id: "acp-verify".to_string(),
                name: "Verify Existing Local Credentials".to_string(),
                description: Some(
                    "Check whether OMP is already authenticated locally without starting a new sign-in.".to_string(),
                ),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "omp-terminal".to_string(),
                name: "OMP Interactive Login".to_string(),
                description: Some("Runs `omp login` in an interactive terminal.".to_string()),
                kind: "terminal".to_string(),
            },
            AgentAuthMethodInfo {
                id: "generic-api-key".to_string(),
                name: "API Key (Environment)".to_string(),
                description: Some("Store an API key in Helix Secrets and bind it to this agent.".to_string()),
                kind: "credentials".to_string(),
            },
        ],
        ProviderKind::Jcode => vec![
            AgentAuthMethodInfo {
                id: "acp-verify".to_string(),
                name: "Verify Existing Local Credentials".to_string(),
                description: Some(
                    "Check whether Jcode is already configured and authenticated locally without starting a new sign-in.".to_string(),
                ),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "jcode-terminal".to_string(),
                name: "Jcode Interactive Login".to_string(),
                description: Some("Runs `jcode login` in an interactive terminal.".to_string()),
                kind: "terminal".to_string(),
            },
            AgentAuthMethodInfo {
                id: "generic-api-key".to_string(),
                name: "API Key (Environment)".to_string(),
                description: Some(
                    "Store an API key in Helix Secrets and bind it to this agent.".to_string(),
                ),
                kind: "credentials".to_string(),
            },
        ],
        ProviderKind::Hermes => vec![
            AgentAuthMethodInfo {
                id: "acp-verify".to_string(),
                name: "Verify Existing Local Credentials".to_string(),
                description: Some(
                    "Check whether Hermes is already authenticated locally via ACP.".to_string(),
                ),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "hermes-terminal".to_string(),
                name: "Hermes CLI Setup".to_string(),
                description: Some("Runs `hermes setup` in an interactive terminal.".to_string()),
                kind: "terminal".to_string(),
            },
            AgentAuthMethodInfo {
                id: "generic-api-key".to_string(),
                name: "API Key (Environment)".to_string(),
                description: Some("Store an API key in Helix Secrets and bind it to this agent.".to_string()),
                kind: "credentials".to_string(),
            },
        ],
        ProviderKind::GeminiCli => vec![
            AgentAuthMethodInfo {
                id: "agy-api-key".to_string(),
                name: "Gemini API Key".to_string(),
                description: Some("Store GEMINI_API_KEY in Helix Secrets and bind it to this agent.".to_string()),
                kind: "credentials".to_string(),
            },
            AgentAuthMethodInfo {
                id: "gemini-terminal".to_string(),
                name: "Gemini CLI Interactive Login".to_string(),
                description: Some("Runs `gemini` in an interactive terminal to complete OAuth sign-in.".to_string()),
                kind: "terminal".to_string(),
            },
        ],
        ProviderKind::Devin => vec![
            AgentAuthMethodInfo {
                id: "acp-verify".to_string(),
                name: "Verify Existing Local Credentials".to_string(),
                description: Some(
                    "Check whether Devin CLI is already authenticated locally via ACP.".to_string(),
                ),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "devin-terminal".to_string(),
                name: "Devin CLI Login".to_string(),
                description: Some(
                    "Runs `devin auth login` in an interactive terminal with clickable sign-in URLs.".to_string(),
                ),
                kind: "terminal".to_string(),
            },
            AgentAuthMethodInfo {
                id: "generic-api-key".to_string(),
                name: "API Key (Environment)".to_string(),
                description: Some(
                    "Store a Devin API key in Helix Secrets and bind it to this agent.".to_string(),
                ),
                kind: "credentials".to_string(),
            },
        ],
        ProviderKind::Copilot => vec![
            AgentAuthMethodInfo {
                id: "acp-verify".to_string(),
                name: "Verify Existing Local Credentials".to_string(),
                description: Some(
                    "Check whether GitHub Copilot CLI is already signed in via ACP.".to_string(),
                ),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "copilot-terminal".to_string(),
                name: "GitHub Account Login (CLI)".to_string(),
                description: Some(
                    "Runs `copilot login` in an interactive terminal with clickable sign-in URLs.".to_string(),
                ),
                kind: "terminal".to_string(),
            },
            AgentAuthMethodInfo {
                id: "copilot-device".to_string(),
                name: "GitHub Device Login (Headless)".to_string(),
                description: Some(
                    "Runs `copilot login --device-code` for remote headless servers and local machines.".to_string(),
                ),
                kind: "terminal".to_string(),
            },
            AgentAuthMethodInfo {
                id: "generic-api-key".to_string(),
                name: "API Key / Token (Environment)".to_string(),
                description: Some(
                    "Store GH_TOKEN or GITHUB_TOKEN in Helix Secrets and bind it to this agent.".to_string(),
                ),
                kind: "credentials".to_string(),
            },
        ],
        ProviderKind::Generic => vec![
            AgentAuthMethodInfo {
                id: "acp-authenticate".to_string(),
                name: "ACP Protocol Sign-In".to_string(),
                description: Some("Use the agent's advertised ACP authenticate method.".to_string()),
                kind: "acp_agent".to_string(),
            },
            AgentAuthMethodInfo {
                id: "generic-api-key".to_string(),
                name: "API Key (Environment)".to_string(),
                description: Some("Store an API key in Helix Secrets and bind it to this agent.".to_string()),
                kind: "credentials".to_string(),
            },
        ],
    }
}

fn credential_fields_for_method(method_id: &str) -> Vec<AuthCredentialField> {
    match method_id {
        "agy-api-key" => vec![AuthCredentialField {
            key: "GEMINI_API_KEY".to_string(),
            label: "Gemini API Key".to_string(),
            placeholder: Some("AIza...".to_string()),
            secret: true,
            required: true,
        }],
        "claude-api-key" => vec![AuthCredentialField {
            key: "ANTHROPIC_API_KEY".to_string(),
            label: "Anthropic API Key".to_string(),
            placeholder: Some("sk-ant-...".to_string()),
            secret: true,
            required: true,
        }],
        "codex-api-key" => vec![AuthCredentialField {
            key: "OPENAI_API_KEY".to_string(),
            label: "OpenAI API Key".to_string(),
            placeholder: Some("sk-...".to_string()),
            secret: true,
            required: true,
        }],
        "deepseek-api-key" => vec![AuthCredentialField {
            key: "DEEPSEEK_API_KEY".to_string(),
            label: "DeepSeek API Key".to_string(),
            placeholder: Some("sk-...".to_string()),
            secret: true,
            required: true,
        }],
        _ => vec![
            AuthCredentialField {
                key: "API_KEY_ENV_NAME".to_string(),
                label: "Environment Variable Name".to_string(),
                placeholder: Some("OPENAI_API_KEY".to_string()),
                secret: false,
                required: true,
            },
            AuthCredentialField {
                key: "API_KEY_VALUE".to_string(),
                label: "API Key Value".to_string(),
                placeholder: Some("sk-...".to_string()),
                secret: true,
                required: true,
            },
        ],
    }
}

struct ActiveFlowHandle {
    agent_connection_id: String,
    input_tx: mpsc::UnboundedSender<AuthSubmitPayload>,
    cancel_tx: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
pub struct AgentAuthManager {
    flows: Arc<Mutex<HashMap<String, ActiveFlowHandle>>>,
}

impl AgentAuthManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn emit_state(sink: &dyn EventSink, event: &AgentAuthStateEvent) {
        if let Ok(val) = serde_json::to_value(event) {
            sink.emit("agent-auth-state", val);
        }
    }

    pub async fn cancel_flow(&self, flow_id: &str, sink: Arc<dyn EventSink>) -> Result<(), String> {
        let mut guard = self.flows.lock().await;
        if let Some(mut handle) = guard.remove(flow_id) {
            if let Some(tx) = handle.cancel_tx.take() {
                let _ = tx.send(());
            }
            Self::emit_state(
                sink.as_ref(),
                &AgentAuthStateEvent {
                    flow_id: flow_id.to_string(),
                    agent_connection_id: handle.agent_connection_id,
                    phase: "cancelled".to_string(),
                    message: Some("Sign-in cancelled.".to_string()),
                    interaction: None,
                },
            );
        }
        Ok(())
    }

    pub async fn submit_response(
        &self,
        flow_id: &str,
        payload: AuthSubmitPayload,
    ) -> Result<(), String> {
        let guard = self.flows.lock().await;
        let handle = guard
            .get(flow_id)
            .ok_or_else(|| "This sign-in flow is no longer active.".to_string())?;
        handle
            .input_tx
            .send(payload)
            .map_err(|_| "This sign-in flow has already finished.".to_string())
    }

    pub async fn start_flow(
        &self,
        db: Db,
        secret_store: Option<Arc<SecretStore>>,
        conn: AgentConnection,
        method_id: String,
        client_mode: String,
        sink: Arc<dyn EventSink>,
    ) -> Result<AgentAuthStateEvent, String> {
        // Cancel any existing flow for the same agent connection
        {
            let mut guard = self.flows.lock().await;
            let stale: Vec<String> = guard
                .iter()
                .filter(|(_, h)| h.agent_connection_id == conn.id)
                .map(|(k, _)| k.clone())
                .collect();
            for old_id in stale {
                if let Some(mut old) = guard.remove(&old_id) {
                    if let Some(tx) = old.cancel_tx.take() {
                        let _ = tx.send(());
                    }
                }
            }
        }

        let flow_id = Uuid::new_v4().to_string();
        let (input_tx, input_rx) = mpsc::unbounded_channel();
        let (cancel_tx, cancel_rx) = oneshot::channel();

        let initial_state = AgentAuthStateEvent {
            flow_id: flow_id.clone(),
            agent_connection_id: conn.id.clone(),
            phase: "starting".to_string(),
            message: Some("Starting sign-in…".to_string()),
            interaction: None,
        };

        {
            let mut guard = self.flows.lock().await;
            guard.insert(
                flow_id.clone(),
                ActiveFlowHandle {
                    agent_connection_id: conn.id.clone(),
                    input_tx,
                    cancel_tx: Some(cancel_tx),
                },
            );
        }

        Self::emit_state(sink.as_ref(), &initial_state);

        let flows_ref = self.flows.clone();
        let fid = flow_id.clone();
        let agent_id = conn.id.clone();
        let sink_task = sink.clone();

        tokio::spawn(async move {
            let outcome = tokio::time::timeout(
                Duration::from_secs(AUTH_FLOW_TIMEOUT_SECS),
                run_auth_driver(
                    db,
                    secret_store,
                    conn,
                    method_id,
                    client_mode,
                    fid.clone(),
                    input_rx,
                    cancel_rx,
                    sink_task.clone(),
                ),
            )
            .await;

            let mut guard = flows_ref.lock().await;
            let still_active = guard.remove(&fid).is_some();
            drop(guard);

            if !still_active {
                return;
            }

            match outcome {
                Ok(Ok(msg)) => {
                    Self::emit_state(
                        sink_task.as_ref(),
                        &AgentAuthStateEvent {
                            flow_id: fid,
                            agent_connection_id: agent_id,
                            phase: "succeeded".to_string(),
                            message: Some(msg),
                            interaction: None,
                        },
                    );
                }
                Ok(Err(err)) => {
                    Self::emit_state(
                        sink_task.as_ref(),
                        &AgentAuthStateEvent {
                            flow_id: fid,
                            agent_connection_id: agent_id,
                            phase: "failed".to_string(),
                            message: Some(err),
                            interaction: None,
                        },
                    );
                }
                Err(_) => {
                    Self::emit_state(
                        sink_task.as_ref(),
                        &AgentAuthStateEvent {
                            flow_id: fid,
                            agent_connection_id: agent_id,
                            phase: "failed".to_string(),
                            message: Some("Sign-in timed out after 5 minutes. Please try again.".to_string()),
                            interaction: None,
                        },
                    );
                }
            }
        });

        Ok(initial_state)
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_auth_driver(
    db: Db,
    secret_store: Option<Arc<SecretStore>>,
    conn: AgentConnection,
    method_id: String,
    client_mode: String,
    flow_id: String,
    mut input_rx: mpsc::UnboundedReceiver<AuthSubmitPayload>,
    mut cancel_rx: oneshot::Receiver<()>,
    sink: Arc<dyn EventSink>,
) -> Result<String, String> {
    let (_provider_kind, raw_command, _args, agent_env) = classify_agent(&conn);
    let resolved_cmd = resolve_executable_path(&raw_command)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| raw_command.clone());

    // 1. Credentials / API key flow (stored in SecretStore and bound to agent config env)
    if matches!(
        method_id.as_str(),
        "agy-api-key" | "claude-api-key" | "codex-api-key" | "deepseek-api-key" | "generic-api-key"
    ) {
        let fields = credential_fields_for_method(&method_id);
        AgentAuthManager::emit_state(
            sink.as_ref(),
            &AgentAuthStateEvent {
                flow_id: flow_id.clone(),
                agent_connection_id: conn.id.clone(),
                phase: "waiting".to_string(),
                message: Some("Enter your API credentials below. Secret values are encrypted in Helix Secrets.".to_string()),
                interaction: Some(AgentAuthInteraction::Credentials { fields }),
            },
        );

        let submitted = tokio::select! {
            _ = &mut cancel_rx => return Err("Sign-in cancelled.".to_string()),
            msg = input_rx.recv() => match msg {
                Some(AuthSubmitPayload::Credentials { values }) => values,
                _ => return Err("Sign-in cancelled.".to_string()),
            }
        };

        let mut env_pairs: Vec<(String, String)> = Vec::new();
        if method_id == "generic-api-key" {
            let var_name = submitted
                .get("API_KEY_ENV_NAME")
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let var_val = submitted
                .get("API_KEY_VALUE")
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            if var_name.is_empty() || var_val.is_empty() {
                return Err("Both environment variable name and API key value are required.".to_string());
            }
            env_pairs.push((var_name, var_val));
        } else {
            for field in credential_fields_for_method(&method_id) {
                let val = submitted
                    .get(&field.key)
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                if field.required && val.is_empty() {
                    return Err(format!("{} is required.", field.label));
                }
                if !val.is_empty() {
                    env_pairs.push((field.key, val));
                }
            }
        }

        let mut parsed_cfg =
            serde_json::from_str::<Value>(&conn.config).unwrap_or_else(|_| json!({}));
        let env_obj = parsed_cfg
            .as_object_mut()
            .ok_or_else(|| "Agent config must be a JSON object.".to_string())?
            .entry("env")
            .or_insert_with(|| json!({}));
        let env_map = env_obj
            .as_object_mut()
            .ok_or_else(|| "Agent config env must be an object.".to_string())?;

        for (env_key, raw_val) in env_pairs {
            let stored_val = if let Some(store) = &secret_store {
                let secret_name = sanitize_secret_name(&format!("{}-{}", conn.name, env_key));
                crate::service::upsert_secret(
                    &db,
                    store,
                    secret_name.clone(),
                    raw_val,
                    Some(format!("API credential for {}", conn.name)),
                )
                .await?;
                format!("{{{{secret:{}}}}}", secret_name)
            } else {
                raw_val
            };
            env_map.insert(env_key, Value::String(stored_val));
        }

        let updated_json = serde_json::to_string_pretty(&parsed_cfg)
            .map_err(|e| format!("Failed to serialize agent config: {}", e))?;
        sqlx::query("UPDATE agent_connections SET config = ? WHERE id = ?")
            .bind(&updated_json)
            .bind(&conn.id)
            .execute(&db)
            .await
            .map_err(|e| format!("Failed to update agent config: {}", e))?;

        return Ok("Credentials saved to Helix Secrets and bound to this agent.".to_string());
    }

    // 2. Antigravity headless code-paste login (`agy acp --login`)
    if method_id == "agy-google-code" {
        return run_antigravity_code_login(
            resolved_cmd,
            agent_env,
            conn.id,
            flow_id,
            input_rx,
            cancel_rx,
            sink,
        )
        .await;
    }

    // 3. Antigravity loopback OAuth login (with local auto-callback or remote callback URL forwarding)
    if method_id == "agy-google-loopback" {
        return run_antigravity_loopback_login(
            resolved_cmd,
            agent_env,
            conn.id,
            flow_id,
            client_mode,
            input_rx,
            cancel_rx,
            sink,
        )
        .await;
    }

    // 4. Verify existing local credentials via ACP initialize + session/new
    if method_id == "acp-verify" {
        return verify_existing_acp_auth(&resolved_cmd, &_args, &agent_env, &mut cancel_rx).await;
    }

    // 5. Generic ACP protocol `authenticate` (with session/new fallback when authMethods is empty)
    if method_id == "acp-authenticate" {
        let client = AcpClient::stdio_with_env(
            resolved_cmd,
            _args,
            None,
            agent_env,
            None,
        )
        .await
        .map_err(|e| format!("Failed to start ACP agent: {}", e))?;
        let init = match tokio::time::timeout(Duration::from_secs(20), client.initialize()).await {
            Ok(Ok(res)) => res,
            Ok(Err(e)) => {
                let _ = client.close().await;
                return Err(format!("ACP initialize failed: {}", e));
            }
            Err(_) => {
                let _ = client.close().await;
                return Err("Timed out waiting for ACP initialize.".to_string());
            }
        };
        if let Some(target_method) = init
            .auth_methods
            .iter()
            .find(|m| m.kind.as_deref().unwrap_or("agent") == "agent")
        {
            let auth_res = client.authenticate(target_method.id.clone()).await;
            let _ = client.close().await;
            auth_res.map_err(|e| format!("ACP authenticate failed: {}", e))?;
            return Ok(format!("Signed in via ACP ({}).", target_method.name));
        }

        // Agent did not advertise an explicit ACP authenticate method (e.g. authMethods: []).
        // Verify whether an ACP session already works with existing local credentials.
        let cwd = std::env::current_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| ".".to_string());
        let sess_res = tokio::time::timeout(Duration::from_secs(20), client.session_new(cwd)).await;
        let _ = client.close().await;
        return match sess_res {
            Ok(Ok(new_res)) => {
                let opt_count = new_res.resolved_config_options().len();
                Ok(format!(
                    "Already authenticated locally ({} option(s) available).",
                    opt_count
                ))
            }
            Ok(Err(e)) => Err(format!(
                "This ACP agent did not advertise an ACP authenticate method, and creating a session failed: {}. Try signing in with an API key instead.",
                e
            )),
            Err(_) => Err(
                "This ACP agent did not advertise an ACP authenticate method, and session verification timed out. Try signing in with an API key instead."
                    .to_string(),
            ),
        };
    }

    // 6. Interactive PTY terminal login for Claude, Codex, OpenCode, OMP, Hermes, Gemini CLI
    let (pty_cmd, pty_args): (String, Vec<String>) = match method_id.as_str() {
        "claude-terminal" => {
            let bin = resolve_executable_path("claude")
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| "claude".to_string());
            (bin, vec!["auth".to_string(), "login".to_string()])
        }
        "codex-device" => {
            let bin = resolve_executable_path("codex")
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| "codex".to_string());
            (bin, vec!["login".to_string(), "--device-auth".to_string()])
        }
        "opencode-terminal" => (resolved_cmd, vec!["auth".to_string(), "login".to_string()]),
        "devin-terminal" => (resolved_cmd, vec!["auth".to_string(), "login".to_string()]),
        "omp-terminal" => (resolved_cmd, vec!["login".to_string()]),
        "jcode-terminal" => (resolved_cmd, vec!["login".to_string()]),
        "hermes-terminal" => (resolved_cmd, vec!["setup".to_string()]),
        "copilot-terminal" => (resolved_cmd, vec!["login".to_string()]),
        "copilot-device" => (
            resolved_cmd,
            vec!["login".to_string(), "--device-code".to_string()],
        ),
        "gemini-terminal" => {
            let bin = resolve_executable_path("gemini")
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or(resolved_cmd);
            (bin, vec![])
        }
        _ => return Err(format!("Unsupported authentication method: {}", method_id)),
    };

    run_pty_terminal_login(
        pty_cmd,
        pty_args,
        agent_env,
        conn.id,
        flow_id,
        input_rx,
        cancel_rx,
        sink,
    )
    .await
}

async fn verify_existing_acp_auth(
    resolved_cmd: &str,
    args: &[String],
    agent_env: &HashMap<String, String>,
    cancel_rx: &mut oneshot::Receiver<()>,
) -> Result<String, String> {
    let client = AcpClient::stdio_with_env(
        resolved_cmd.to_string(),
        args.to_vec(),
        None,
        agent_env.clone(),
        None,
    )
    .await
    .map_err(|e| format!("Failed to start ACP agent: {}", e))?;

    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".to_string());

    let probe_fut = async {
        tokio::time::timeout(Duration::from_secs(20), client.initialize())
            .await
            .map_err(|_| "Timed out waiting for ACP initialize.".to_string())?
            .map_err(|e| format!("ACP initialize failed: {}", e))?;
        let new_res = tokio::time::timeout(Duration::from_secs(30), client.session_new(cwd))
            .await
            .map_err(|_| "Timed out waiting for ACP session/new.".to_string())?
            .map_err(|e| format!("Not authenticated or session failed: {}", e))?;
        let opt_count = new_res.resolved_config_options().len();
        Ok::<String, String>(format!(
            "Already authenticated locally ({} option(s) available).",
            opt_count
        ))
    };

    let result = tokio::select! {
        _ = cancel_rx => Err("Sign-in cancelled.".to_string()),
        res = probe_fut => res,
    };
    let _ = client.close().await;
    result
}

async fn run_antigravity_code_login(
    agy_bin: String,
    agent_env: HashMap<String, String>,
    agent_id: String,
    flow_id: String,
    mut input_rx: mpsc::UnboundedReceiver<AuthSubmitPayload>,
    mut cancel_rx: oneshot::Receiver<()>,
    sink: Arc<dyn EventSink>,
) -> Result<String, String> {
    let mut cmd = Command::new(&agy_bin);
    cmd.args(["acp", "--login"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .envs(&agent_env)
        .env("AGY_ACP_FORCE_FILE_STORAGE", "1")
        .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
        .env("PYTHONUNBUFFERED", "1")
        .env(
            "SSH_CONNECTION",
            std::env::var("SSH_CONNECTION").unwrap_or_else(|_| "127.0.0.1 0 127.0.0.1 0".to_string()),
        );

    if let Some(ca) = resolve_linux_ca_bundle() {
        cmd.env("SSL_CERT_FILE", ca);
    }
    if let Some(browser) = build_browser_helper_command() {
        cmd.env("BROWSER", browser);
    }
    if let Some(path) = enriched_process_path(None) {
        cmd.env("PATH", path);
    }
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch `{} acp --login`: {}", agy_bin, e))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to capture stdin for agy login.".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to capture stdout for agy login.".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "Failed to capture stderr for agy login.".to_string())?;

    let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();
    let tx1 = line_tx.clone();
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let _ = tx1.send(line);
        }
    });
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let _ = line_tx.send(line);
        }
    });

    let mut pending_oauth: Option<PendingOAuthUrl> = None;
    let mut recent_lines: Vec<String> = Vec::new();

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                let _ = child.kill().await;
                return Err("Sign-in cancelled.".to_string());
            }
            maybe_line = line_rx.recv() => {
                let Some(line) = maybe_line else {
                    break;
                };
                if recent_lines.len() >= 10 {
                    recent_lines.remove(0);
                }
                recent_lines.push(line.clone());

                if pending_oauth.is_none() {
                    let candidate = extract_marked_auth_url(&line).or_else(|| {
                        extract_https_urls(&line)
                            .into_iter()
                            .find(|u| u.starts_with("https://accounts.google.com/"))
                    });
                    if let Some(url_str) = candidate {
                        if let Ok(parsed) = parse_antigravity_auth_url(&url_str, true) {
                            AgentAuthManager::emit_state(
                                sink.as_ref(),
                                &AgentAuthStateEvent {
                                    flow_id: flow_id.clone(),
                                    agent_connection_id: agent_id.clone(),
                                    phase: "waiting".to_string(),
                                    message: Some("Open the Google sign-in link on your device, then paste the code shown on the Antigravity page.".to_string()),
                                    interaction: Some(AgentAuthInteraction::BrowserUrl {
                                        url: parsed.authorization_url.clone(),
                                        mode: "paste_code".to_string(),
                                        prompt: "Paste the sign-in code (or full callback URL) here:".to_string(),
                                    }),
                                },
                            );
                            pending_oauth = Some(parsed);
                        }
                    }
                }
            }
            maybe_input = input_rx.recv() => {
                if let Some(AuthSubmitPayload::Code { code }) = maybe_input {
                    let Some(pending) = &pending_oauth else {
                        continue;
                    };
                    match validate_antigravity_code_response(pending, &code) {
                        Ok(valid) => {
                            AgentAuthManager::emit_state(
                                sink.as_ref(),
                                &AgentAuthStateEvent {
                                    flow_id: flow_id.clone(),
                                    agent_connection_id: agent_id.clone(),
                                    phase: "verifying".to_string(),
                                    message: Some("Completing Google sign-in…".to_string()),
                                    interaction: None,
                                },
                            );
                            let line_to_write = format!("{}\n", valid);
                            let _ = stdin.write_all(line_to_write.as_bytes()).await;
                            let _ = stdin.flush().await;
                        }
                        Err(msg) => {
                            AgentAuthManager::emit_state(
                                sink.as_ref(),
                                &AgentAuthStateEvent {
                                    flow_id: flow_id.clone(),
                                    agent_connection_id: agent_id.clone(),
                                    phase: "waiting".to_string(),
                                    message: Some(msg),
                                    interaction: Some(AgentAuthInteraction::BrowserUrl {
                                        url: pending.authorization_url.clone(),
                                        mode: "paste_code".to_string(),
                                        prompt: "Paste the sign-in code (or full callback URL) here:".to_string(),
                                    }),
                                },
                            );
                        }
                    }
                }
            }
            status = child.wait() => {
                let status = status.map_err(|e| format!("Failed waiting for agy login: {}", e))?;
                if status.success() {
                    return Ok("Signed in to Antigravity with Google.".to_string());
                }
                let detail = recent_lines
                    .into_iter()
                    .filter(|l| !l.contains(AUTH_URL_MARKER))
                    .collect::<Vec<_>>()
                    .join(" ");
                return Err(if detail.is_empty() {
                    format!("Antigravity sign-in exited with status {}.", status)
                } else {
                    format!("Antigravity sign-in failed: {}", detail)
                });
            }
        }
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("Failed waiting for agy login: {}", e))?;
    if status.success() {
        Ok("Signed in to Antigravity with Google.".to_string())
    } else {
        Err(format!("Antigravity sign-in exited with status {}.", status))
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_antigravity_loopback_login(
    agy_bin: String,
    mut agent_env: HashMap<String, String>,
    agent_id: String,
    flow_id: String,
    client_mode: String,
    mut input_rx: mpsc::UnboundedReceiver<AuthSubmitPayload>,
    mut cancel_rx: oneshot::Receiver<()>,
    sink: Arc<dyn EventSink>,
) -> Result<String, String> {
    agent_env.insert("AGY_ACP_FORCE_FILE_STORAGE".to_string(), "1".to_string());
    agent_env.insert("AGY_CLI_DISABLE_AUTO_UPDATE".to_string(), "true".to_string());
    agent_env.insert("PYTHONUNBUFFERED".to_string(), "1".to_string());
    if let Some(ca) = resolve_linux_ca_bundle() {
        agent_env.insert("SSL_CERT_FILE".to_string(), ca);
    }
    if let Some(browser) = build_browser_helper_command() {
        agent_env.insert("BROWSER".to_string(), browser);
    }

    let (url_tx, mut url_rx) = mpsc::unbounded_channel::<String>();
    let stderr_cb: crate::acp::transports::StderrCallback = Arc::new(move |line: String| {
        if let Some(u) = extract_marked_auth_url(&line) {
            let _ = url_tx.send(u);
        } else {
            for u in extract_https_urls(&line) {
                if u.starts_with("https://accounts.google.com/") {
                    let _ = url_tx.send(u);
                }
            }
        }
    });

    let client = AcpClient::stdio_with_env(
        agy_bin,
        vec!["acp".to_string()],
        None,
        agent_env,
        Some(stderr_cb),
    )
    .await
    .map_err(|e| format!("Failed to start Antigravity ACP: {}", e))?;

    let _init = client
        .initialize()
        .await
        .map_err(|e| format!("Antigravity initialize failed: {}", e))?;

    let mut auth_fut = Box::pin(client.authenticate("oauth-personal".to_string()));
    let mut pending_oauth: Option<PendingOAuthUrl> = None;
    let is_remote = client_mode == "remote";

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                let _ = client.close().await;
                return Err("Sign-in cancelled.".to_string());
            }
            res = &mut auth_fut => {
                let _ = client.close().await;
                return match res {
                    Ok(_) => Ok("Signed in to Antigravity with Google.".to_string()),
                    Err(e) => Err(format!("Antigravity sign-in failed: {}", e)),
                };
            }
            maybe_url = url_rx.recv() => {
                if let Some(url_str) = maybe_url {
                    if pending_oauth.is_none() {
                        if let Ok(parsed) = parse_antigravity_auth_url(&url_str, false) {
                            let mode = if is_remote { "paste_callback_url" } else { "auto_callback" };
                            let prompt = if is_remote {
                                "After signing in, your browser will redirect to http://127.0.0.1:... and fail to load. Copy that full URL from your browser address bar and paste it here:"
                            } else {
                                "Open the Google sign-in link in your browser. If you are connecting remotely, you can also paste the http://127.0.0.1:... redirect URL below:"
                            };
                            AgentAuthManager::emit_state(
                                sink.as_ref(),
                                &AgentAuthStateEvent {
                                    flow_id: flow_id.clone(),
                                    agent_connection_id: agent_id.clone(),
                                    phase: "waiting".to_string(),
                                    message: Some("Waiting for Google sign-in…".to_string()),
                                    interaction: Some(AgentAuthInteraction::BrowserUrl {
                                        url: parsed.authorization_url.clone(),
                                        mode: mode.to_string(),
                                        prompt: prompt.to_string(),
                                    }),
                                },
                            );
                            pending_oauth = Some(parsed);
                        }
                    }
                }
            }
            maybe_input = input_rx.recv() => {
                if let Some(AuthSubmitPayload::CallbackUrl { url }) = maybe_input {
                    let Some(pending) = &pending_oauth else {
                        continue;
                    };
                    match validate_loopback_callback_url(pending, &url) {
                        Ok(valid_url) => {
                            AgentAuthManager::emit_state(
                                sink.as_ref(),
                                &AgentAuthStateEvent {
                                    flow_id: flow_id.clone(),
                                    agent_connection_id: agent_id.clone(),
                                    phase: "verifying".to_string(),
                                    message: Some("Delivering sign-in callback to server…".to_string()),
                                    interaction: None,
                                },
                            );
                            if let Err(err) = forward_loopback_callback(&valid_url).await {
                                return Err(err);
                            }
                        }
                        Err(msg) => {
                            AgentAuthManager::emit_state(
                                sink.as_ref(),
                                &AgentAuthStateEvent {
                                    flow_id: flow_id.clone(),
                                    agent_connection_id: agent_id.clone(),
                                    phase: "waiting".to_string(),
                                    message: Some(msg),
                                    interaction: Some(AgentAuthInteraction::BrowserUrl {
                                        url: pending.authorization_url.clone(),
                                        mode: "paste_callback_url".to_string(),
                                        prompt: "Paste the complete http://127.0.0.1:... redirect URL from your browser:".to_string(),
                                    }),
                                },
                            );
                        }
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_pty_terminal_login(
    command: String,
    args: Vec<String>,
    agent_env: HashMap<String, String>,
    agent_id: String,
    flow_id: String,
    mut input_rx: mpsc::UnboundedReceiver<AuthSubmitPayload>,
    mut cancel_rx: oneshot::Receiver<()>,
    sink: Arc<dyn EventSink>,
) -> Result<String, String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 24,
            cols: 90,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Failed to open interactive terminal (PTY): {}", e))?;

    let mut cmd_builder = CommandBuilder::new(&command);
    cmd_builder.args(&args);
    for (k, v) in &agent_env {
        cmd_builder.env(k, v);
    }
    if let Some(browser) = build_browser_helper_command() {
        cmd_builder.env("BROWSER", browser);
    }
    if let Some(path) = enriched_process_path(None) {
        cmd_builder.env("PATH", path);
    }

    let mut child = pair
        .slave
        .spawn_command(cmd_builder)
        .map_err(|e| format!("Failed to launch `{}` in interactive terminal: {}", command, e))?;
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Failed to read from PTY: {}", e))?;
    let mut writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Failed to write to PTY: {}", e))?;
    let master = pair.master;

    let (chunk_tx, mut chunk_rx) = mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let text = String::from_utf8_lossy(&buf[..n]).to_string();
                    if chunk_tx.send(text).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let (exit_tx, mut exit_rx) = oneshot::channel::<Result<bool, String>>();
    let mut killer = child.clone_killer();
    std::thread::spawn(move || {
        let res = child
            .wait()
            .map(|status| status.success())
            .map_err(|e| e.to_string());
        let _ = exit_tx.send(res);
    });

    let mut transcript = String::new();
    let mut detected_urls: Vec<String> = Vec::new();

    AgentAuthManager::emit_state(
        sink.as_ref(),
        &AgentAuthStateEvent {
            flow_id: flow_id.clone(),
            agent_connection_id: agent_id.clone(),
            phase: "waiting".to_string(),
            message: Some(format!("Interactive sign-in running (`{}`).", command)),
            interaction: Some(AgentAuthInteraction::Terminal {
                output_chunk: String::new(),
                transcript: String::new(),
                detected_urls: Vec::new(),
            }),
        },
    );

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                let _ = killer.kill();
                return Err("Sign-in cancelled.".to_string());
            }
            maybe_chunk = chunk_rx.recv() => {
                let Some(raw_chunk) = maybe_chunk else {
                    break;
                };
                // Extract any URLs from marker or raw output
                for line in raw_chunk.lines() {
                    if let Some(u) = extract_marked_auth_url(line) {
                        if u.starts_with("https://") && !detected_urls.contains(&u) {
                            detected_urls.push(u);
                        }
                    }
                }
                for u in extract_https_urls(&raw_chunk) {
                    if !detected_urls.contains(&u) {
                        detected_urls.push(u);
                    }
                }

                let cleaned = strip_ansi_codes(&raw_chunk)
                    .lines()
                    .filter(|l| !l.contains(AUTH_URL_MARKER))
                    .collect::<Vec<_>>()
                    .join("\n");
                let cleaned_with_trailing = if raw_chunk.ends_with('\n') && !cleaned.is_empty() {
                    format!("{}\n", cleaned)
                } else {
                    cleaned
                };

                transcript.push_str(&cleaned_with_trailing);
                if transcript.len() > MAX_TRANSCRIPT_BYTES {
                    let cut = transcript.len() - MAX_TRANSCRIPT_BYTES;
                    let safe_cut = transcript.ceil_char_boundary(cut);
                    transcript = transcript[safe_cut..].to_string();
                }

                AgentAuthManager::emit_state(
                    sink.as_ref(),
                    &AgentAuthStateEvent {
                        flow_id: flow_id.clone(),
                        agent_connection_id: agent_id.clone(),
                        phase: "waiting".to_string(),
                        message: None,
                        interaction: Some(AgentAuthInteraction::Terminal {
                            output_chunk: cleaned_with_trailing,
                            transcript: transcript.clone(),
                            detected_urls: detected_urls.clone(),
                        }),
                    },
                );
            }
            maybe_input = input_rx.recv() => {
                match maybe_input {
                    Some(AuthSubmitPayload::TerminalInput { data }) => {
                        let _ = writer.write_all(data.as_bytes());
                        let _ = writer.flush();
                    }
                    Some(AuthSubmitPayload::TerminalResize { cols, rows }) => {
                        let _ = master.resize(PtySize {
                            rows: rows.max(8),
                            cols: cols.max(40),
                            pixel_width: 0,
                            pixel_height: 0,
                        });
                    }
                    _ => {}
                }
            }
            exit_res = &mut exit_rx => {
                return match exit_res {
                    Ok(Ok(true)) => Ok("Interactive sign-in completed successfully.".to_string()),
                    Ok(Ok(false)) => Err("Sign-in command exited with a non-zero status.".to_string()),
                    Ok(Err(e)) => Err(format!("Sign-in process error: {}", e)),
                    Err(_) => Err("Sign-in process terminated unexpectedly.".to_string()),
                };
            }
        }
    }

    match exit_rx.await {
        Ok(Ok(true)) => Ok("Interactive sign-in completed successfully.".to_string()),
        Ok(Ok(false)) => Err("Sign-in command exited with a non-zero status.".to_string()),
        Ok(Err(e)) => Err(format!("Sign-in process error: {}", e)),
        Err(_) => Err("Sign-in process terminated unexpectedly.".to_string()),
    }
}

fn sanitize_secret_name(raw: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "agent-secret".to_string()
    } else {
        trimmed.to_string()
    }
}
