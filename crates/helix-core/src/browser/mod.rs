pub mod cdp;
pub mod mcp;

use std::collections::{HashMap, HashSet};
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{query, query_as};
use tokio::sync::Mutex as TokioMutex;

use crate::db::Db;
use crate::events::EventSink;

use self::cdp::CdpClient;
pub use self::cdp::NativeBrowserDriver;

const BROWSER_CONFIG_KEY: &str = "browser_config";
const HELIX_CDP_PORT_FILE: &str = "helix-cdp-port";

pub fn is_profile_in_use_exit_code(code: Option<i32>) -> bool {
    code == Some(21)
}

pub fn build_manual_login_args(
    port: u16,
    profile_dir: &std::path::Path,
    target_url: &str,
) -> Vec<String> {
    vec![
        format!("--remote-debugging-port={}", port),
        "--remote-debugging-address=127.0.0.1".to_string(),
        "--remote-allow-origins=*".to_string(),
        format!("--user-data-dir={}", profile_dir.to_string_lossy()),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        target_url.to_string(),
    ]
}

pub fn parse_remote_debugging_port_from_cmdline(cmdline: &str) -> Option<u16> {
    for token in cmdline.split_whitespace() {
        let cleaned = token.trim_matches(|c| c == '"' || c == '\'');
        if let Some(port_str) = cleaned.strip_prefix("--remote-debugging-port=") {
            if let Ok(port) = port_str.parse::<u16>() {
                if port > 0 {
                    return Some(port);
                }
            }
        }
    }
    None
}

pub fn read_saved_cdp_ports(profile_dir: &std::path::Path) -> Vec<u16> {
    let mut ports = Vec::new();
    for file_name in [HELIX_CDP_PORT_FILE, "DevToolsActivePort"] {
        if let Ok(contents) = std::fs::read_to_string(profile_dir.join(file_name)) {
            if let Some(port) = contents
                .lines()
                .next()
                .and_then(|l| l.trim().parse::<u16>().ok())
            {
                if port > 0 && !ports.contains(&port) {
                    ports.push(port);
                }
            }
        }
    }
    ports
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileBrowserProcess {
    pub pid: u32,
    pub cdp_port: Option<u16>,
    pub is_headless: bool,
}

pub fn parse_ps_output_for_profile(ps_output: &str, profile_dir: &str) -> Vec<ProfileBrowserProcess> {
    if profile_dir.trim().is_empty() {
        return Vec::new();
    }
    let mut procs = Vec::new();
    for line in ps_output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let Some(pid_str) = parts.next() else {
            continue;
        };
        let Some(cmdline) = parts.next().map(str::trim) else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        if !cmdline.contains("--user-data-dir=")
            || !cmdline.contains(profile_dir)
            || cmdline.contains("--type=")
        {
            continue;
        }
        procs.push(ProfileBrowserProcess {
            pid,
            cdp_port: parse_remote_debugging_port_from_cmdline(cmdline),
            is_headless: cmdline.to_ascii_lowercase().contains("--headless"),
        });
    }
    procs
}

#[cfg(target_os = "windows")]
fn find_profile_browser_processes(profile_dir: &std::path::Path) -> Vec<ProfileBrowserProcess> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let profile_str = profile_dir.to_string_lossy().to_string();
    let escaped_profile = profile_str.replace('\'', "''");
    let script = format!(
        "Get-CimInstance Win32_Process | Where-Object {{ $_.CommandLine -and $_.CommandLine -like '*--user-data-dir=*{0}*' -and $_.CommandLine -notlike '*--type=*' }} | ForEach-Object {{ \"$($_.ProcessId)|$($_.CommandLine)\" }}",
        escaped_profile
    );

    let output = match Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .output()
    {
        Ok(out) => out,
        Err(_) => return Vec::new(),
    };

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut procs = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((pid_str, cmdline)) = trimmed.split_once('|') {
            if let Ok(pid) = pid_str.trim().parse::<u32>() {
                procs.push(ProfileBrowserProcess {
                    pid,
                    cdp_port: parse_remote_debugging_port_from_cmdline(cmdline),
                    is_headless: cmdline.to_ascii_lowercase().contains("--headless"),
                });
            }
        }
    }
    procs
}

#[cfg(not(target_os = "windows"))]
fn find_profile_browser_processes(profile_dir: &std::path::Path) -> Vec<ProfileBrowserProcess> {
    let profile_str = profile_dir.to_string_lossy().to_string();
    let output = match Command::new("ps")
        .args(["-ax", "-o", "pid=,args="])
        .stdin(Stdio::null())
        .output()
    {
        Ok(out) if out.status.success() => out,
        _ => return Vec::new(),
    };
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_ps_output_for_profile(&stdout, &profile_str)
}

#[cfg(target_os = "windows")]
fn terminate_process_by_pid(pid: u32) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let _ = Command::new("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(not(target_os = "windows"))]
fn terminate_process_by_pid(pid: u32) {
    let _ = Command::new("kill")
        .args(["-TERM", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserConfig {
    pub enabled: bool,
    pub headless: bool,
    pub executable_path: String,
    pub allowed_domains: Vec<String>,
}

impl Default for BrowserConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            headless: true,
            executable_path: String::new(),
            allowed_domains: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserElementRef {
    pub ref_id: String,
    pub tag: String,
    pub role: String,
    pub text: String,
    pub selector: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserActionLog {
    pub timestamp: String,
    pub action: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCursor {
    pub x: f64,
    pub y: f64,
    pub viewport_width: f64,
    pub viewport_height: f64,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BrowserState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub url: String,
    pub title: String,
    pub screenshot_base64: Option<String>,
    pub elements: Vec<BrowserElementRef>,
    pub logs: Vec<BrowserActionLog>,
    pub cursor: Option<BrowserCursor>,
    pub is_open: bool,
    pub headless: bool,
    #[serde(default)]
    pub visible: bool,
}

pub async fn load_browser_config(db: &Db) -> BrowserConfig {
    let row: Option<(String,)> = query_as("SELECT value FROM app_settings WHERE key = ?")
        .bind(BROWSER_CONFIG_KEY)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    match row {
        Some((json,)) => serde_json::from_str::<BrowserConfig>(&json).unwrap_or_default(),
        None => BrowserConfig::default(),
    }
}

pub async fn save_browser_config(
    db: &Db,
    config: BrowserConfig,
) -> Result<BrowserConfig, String> {
    let json = serde_json::to_string(&config).map_err(|e| e.to_string())?;
    let now = Utc::now().to_rfc3339();
    query(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(BROWSER_CONFIG_KEY)
    .bind(json)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(config)
}

pub fn persistent_browser_profile_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local)
                .join("helix-acp-harness")
                .join("browser-profile");
        }
    }
    #[cfg(target_os = "macos")]
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home)
                .join("Library/Application Support/helix-acp-harness/browser-profile");
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
            if !xdg.trim().is_empty() {
                return PathBuf::from(xdg)
                    .join("helix-acp-harness")
                    .join("browser-profile");
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() {
                return PathBuf::from(home).join(".local/share/helix-acp-harness/browser-profile");
            }
        }
    }
    std::env::temp_dir().join("helix-browser-profile")
}

pub fn detect_browser_from_candidates(candidates: &[PathBuf]) -> Option<String> {
    candidates
        .iter()
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().to_string())
}

pub fn detect_system_browser_executable() -> Option<String> {
    let mut candidates = Vec::new();
    #[cfg(target_os = "windows")]
    {
        let bases: Vec<PathBuf> = ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"]
            .iter()
            .filter_map(|env_var| std::env::var(env_var).ok())
            .map(PathBuf::from)
            .collect();
        for rel in [
            "Microsoft/Edge/Application/msedge.exe",
            "Google/Chrome/Application/chrome.exe",
            "BraveSoftware/Brave-Browser/Application/brave.exe",
            "Chromium/Application/chrome.exe",
        ] {
            for base in &bases {
                candidates.push(base.join(rel));
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let mac_rel_paths = [
            "Google Chrome.app/Contents/MacOS/Google Chrome",
            "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "Brave Browser.app/Contents/MacOS/Brave Browser",
            "Chromium.app/Contents/MacOS/Chromium",
        ];
        for rel in mac_rel_paths {
            candidates.push(PathBuf::from("/Applications").join(rel));
        }
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() {
                let user_apps = PathBuf::from(home).join("Applications");
                for rel in mac_rel_paths {
                    candidates.push(user_apps.join(rel));
                }
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        for bin in [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
            "/usr/bin/brave-browser",
            "/usr/local/bin/google-chrome",
            "/usr/local/bin/chromium",
            "/snap/bin/chromium",
            "/snap/bin/brave",
        ] {
            candidates.push(PathBuf::from(bin));
        }
    }
    detect_browser_from_candidates(&candidates)
}

pub fn normalize_browser_url(raw: &str) -> String {
    let mut trimmed = raw.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        trimmed = trimmed[1..trimmed.len() - 1].trim();
    }
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("file://") {
        let rest = &trimmed[7..];
        let normalized_rest = rest.replace('\\', "/").replace(' ', "%20");
        let rest_bytes = normalized_rest.as_bytes();
        if rest_bytes.len() >= 3
            && rest_bytes[0].is_ascii_alphabetic()
            && rest_bytes[1] == b':'
            && rest_bytes[2] == b'/'
        {
            return format!("file:///{}", normalized_rest);
        }
        return format!("file://{}", normalized_rest);
    }
    let bytes = trimmed.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        let normalized = trimmed.replace('\\', "/").replace(' ', "%20");
        return format!("file:///{}", normalized);
    }
    if trimmed.starts_with('/') && !trimmed.starts_with("//") {
        let normalized = trimmed.replace(' ', "%20");
        return format!("file://{}", normalized);
    }
    trimmed.to_string()
}

pub fn is_url_allowed(url: &str, allowed_domains: &[String]) -> Result<(), String> {
    let normalized = normalize_browser_url(url);
    let trimmed = normalized.trim();
    if trimmed.is_empty() {
        return Err("URL cannot be empty".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("file://") {
        if rest.trim_start_matches('/').is_empty() {
            return Err("file:// URL is missing a path".to_string());
        }
        return Ok(());
    }
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return Err("Only http://, https://, and file:// URLs are allowed".to_string());
    };
    let host_port = rest.split('/').next().unwrap_or("");
    let host = host_port.split(':').next().unwrap_or("").trim();
    if host.is_empty() {
        return Err("URL is missing a host".to_string());
    }
    let clean_allowed: Vec<String> = allowed_domains
        .iter()
        .map(|d| d.trim().to_ascii_lowercase())
        .filter(|d| !d.is_empty())
        .collect();
    if clean_allowed.is_empty() {
        return Ok(());
    }
    let matched = clean_allowed.iter().any(|domain| {
        host == domain.as_str() || host.ends_with(&format!(".{}", domain))
    });
    if !matched {
        return Err(format!(
            "Domain '{}' is not in the configured allowed_domains list",
            host
        ));
    }
    Ok(())
}

struct BrowserInner {
    session_id: Option<String>,
    cdp_port: Option<u16>,
    target_id: Option<String>,
    child: Option<Child>,
    cdp: Option<Arc<CdpClient>>,
    native_driver: Option<Arc<dyn NativeBrowserDriver>>,
    state: BrowserState,
    ref_map: HashMap<String, String>,
    event_sink: Option<Arc<dyn EventSink>>,
}

impl Default for BrowserInner {
    fn default() -> Self {
        Self {
            session_id: None,
            cdp_port: None,
            target_id: None,
            child: None,
            cdp: None,
            native_driver: None,
            state: BrowserState::default(),
            ref_map: HashMap::new(),
            event_sink: None,
        }
    }
}

impl Drop for BrowserInner {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[derive(Default)]
pub struct BrowserManager {
    inner: TokioMutex<BrowserInner>,
}

impl BrowserManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn for_session(session_id: String) -> Self {
        let mut inner = BrowserInner::default();
        inner.state.session_id = Some(session_id.clone());
        inner.session_id = Some(session_id);
        Self {
            inner: TokioMutex::new(inner),
        }
    }

    pub async fn set_event_sink(&self, sink: Arc<dyn EventSink>) {
        let mut guard = self.inner.lock().await;
        guard.event_sink = Some(sink);
    }

    pub async fn set_native_driver(&self, driver: Arc<dyn NativeBrowserDriver>) {
        let mut guard = self.inner.lock().await;
        guard.native_driver = Some(driver);
    }

    pub async fn get_state(&self) -> BrowserState {
        self.inner.lock().await.state.clone()
    }

    pub async fn connect_cdp_ws(&self, ws_url: &str, headless: bool) -> Result<(), String> {
        let client = CdpClient::connect(ws_url).await?;
        client.enable().await?;
        let mut guard = self.inner.lock().await;
        guard.cdp = Some(Arc::new(client));
        guard.state.is_open = true;
        guard.state.headless = headless;
        Self::push_log(&mut guard, "connect", ws_url);
        Self::emit_state(&guard);
        Ok(())
    }

    async fn try_attach_cdp_port(
        &self,
        http: &reqwest::Client,
        port: u16,
        headless: bool,
        profile_dir: &std::path::Path,
    ) -> Option<Arc<CdpClient>> {
        let is_session_scoped = self.inner.lock().await.session_id.is_some();
        let mut ws_url: Option<String> = None;
        let mut target_id: Option<String> = None;

        // Session-scoped managers allocate their own dedicated tab in the shared browser
        if is_session_scoped {
            let new_url = format!("http://127.0.0.1:{}/json/new?about:blank", port);
            if let Ok(new_resp) = http.put(&new_url).send().await {
                if let Ok(target) = new_resp.json::<Value>().await {
                    ws_url = target
                        .get("webSocketDebuggerUrl")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    target_id = target
                        .get("id")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                }
            }
        }

        if ws_url.is_none() {
            let list_url = format!("http://127.0.0.1:{}/json/list", port);
            let resp = http.get(&list_url).send().await.ok()?;
            let targets = resp.json::<Vec<Value>>().await.ok()?;
            let chosen = targets
                .iter()
                .find(|t| t.get("type").and_then(|v| v.as_str()) == Some("page"))
                .or_else(|| targets.first());
            ws_url = chosen
                .and_then(|t| t.get("webSocketDebuggerUrl"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            target_id = chosen
                .and_then(|t| t.get("id"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            if ws_url.is_none() && targets.is_empty() {
                let new_url = format!("http://127.0.0.1:{}/json/new?about:blank", port);
                if let Ok(new_resp) = http.put(&new_url).send().await {
                    if let Ok(target) = new_resp.json::<Value>().await {
                        ws_url = target
                            .get("webSocketDebuggerUrl")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        target_id = target
                            .get("id")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                    }
                }
            }
        }

        let ws = ws_url?;
        let client = CdpClient::connect(&ws).await.ok()?;
        client.enable().await.ok()?;
        let _ = std::fs::write(profile_dir.join(HELIX_CDP_PORT_FILE), port.to_string());
        let client = Arc::new(client);
        let mut guard = self.inner.lock().await;
        guard.cdp_port = Some(port);
        guard.target_id = target_id;
        guard.cdp = Some(client.clone());
        guard.state.is_open = true;
        guard.state.headless = headless;
        Self::push_log(&mut guard, "attach", &ws);
        Self::emit_state(&guard);
        Some(client)
    }

    async fn ensure_connected(&self, db: &Db) -> Result<Arc<CdpClient>, String> {
        {
            let mut guard = self.inner.lock().await;
            let child_exited = match guard.child.as_mut() {
                Some(child) => matches!(child.try_wait(), Ok(Some(_))),
                None => false,
            };
            if child_exited {
                guard.child = None;
                guard.cdp = None;
                guard.state.is_open = false;
            }
            if let Some(ref cdp) = guard.cdp {
                return Ok(cdp.clone());
            }
        }

        let cfg = load_browser_config(db).await;
        if !cfg.enabled {
            return Err("Browser integration is disabled in Settings → Browser".to_string());
        }

        // On desktop with a NativeBrowserDriver, route directly into the session's live WebView2
        {
            let mut guard = self.inner.lock().await;
            if let (Some(driver), Some(sid)) = (guard.native_driver.clone(), guard.session_id.clone()) {
                let client = Arc::new(CdpClient::from_native(driver, sid));
                guard.cdp = Some(client.clone());
                guard.state.is_open = true;
                guard.state.headless = false;
                Self::emit_state(&guard);
                return Ok(client);
            }
        }
        let exe = if !cfg.executable_path.trim().is_empty() {
            cfg.executable_path.trim().to_string()
        } else {
            detect_system_browser_executable().ok_or_else(|| {
                "No system Edge/Chrome/Chromium executable found. Configure one in Settings → Browser.".to_string()
            })?
        };

        let http = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        let profile_dir = persistent_browser_profile_dir();
        let _ = std::fs::create_dir_all(&profile_dir);

        // Re-attach to an already-running Helix browser sharing this profile if reachable
        for existing_port in read_saved_cdp_ports(&profile_dir) {
            if let Some(client) = self
                .try_attach_cdp_port(&http, existing_port, cfg.headless, &profile_dir)
                .await
            {
                return Ok(client);
            }
        }

        // Check if another browser process is already using Helix's persistent profile
        let existing_procs = find_profile_browser_processes(&profile_dir);
        if !existing_procs.is_empty() {
            for proc_info in &existing_procs {
                if let Some(port) = proc_info.cdp_port {
                    if let Some(client) = self
                        .try_attach_cdp_port(&http, port, proc_info.is_headless, &profile_dir)
                        .await
                    {
                        return Ok(client);
                    }
                }
            }
            if existing_procs.iter().any(|p| !p.is_headless && p.cdp_port.is_none()) {
                return Err(
                    "Helix's browser profile is currently open in another window (such as the Sign in window). Please close that browser window and try again.".to_string(),
                );
            }
            for proc_info in existing_procs {
                if proc_info.is_headless {
                    terminate_process_by_pid(proc_info.pid);
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        let mut spawned_child: Option<Child> = None;
        let mut ws_url: Option<String> = None;
        let mut connected_port: u16 = 0;

        for attempt in 0..2 {
            // Remove stale lock files so a dead browser process cannot block launching with CDP
            for lock_name in [
                "SingletonLock",
                "SingletonCookie",
                "SingletonSocket",
                "DevToolsActivePort",
                HELIX_CDP_PORT_FILE,
            ] {
                let _ = std::fs::remove_file(profile_dir.join(lock_name));
            }

            let port = {
                let listener = TcpListener::bind("127.0.0.1:0")
                    .map_err(|e| format!("Failed to allocate debugging port: {}", e))?;
                listener.local_addr().map_err(|e| e.to_string())?.port()
            };

            let mut cmd = Command::new(&exe);
            cmd.arg(format!("--remote-debugging-port={}", port))
                .arg("--remote-debugging-address=127.0.0.1")
                .arg("--remote-allow-origins=*")
                .arg(format!("--user-data-dir={}", profile_dir.to_string_lossy()))
                .arg("--no-first-run")
                .arg("--no-default-browser-check")
                .arg("--disable-extensions")
                .arg("--disable-background-networking")
                .arg("about:blank")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            if cfg.headless {
                cmd.arg("--headless=new");
            }
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Failed to launch browser '{}': {}", exe, e))?;

            let list_url = format!("http://127.0.0.1:{}/json/list", port);
            let new_url = format!("http://127.0.0.1:{}/json/new?about:blank", port);
            let mut found_ws: Option<String> = None;
            let mut exited_profile_in_use = false;

            for _ in 0..60 {
                if let Ok(Some(status)) = child.try_wait() {
                    if is_profile_in_use_exit_code(status.code()) {
                        exited_profile_in_use = true;
                        break;
                    }
                    return Err(format!(
                        "Browser '{}' exited early with status {} before opening CDP endpoint",
                        exe, status
                    ));
                }
                if let Ok(resp) = http.get(&list_url).send().await {
                    if let Ok(targets) = resp.json::<Vec<Value>>().await {
                        if let Some(ws) = targets
                            .iter()
                            .find(|t| t.get("type").and_then(|v| v.as_str()) == Some("page"))
                            .or_else(|| targets.first())
                            .and_then(|t| t.get("webSocketDebuggerUrl"))
                            .and_then(|v| v.as_str())
                        {
                            found_ws = Some(ws.to_string());
                            break;
                        }
                        // Cold start with no page targets yet: request a new tab
                        if targets.is_empty() {
                            if let Ok(new_resp) = http.put(&new_url).send().await {
                                if let Ok(target) = new_resp.json::<Value>().await {
                                    if let Some(ws) = target
                                        .get("webSocketDebuggerUrl")
                                        .and_then(|v| v.as_str())
                                    {
                                        found_ws = Some(ws.to_string());
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }

            if exited_profile_in_use {
                if attempt == 0 {
                    let procs = find_profile_browser_processes(&profile_dir);
                    for proc_info in &procs {
                        if let Some(p) = proc_info.cdp_port {
                            if let Some(client) = self
                                .try_attach_cdp_port(&http, p, proc_info.is_headless, &profile_dir)
                                .await
                            {
                                return Ok(client);
                            }
                        }
                    }
                    if procs.iter().any(|p| !p.is_headless && p.cdp_port.is_none()) {
                        return Err(
                            "Helix's browser profile is currently open in another window (such as the Sign in window). Please close that browser window and try again.".to_string(),
                        );
                    }
                    for proc_info in procs {
                        if proc_info.is_headless {
                            terminate_process_by_pid(proc_info.pid);
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    continue;
                }
                return Err(
                    "Browser profile is already in use by another Chrome/Edge window (exit code 21). Please close any open Helix browser / Sign in window and try again.".to_string(),
                );
            }

            if let Some(ws) = found_ws {
                ws_url = Some(ws);
                connected_port = port;
                spawned_child = Some(child);
                break;
            } else {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "Timed out waiting for browser CDP debugging endpoint on port {}",
                    port
                ));
            }
        }

        let ws = ws_url.ok_or_else(|| "Failed to connect to browser CDP endpoint".to_string())?;
        let child = spawned_child.ok_or_else(|| "Browser process missing".to_string())?;
        let client = Arc::new(CdpClient::connect(&ws).await?);
        client.enable().await?;
        let _ = std::fs::write(
            profile_dir.join(HELIX_CDP_PORT_FILE),
            connected_port.to_string(),
        );

        let mut guard = self.inner.lock().await;
        guard.child = Some(child);
        guard.cdp = Some(client.clone());
        guard.state.is_open = true;
        guard.state.headless = cfg.headless;
        Self::push_log(&mut guard, "launch", &exe);
        Self::emit_state(&guard);
        Ok(client)
    }

    pub async fn open_url(&self, db: &Db, url: &str) -> Result<Value, String> {
        self.open_url_with_visibility(db, url, false).await
    }

    pub async fn open_url_with_visibility(
        &self,
        db: &Db,
        url: &str,
        visible: bool,
    ) -> Result<Value, String> {
        let cfg = load_browser_config(db).await;
        let target_url = normalize_browser_url(url);
        is_url_allowed(&target_url, &cfg.allowed_domains)?;
        let cdp = self.ensure_connected(db).await?;
        if let Err(err) = cdp.navigate_with_visibility(&target_url, visible).await {
            let mut guard = self.inner.lock().await;
            guard.cdp = None;
            if let Some(mut child) = guard.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
            guard.state.is_open = false;
            guard.state.visible = false;
            return Err(err);
        }
        cdp.wait_for_document_ready(&target_url, Duration::from_secs(3))
            .await;
        {
            let mut guard = self.inner.lock().await;
            guard.state.cursor = None;
            guard.state.visible = visible;
        }
        self.refresh_snapshot_and_screenshot(&cdp, "open", &target_url)
            .await
    }

    pub async fn snapshot(&self, db: &Db) -> Result<Value, String> {
        let cdp = self.ensure_connected(db).await?;
        self.refresh_snapshot_and_screenshot(&cdp, "snapshot", "DOM snapshot")
            .await
    }

    pub async fn click(&self, db: &Db, target: &str) -> Result<Value, String> {
        let cdp = self.ensure_connected(db).await?;
        let selector = self.resolve_selector(target).await;
        let res = cdp.click_selector(&selector).await?;
        self.store_cursor_from_value(&res).await;
        if res.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            // Brief settle so SPA route/DOM transitions (e.g. Gmail opening a thread)
            // are reflected in the post-click snapshot and URL.
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let snap = self
            .refresh_snapshot_and_screenshot(&cdp, "click", target)
            .await?;
        Ok(serde_json::json!({ "click": res, "state": snap }))
    }

    pub async fn click_at(
        &self,
        db: &Db,
        x_ratio: f64,
        y_ratio: f64,
    ) -> Result<BrowserState, String> {
        let cdp = self.ensure_connected(db).await?;
        let res = cdp.click_at_ratio(x_ratio, y_ratio).await?;
        self.store_cursor_from_value(&res).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        let _ = self
            .refresh_snapshot_and_screenshot(
                &cdp,
                "click",
                &format!("({:.0}%, {:.0}%)", x_ratio * 100.0, y_ratio * 100.0),
            )
            .await?;
        Ok(self.get_state().await)
    }

    pub async fn send_key(
        &self,
        db: &Db,
        key: &str,
        text: Option<&str>,
    ) -> Result<BrowserState, String> {
        let cdp = self.ensure_connected(db).await?;
        cdp.send_key(key, text).await?;
        tokio::time::sleep(Duration::from_millis(30)).await;
        let shot = cdp.capture_screenshot().await.ok();
        let mut guard = self.inner.lock().await;
        if let Some(s) = shot {
            guard.state.screenshot_base64 = Some(s);
        }
        Self::push_log(&mut guard, "key", text.unwrap_or(key));
        Self::emit_state(&guard);
        Ok(guard.state.clone())
    }

    pub async fn type_text(
        &self,
        db: &Db,
        target: &str,
        text: &str,
        submit: bool,
    ) -> Result<Value, String> {
        let cdp = self.ensure_connected(db).await?;
        let selector = self.resolve_selector(target).await;
        let res = cdp.type_selector(&selector, text, submit).await?;
        self.store_cursor_from_value(&res).await;
        let snap = self
            .refresh_snapshot_and_screenshot(&cdp, "type", target)
            .await?;
        Ok(serde_json::json!({ "type": res, "state": snap }))
    }

    pub async fn upload_files(
        &self,
        db: &Db,
        target: &str,
        files: Vec<String>,
    ) -> Result<Value, String> {
        if files.is_empty() {
            return Err("No files specified for upload".to_string());
        }
        for f in &files {
            if !std::path::Path::new(f).is_file() {
                return Err(format!("Upload file not found: {}", f));
            }
        }
        let cdp = self.ensure_connected(db).await?;
        let selector = self.resolve_selector(target).await;
        let res = cdp.set_file_input_files(&selector, &files).await?;
        self.store_cursor_from_value(&res).await;
        let snap = self
            .refresh_snapshot_and_screenshot(&cdp, "upload", target)
            .await?;
        Ok(serde_json::json!({ "upload": res, "state": snap }))
    }

    async fn store_cursor_from_value(&self, val: &Value) {
        if let Some(c) = val.get("cursor") {
            if let Ok(cursor) = serde_json::from_value::<BrowserCursor>(c.clone()) {
                let mut guard = self.inner.lock().await;
                guard.state.cursor = Some(cursor);
            }
        }
    }

    pub async fn scroll(
        &self,
        db: &Db,
        direction: &str,
        amount: i64,
    ) -> Result<Value, String> {
        let cdp = self.ensure_connected(db).await?;
        let pos = cdp.scroll(direction, amount).await?;
        let shot = cdp.capture_screenshot().await.ok();
        let mut guard = self.inner.lock().await;
        if let Some(s) = shot {
            guard.state.screenshot_base64 = Some(s);
        }
        Self::push_log(&mut guard, "scroll", &format!("{} {}", direction, amount));
        Self::emit_state(&guard);
        Ok(pos)
    }

    pub async fn screenshot(&self, db: &Db) -> Result<String, String> {
        let cdp = self.ensure_connected(db).await?;
        let shot = cdp.capture_screenshot().await?;
        let mut guard = self.inner.lock().await;
        guard.state.screenshot_base64 = Some(shot.clone());
        Self::push_log(&mut guard, "screenshot", "Captured viewport PNG");
        Self::emit_state(&guard);
        Ok(shot)
    }

    pub async fn back(&self, db: &Db) -> Result<BrowserState, String> {
        let cdp = self.ensure_connected(db).await?;
        let _ = cdp.go_back().await?;
        tokio::time::sleep(Duration::from_millis(150)).await;
        let _ = self
            .refresh_snapshot_and_screenshot(&cdp, "back", "History back")
            .await?;
        Ok(self.get_state().await)
    }

    pub async fn forward(&self, db: &Db) -> Result<BrowserState, String> {
        let cdp = self.ensure_connected(db).await?;
        let _ = cdp.go_forward().await?;
        tokio::time::sleep(Duration::from_millis(150)).await;
        let _ = self
            .refresh_snapshot_and_screenshot(&cdp, "forward", "History forward")
            .await?;
        Ok(self.get_state().await)
    }

    pub async fn reload(&self, db: &Db) -> Result<BrowserState, String> {
        let cdp = self.ensure_connected(db).await?;
        cdp.reload().await?;
        tokio::time::sleep(Duration::from_millis(200)).await;
        let _ = self
            .refresh_snapshot_and_screenshot(&cdp, "reload", "Reloaded page")
            .await?;
        Ok(self.get_state().await)
    }

    pub async fn wait(&self, db: &Db, ms: u64) -> Result<(), String> {
        let _ = self.ensure_connected(db).await?;
        tokio::time::sleep(Duration::from_millis(ms.min(10_000))).await;
        Ok(())
    }

    pub async fn eval(&self, db: &Db, script: &str) -> Result<Value, String> {
        let cdp = self.ensure_connected(db).await?;
        let val = cdp.evaluate(script).await?;
        let mut guard = self.inner.lock().await;
        Self::push_log(&mut guard, "eval", "Executed JavaScript");
        Self::emit_state(&guard);
        Ok(val)
    }

    pub async fn pick_element(&self, db: &Db) -> Result<Value, String> {
        let cdp = self.ensure_connected(db).await?;
        let mut val = cdp.pick_element().await?;
        if val.get("picked").and_then(|v| v.as_bool()) == Some(true) {
            if let Some(rect) = val.get("rect") {
                let x = rect.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let y = rect.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let w = rect.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let h = rect.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
                if w > 0.0 && h > 0.0 {
                    if let Ok(shot) = cdp.capture_rect_screenshot(x, y, w, h).await {
                        if let Some(obj) = val.as_object_mut() {
                            obj.insert("screenshotBase64".to_string(), Value::String(shot));
                        }
                    }
                }
            }
            let mut guard = self.inner.lock().await;
            let sel = val.get("selector").and_then(|v| v.as_str()).unwrap_or("");
            Self::push_log(&mut guard, "inspect", sel);
            Self::emit_state(&guard);
        }
        Ok(val)
    }

    pub async fn close(&self) -> Result<(), String> {
        let (has_child, close_url, native_close) = {
            let mut guard = self.inner.lock().await;
            guard.cdp = None;
            let native_close = match (guard.native_driver.clone(), guard.session_id.clone()) {
                (Some(driver), Some(sid)) => Some((driver, sid)),
                _ => None,
            };
            let has_child = if let Some(mut child) = guard.child.take() {
                let _ = child.kill();
                let _ = child.wait();
                let _ = std::fs::remove_file(
                    persistent_browser_profile_dir().join(HELIX_CDP_PORT_FILE),
                );
                true
            } else {
                false
            };
            let close_url = if !has_child {
                match (guard.cdp_port, guard.target_id.take()) {
                    (Some(port), Some(tid)) => {
                        Some(format!("http://127.0.0.1:{}/json/close/{}", port, tid))
                    }
                    _ => None,
                }
            } else {
                guard.target_id = None;
                None
            };
            guard.cdp_port = None;
            guard.state.is_open = false;
            guard.state.visible = false;
            Self::push_log(&mut guard, "close", "Browser closed");
            Self::emit_state(&guard);
            (has_child, close_url, native_close)
        };
        let _ = has_child;
        if let Some((driver, sid)) = native_close {
            let _ = driver.close(sid).await;
        }
        if let Some(url) = close_url {
            let http = reqwest::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(1))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new());
            let _ = http.get(&url).send().await;
        }
        Ok(())
    }

    pub async fn open_manual_login(
        &self,
        db: &Db,
        url: Option<&str>,
    ) -> Result<String, String> {
        let cfg = load_browser_config(db).await;
        if !cfg.enabled {
            return Err("Browser integration is disabled in Settings → Browser".to_string());
        }
        let target = {
            let requested = url.map(str::trim).filter(|s| !s.is_empty());
            match requested {
                Some(u) => u.to_string(),
                None => {
                    let current = self.inner.lock().await.state.url.clone();
                    if current.trim().is_empty() {
                        "about:blank".to_string()
                    } else {
                        current
                    }
                }
            }
        };
        if target != "about:blank" {
            is_url_allowed(&target, &cfg.allowed_domains)?;
        }

        // If a NativeBrowserDriver is active for this session, open the URL right inside
        // the live Browser panel so the user signs in directly in the shared WebView2.
        let native_pair = {
            let guard = self.inner.lock().await;
            match (guard.native_driver.clone(), guard.session_id.clone()) {
                (Some(driver), Some(sid)) => Some((driver, sid)),
                _ => None,
            }
        };
        if let Some((driver, sid)) = native_pair {
            driver.ensure_open(sid, target.clone(), true).await?;
            {
                let mut guard = self.inner.lock().await;
                guard.state.is_open = true;
                guard.state.headless = false;
                guard.state.visible = true;
                if target != "about:blank" {
                    guard.state.url = target.clone();
                }
                Self::push_log(&mut guard, "manual-login", &target);
                Self::emit_state(&guard);
            }
            return Ok(format!(
                "Opened {} in the live Browser panel on the right. Please sign in directly in that panel and let me know when you're ready to continue.",
                target
            ));
        }

        self.close().await?;

        let exe = if !cfg.executable_path.trim().is_empty() {
            cfg.executable_path.trim().to_string()
        } else {
            detect_system_browser_executable().ok_or_else(|| {
                "No system Edge/Chrome/Chromium executable found. Configure one in Settings → Browser.".to_string()
            })?
        };

        let profile_dir = persistent_browser_profile_dir();
        let _ = std::fs::create_dir_all(&profile_dir);

        // Terminate any existing browser processes holding this profile so the visible
        // sign-in window owns the profile lock and writes cookies cleanly.
        let existing_procs = find_profile_browser_processes(&profile_dir);
        if !existing_procs.is_empty() {
            for proc_info in existing_procs {
                terminate_process_by_pid(proc_info.pid);
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }

        for lock_name in [
            "SingletonLock",
            "SingletonCookie",
            "SingletonSocket",
            "DevToolsActivePort",
            HELIX_CDP_PORT_FILE,
        ] {
            let _ = std::fs::remove_file(profile_dir.join(lock_name));
        }

        let port = {
            let listener = TcpListener::bind("127.0.0.1:0")
                .map_err(|e| format!("Failed to allocate debugging port: {}", e))?;
            listener.local_addr().map_err(|e| e.to_string())?.port()
        };

        let args = build_manual_login_args(port, &profile_dir, &target);
        let mut cmd = Command::new(&exe);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd.spawn()
            .map_err(|e| format!("Failed to launch browser '{}': {}", exe, e))?;
        let _ = std::fs::write(profile_dir.join(HELIX_CDP_PORT_FILE), port.to_string());

        {
            let mut guard = self.inner.lock().await;
            Self::push_log(&mut guard, "manual-login", &target);
            Self::emit_state(&guard);
        }

        Ok(format!(
            "Opened a real browser window at {} using Helix's persistent profile ({}). Complete your sign-in in that window, then either leave it open (Helix will reuse its live session and cookies directly) or close it and ask the agent to continue.",
            target,
            profile_dir.to_string_lossy()
        ))
    }

    async fn resolve_selector(&self, target: &str) -> String {
        let guard = self.inner.lock().await;
        guard
            .ref_map
            .get(target.trim())
            .cloned()
            .unwrap_or_else(|| target.to_string())
    }

    async fn refresh_snapshot_and_screenshot(
        &self,
        cdp: &CdpClient,
        action: &str,
        detail: &str,
    ) -> Result<Value, String> {
        let snap = cdp.snapshot_dom().await?;
        let shot = if cdp.is_native() {
            None
        } else {
            cdp.capture_screenshot().await.ok()
        };

        let url = snap
            .get("url")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let title = snap
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let elements: Vec<BrowserElementRef> = snap
            .get("elements")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();

        let mut guard = self.inner.lock().await;
        guard.ref_map.clear();
        for el in &elements {
            guard.ref_map.insert(el.ref_id.clone(), el.selector.clone());
        }
        guard.state.url = url;
        guard.state.title = title;
        guard.state.elements = elements;
        if let Some(s) = shot {
            guard.state.screenshot_base64 = Some(s);
        }
        Self::push_log(&mut guard, action, detail);
        Self::emit_state(&guard);
        Ok(snap)
    }

    fn push_log(guard: &mut BrowserInner, action: &str, detail: &str) {
        guard.state.logs.push(BrowserActionLog {
            timestamp: Utc::now().format("%H:%M:%S").to_string(),
            action: action.to_string(),
            detail: detail.to_string(),
        });
        if guard.state.logs.len() > 100 {
            let excess = guard.state.logs.len() - 100;
            guard.state.logs.drain(0..excess);
        }
    }

    fn emit_state(guard: &BrowserInner) {
        if let Some(ref sink) = guard.event_sink {
            if let Ok(payload) = serde_json::to_value(&guard.state) {
                sink.emit("browser-update", payload);
            }
        }
    }
}

#[derive(Default)]
pub struct BrowserManagerPool {
    default_manager: Arc<BrowserManager>,
    sessions: TokioMutex<HashMap<String, Arc<BrowserManager>>>,
    native_driver: TokioMutex<Option<Arc<dyn NativeBrowserDriver>>>,
    headless_only_sessions: TokioMutex<HashSet<String>>,
}

impl BrowserManagerPool {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn default_manager(&self) -> Arc<BrowserManager> {
        self.default_manager.clone()
    }

    pub async fn mark_headless_only(&self, session_id: &str) {
        let sid = session_id.trim();
        if !sid.is_empty() {
            self.headless_only_sessions
                .lock()
                .await
                .insert(sid.to_string());
        }
    }

    pub async fn has_session(&self, session_id: &str) -> bool {
        let sid = session_id.trim();
        if sid.is_empty() {
            return false;
        }
        self.sessions.lock().await.contains_key(sid)
    }

    pub async fn close_session(&self, session_id: &str) {
        let sid = session_id.trim();
        if sid.is_empty() {
            return;
        }
        self.headless_only_sessions.lock().await.remove(sid);
        let mgr = self.sessions.lock().await.remove(sid);
        if let Some(m) = mgr {
            let _ = m.close().await;
        }
    }

    pub async fn set_native_driver(&self, driver: Arc<dyn NativeBrowserDriver>) {
        {
            let mut guard = self.native_driver.lock().await;
            *guard = Some(driver.clone());
        }
        let headless_only = self.headless_only_sessions.lock().await.clone();
        let sessions = self.sessions.lock().await;
        for (sid, mgr) in sessions.iter() {
            if !headless_only.contains(sid) {
                mgr.set_native_driver(driver.clone()).await;
            }
        }
    }

    pub async fn for_session(&self, session_id: Option<&str>) -> Arc<BrowserManager> {
        let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return self.default_manager.clone();
        };
        let is_headless_only = self.headless_only_sessions.lock().await.contains(sid);
        let native_driver = if is_headless_only {
            None
        } else {
            self.native_driver.lock().await.clone()
        };
        let mut guard = self.sessions.lock().await;
        let mgr = guard
            .entry(sid.to_string())
            .or_insert_with(|| Arc::new(BrowserManager::for_session(sid.to_string())))
            .clone();
        drop(guard);
        if let Some(driver) = native_driver {
            mgr.set_native_driver(driver).await;
        }
        mgr
    }
}
