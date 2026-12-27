pub mod mcp;
pub mod screen;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::process::Command;
use tokio::sync::Mutex as TokioMutex;
use uuid::Uuid;

pub const DEFAULT_DESKTOP_IDLE_MINUTES: u64 = 30;
pub const DEFAULT_GC_INTERVAL: Duration = Duration::from_secs(300);

/// Host environment variables stripped when launching processes inside an
/// isolated `helix-space` virtual X11 display so GUI toolkits cannot leak onto
/// a host Wayland compositor or host Xauthority cookie.
pub const X11_ISOLATION_UNSET_VARS: &[&str] = &[
    "WAYLAND_DISPLAY",
    "WAYLAND_SOCKET",
    "XAUTHORITY",
];

/// Toolkit environment overrides forced inside an isolated `helix-space`
/// virtual X11 display (`DISPLAY=:N`).
pub const X11_ISOLATION_ENV_VARS: &[(&str, &str)] = &[
    ("XDG_SESSION_TYPE", "x11"),
    ("GDK_BACKEND", "x11"),
    ("QT_QPA_PLATFORM", "xcb"),
    ("SDL_VIDEODRIVER", "x11"),
    ("ELECTRON_OZONE_PLATFORM_HINT", "x11"),
    ("MOZ_ENABLE_WAYLAND", "0"),
    ("CLUTTER_BACKEND", "x11"),
];

/// Builds a sanitized environment map for running GUI processes inside an
/// isolated `helix-space` virtual X11 display.
///
/// - Strips `WAYLAND_DISPLAY`, `WAYLAND_SOCKET`, and host `XAUTHORITY`.
/// - Preserves `XAUTHORITY` only if `space_xauthority` is explicitly provided.
/// - Forces X11 toolkit backends (`XDG_SESSION_TYPE`, `GDK_BACKEND`,
///   `QT_QPA_PLATFORM`, `SDL_VIDEODRIVER`, `ELECTRON_OZONE_PLATFORM_HINT`,
///   `MOZ_ENABLE_WAYLAND`, `CLUTTER_BACKEND`).
/// - Sets `DISPLAY` when `display` is provided.
pub fn build_isolated_x11_env<I, K, V>(
    base_env: I,
    display: Option<&str>,
    space_xauthority: Option<&str>,
) -> HashMap<String, String>
where
    I: IntoIterator<Item = (K, V)>,
    K: Into<String>,
    V: Into<String>,
{
    let mut env: HashMap<String, String> = base_env
        .into_iter()
        .map(|(k, v)| (k.into(), v.into()))
        .collect();

    for key in X11_ISOLATION_UNSET_VARS {
        env.remove(*key);
    }

    if let Some(xauth) = space_xauthority.map(str::trim).filter(|s| !s.is_empty()) {
        env.insert("XAUTHORITY".to_string(), xauth.to_string());
    }

    for (key, val) in X11_ISOLATION_ENV_VARS {
        env.insert((*key).to_string(), (*val).to_string());
    }

    if let Some(disp) = display.map(str::trim).filter(|s| !s.is_empty()) {
        env.insert("DISPLAY".to_string(), disp.to_string());
    }

    env
}

/// Applies the isolated X11 environment sanitization directly to a
/// `tokio::process::Command` before spawning `helix-space` or a GUI process.
pub fn apply_isolated_x11_env_to_command(
    cmd: &mut Command,
    display: Option<&str>,
    space_xauthority: Option<&str>,
) {
    for key in X11_ISOLATION_UNSET_VARS {
        cmd.env_remove(key);
    }

    let resolved_xauth = space_xauthority
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            std::env::var("HELIX_SPACE_XAUTHORITY")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        });
    if let Some(xauth) = resolved_xauth {
        cmd.env("XAUTHORITY", xauth);
    }

    for (key, val) in X11_ISOLATION_ENV_VARS {
        cmd.env(key, val);
    }

    if let Some(disp) = display.map(str::trim).filter(|s| !s.is_empty()) {
        cmd.env("DISPLAY", disp);
    }
}

fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

/// Builds the POSIX `sh -c` launch snippet used by `desktop_launch_app` so the
/// detached application always runs with sanitized X11-only env vars targeting
/// `display`, even on Wayland hosts or older `helix-space` installations.
pub fn build_launch_app_shell_script(display: &str) -> String {
    let mut parts = vec![
        "unset WAYLAND_DISPLAY WAYLAND_SOCKET".to_string(),
        r#"if [ -n "${HELIX_SPACE_XAUTHORITY:-}" ]; then export XAUTHORITY="$HELIX_SPACE_XAUTHORITY"; else unset XAUTHORITY; fi"#.to_string(),
    ];
    let trimmed_disp = display.trim();
    if !trimmed_disp.is_empty() {
        parts.push(format!("export DISPLAY={}", shell_single_quote(trimmed_disp)));
    }
    for (key, val) in X11_ISOLATION_ENV_VARS {
        parts.push(format!("export {}={}", key, val));
    }
    parts.push(r#"nohup "$@" >/dev/null 2>&1 </dev/null & echo $!"#.to_string());
    parts.join("; ")
}

/// Shared status payload returned by `/api/sessions/{id}/screen`, `/api/rpc/screen_*`,
/// and Tauri `screen_*` commands.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScreenStatus {
    pub available: bool,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ws_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worker_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// WebSocket connection info returned by `screen_get_ws_url`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScreenWsConnectionInfo {
    pub ws_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocols: Option<Vec<String>>,
    pub status: ScreenStatus,
}

/// Metadata emitted by `helix-space create` and `helix-space list --json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSpaceInfo {
    pub session_id: String,
    pub display: String,
    #[serde(default)]
    pub resolution: Option<String>,
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub vnc_port: Option<u16>,
    #[serde(default)]
    pub novnc_port: Option<u16>,
    #[serde(default)]
    pub novnc_url: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub last_used_epoch: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWindowInfo {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatusReport {
    pub available: bool,
    pub active: bool,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vnc_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub novnc_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub novnc_url: Option<String>,
    pub windows: Vec<DesktopWindowInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setup_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopScreenshotResult {
    pub session_id: String,
    pub display: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    pub format: String,
    pub mime_type: String,
    pub bytes: usize,
    pub path: String,
    pub base64: String,
}

#[derive(Debug, Clone)]
pub struct ExecOutput {
    pub status_code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Returns an informative setup hint when `helix-space` is unavailable on the host.
pub fn setup_hint_message() -> String {
    if cfg!(target_os = "linux") {
        "Virtual desktop displays require `helix-space` (TigerVNC/Xvfb + Openbox + websockify + xdotool) installed on this Linux host. Run `scripts/helix-worker-setup.sh` (or install `/usr/local/bin/helix-space`) and restart Helix.".to_string()
    } else {
        "Virtual desktop displays (`helix-space`) are supported on Linux hosts and remote Linux Helix Workers. Connect this session to a Linux worker node with `helix-space` installed to use `helix-desktop` and the embedded Screen panel.".to_string()
    }
}

/// Sanitizes an arbitrary Helix session ID into a valid `helix-space` session ID
/// matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`.
pub fn sanitize_space_session_id(session_id: &str) -> String {
    let trimmed = session_id.trim();
    if trimmed.is_empty() {
        return "default".to_string();
    }

    let is_already_valid = trimmed.len() <= 64
        && trimmed
            .bytes()
            .next()
            .map(|b| b.is_ascii_alphanumeric())
            .unwrap_or(false)
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));

    if is_already_valid {
        return trimmed.to_string();
    }

    let mut sanitized: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();

    if !sanitized
        .bytes()
        .next()
        .map(|b| b.is_ascii_alphanumeric())
        .unwrap_or(false)
    {
        sanitized = format!("s-{}", sanitized);
    }

    if sanitized.len() > 64 {
        let mut hasher = Sha256::new();
        hasher.update(trimmed.as_bytes());
        let digest = hex::encode(hasher.finalize());
        let short_hash = &digest[..16];
        let prefix: String = sanitized.chars().take(47).collect();
        format!("{}-{}", prefix, short_hash)
    } else {
        sanitized
    }
}

/// Validates a resolution string of the form `<W>x<H>` (e.g. `1440x900`).
pub fn validate_resolution(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let Some((w_str, h_str)) = trimmed.split_once('x').or_else(|| trimmed.split_once('X')) else {
        return Err(format!(
            "Invalid resolution '{}': expected format <width>x<height> (e.g. 1440x900)",
            raw
        ));
    };
    let w: u32 = w_str
        .parse()
        .map_err(|_| format!("Invalid resolution width in '{}'", raw))?;
    let h: u32 = h_str
        .parse()
        .map_err(|_| format!("Invalid resolution height in '{}'", raw))?;
    if !(320..=7680).contains(&w) || !(240..=4320).contains(&h) {
        return Err(format!(
            "Resolution '{}x{}' out of supported range (320x240..=7680x4320)",
            w, h
        ));
    }
    Ok(format!("{}x{}", w, h))
}

/// Normalizes a human-friendly key combination (e.g. `Enter`, `ctrl+c`, `Alt+Tab`,
/// `Cmd+Shift+P`) into an `xdotool key` keysym sequence.
pub fn normalize_key_combo(combo: &str) -> Result<String, String> {
    let trimmed = combo.trim();
    if trimmed.is_empty() {
        return Err("Key combo must not be empty".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!(
            "Invalid key combo '{}': must not contain whitespace or control characters",
            combo
        ));
    }

    let mut parts = Vec::new();
    for raw_part in trimmed.split('+') {
        let p = raw_part.trim();
        if p.is_empty() {
            return Err(format!("Invalid key combo '{}': empty key segment", combo));
        }
        let normalized = match p.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => "ctrl".to_string(),
            "alt" | "option" => "alt".to_string(),
            "shift" => "shift".to_string(),
            "super" | "meta" | "cmd" | "command" | "win" => "Super_L".to_string(),
            "enter" | "return" => "Return".to_string(),
            "esc" | "escape" => "Escape".to_string(),
            "tab" => "Tab".to_string(),
            "space" => "space".to_string(),
            "backspace" => "BackSpace".to_string(),
            "delete" | "del" => "Delete".to_string(),
            "up" | "arrowup" => "Up".to_string(),
            "down" | "arrowdown" => "Down".to_string(),
            "left" | "arrowleft" => "Left".to_string(),
            "right" | "arrowright" => "Right".to_string(),
            "home" => "Home".to_string(),
            "end" => "End".to_string(),
            "pageup" | "pgup" => "Page_Up".to_string(),
            "pagedown" | "pgdn" => "Page_Down".to_string(),
            "insert" | "ins" => "Insert".to_string(),
            _ => p.to_string(),
        };
        parts.push(normalized);
    }

    Ok(parts.join("+"))
}

/// Parses `wmctrl -l` style output lines (`<win_id> <desktop> <host> <title...>`) into `DesktopWindowInfo`.
pub fn parse_wmctrl_output(raw: &str) -> Vec<DesktopWindowInfo> {
    let mut windows = Vec::new();
    for line in raw.lines() {
        let mut rest = line.trim();
        if rest.is_empty() {
            continue;
        }
        let take_token = |s: &mut &str| -> Option<String> {
            *s = s.trim_start();
            if s.is_empty() {
                return None;
            }
            match s.find(char::is_whitespace) {
                Some(idx) => {
                    let tok = &s[..idx];
                    *s = &s[idx..];
                    Some(tok.to_string())
                }
                None => {
                    let tok = *s;
                    *s = "";
                    Some(tok.to_string())
                }
            }
        };
        let Some(id) = take_token(&mut rest) else {
            continue;
        };
        let Some(_desktop) = take_token(&mut rest) else {
            continue;
        };
        let Some(_host) = take_token(&mut rest) else {
            continue;
        };
        let title = rest.trim().to_string();
        if !id.is_empty() {
            windows.push(DesktopWindowInfo { id, title });
        }
    }
    windows
}

/// Converts a scroll `deltaY` into `(x11_button, click_repeat_count)`.
/// Positive `deltaY` scrolls down (button 5); negative `deltaY` scrolls up (button 4).
pub fn scroll_delta_to_x11_clicks(delta_y: i32) -> Option<(u8, u32)> {
    if delta_y == 0 {
        return None;
    }
    let button = if delta_y > 0 { 5 } else { 4 };
    let mag = delta_y.unsigned_abs();
    let clicks = if mag <= 20 {
        mag
    } else {
        (mag / 100).clamp(1, 30)
    };
    Some((button, clicks.clamp(1, 30)))
}

/// Detects the `helix-space` binary path on the host.
pub fn detect_helix_space_binary() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("HELIX_SPACE_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_file() {
                return Some(p);
            }
        }
    }

    if !cfg!(target_os = "linux") {
        return None;
    }

    for candidate in ["/usr/local/bin/helix-space", "/usr/bin/helix-space"] {
        let p = PathBuf::from(candidate);
        if p.is_file() {
            return Some(p);
        }
    }

    if let Ok(path_env) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_env) {
            let candidate = dir.join("helix-space");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

#[async_trait::async_trait]
pub trait DesktopBackend: Send + Sync {
    fn is_available(&self) -> bool;
    fn unavailability_reason(&self) -> Option<String>;

    async fn create_space(
        &self,
        space_id: &str,
        resolution: Option<&str>,
    ) -> Result<DesktopSpaceInfo, String>;

    async fn list_spaces(&self) -> Result<Vec<DesktopSpaceInfo>, String>;

    async fn exec_in_space(
        &self,
        space_id: &str,
        command: &str,
        args: &[String],
    ) -> Result<ExecOutput, String>;

    async fn destroy_space(&self, space_id: &str) -> Result<(), String>;

    async fn gc_spaces(&self, idle_minutes: u64) -> Result<String, String>;
}

/// Production backend wrapping the `helix-space` CLI binary on Linux hosts.
#[derive(Debug, Clone, Default)]
pub struct HelixSpaceCliBackend {
    explicit_bin: Option<PathBuf>,
}

impl HelixSpaceCliBackend {
    pub fn new(explicit_bin: Option<PathBuf>) -> Self {
        Self { explicit_bin }
    }

    fn resolve_bin(&self) -> Option<PathBuf> {
        if let Some(ref p) = self.explicit_bin {
            if p.is_file() {
                return Some(p.clone());
            }
            return None;
        }
        detect_helix_space_binary()
    }
}

fn parse_json_object_from_stdout<T: serde::de::DeserializeOwned>(stdout: &str) -> Result<T, String> {
    let trimmed = stdout.trim();
    if let Ok(parsed) = serde_json::from_str::<T>(trimmed) {
        return Ok(parsed);
    }
    if let Some(start) = trimmed.find('{') {
        if let Some(end) = trimmed.rfind('}') {
            if end >= start {
                if let Ok(parsed) = serde_json::from_str::<T>(&trimmed[start..=end]) {
                    return Ok(parsed);
                }
            }
        }
    }
    Err(format!(
        "Failed to parse helix-space JSON output: {}",
        trimmed
    ))
}

#[async_trait::async_trait]
impl DesktopBackend for HelixSpaceCliBackend {
    fn is_available(&self) -> bool {
        self.resolve_bin().is_some()
    }

    fn unavailability_reason(&self) -> Option<String> {
        if self.is_available() {
            None
        } else {
            Some(setup_hint_message())
        }
    }

    async fn create_space(
        &self,
        space_id: &str,
        resolution: Option<&str>,
    ) -> Result<DesktopSpaceInfo, String> {
        let bin = self.resolve_bin().ok_or_else(setup_hint_message)?;
        let mut cmd = Command::new(&bin);
        apply_isolated_x11_env_to_command(&mut cmd, None, None);
        cmd.arg("create")
            .arg(space_id)
            .arg("--bind")
            .arg("127.0.0.1");
        if let Some(res) = resolution {
            let valid = validate_resolution(res)?;
            cmd.arg("--resolution").arg(valid);
        }
        cmd.stdin(Stdio::null());
        let output = cmd
            .output()
            .await
            .map_err(|e| format!("Failed to invoke helix-space create: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!(
                "helix-space create '{}' failed (exit {:?}): {}",
                space_id,
                output.status.code(),
                stderr
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        parse_json_object_from_stdout(&stdout)
    }

    async fn list_spaces(&self) -> Result<Vec<DesktopSpaceInfo>, String> {
        let bin = self.resolve_bin().ok_or_else(setup_hint_message)?;
        let output = Command::new(&bin)
            .args(["list", "--json"])
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("Failed to invoke helix-space list: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!(
                "helix-space list --json failed (exit {:?}): {}",
                output.status.code(),
                stderr
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let trimmed = stdout.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        serde_json::from_str::<Vec<DesktopSpaceInfo>>(trimmed)
            .map_err(|e| format!("Failed to parse helix-space list JSON: {} ({})", e, trimmed))
    }

    async fn exec_in_space(
        &self,
        space_id: &str,
        command: &str,
        args: &[String],
    ) -> Result<ExecOutput, String> {
        let bin = self.resolve_bin().ok_or_else(setup_hint_message)?;
        let mut cmd = Command::new(&bin);
        apply_isolated_x11_env_to_command(&mut cmd, None, None);
        let output = cmd
            .arg("exec")
            .arg(space_id)
            .arg("--")
            .arg(command)
            .args(args)
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("Failed to invoke helix-space exec: {}", e))?;
        Ok(ExecOutput {
            status_code: output.status.code().unwrap_or(-1),
            stdout: output.stdout,
            stderr: output.stderr,
        })
    }

    async fn destroy_space(&self, space_id: &str) -> Result<(), String> {
        let bin = self.resolve_bin().ok_or_else(setup_hint_message)?;
        let output = Command::new(&bin)
            .args(["destroy", space_id])
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("Failed to invoke helix-space destroy: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!(
                "helix-space destroy '{}' failed (exit {:?}): {}",
                space_id,
                output.status.code(),
                stderr
            ));
        }
        Ok(())
    }

    async fn gc_spaces(&self, idle_minutes: u64) -> Result<String, String> {
        let bin = self.resolve_bin().ok_or_else(setup_hint_message)?;
        let output = Command::new(&bin)
            .args(["gc", "--idle-minutes", &idle_minutes.to_string()])
            .stdin(Stdio::null())
            .output()
            .await
            .map_err(|e| format!("Failed to invoke helix-space gc: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!(
                "helix-space gc failed (exit {:?}): {}",
                output.status.code(),
                stderr
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    }
}

#[derive(Debug, Clone)]
struct TrackedSpace {
    info: DesktopSpaceInfo,
    last_used: Instant,
}

/// Per-session virtual display manager wrapping `helix-space`.
pub struct DesktopManager {
    backend: Arc<dyn DesktopBackend>,
    screenshot_dir: PathBuf,
    idle_timeout: Duration,
    gc_interval: Duration,
    spaces: TokioMutex<HashMap<String, TrackedSpace>>,
    session_locks: TokioMutex<HashMap<String, Arc<TokioMutex<()>>>>,
    last_gc_at: TokioMutex<Option<Instant>>,
}

impl Default for DesktopManager {
    fn default() -> Self {
        Self::new(
            Arc::new(HelixSpaceCliBackend::default()),
            std::env::temp_dir().join("helix-desktop-screenshots"),
        )
    }
}

impl DesktopManager {
    pub fn new(backend: Arc<dyn DesktopBackend>, screenshot_dir: PathBuf) -> Self {
        Self {
            backend,
            screenshot_dir,
            idle_timeout: Duration::from_secs(DEFAULT_DESKTOP_IDLE_MINUTES * 60),
            gc_interval: DEFAULT_GC_INTERVAL,
            spaces: TokioMutex::new(HashMap::new()),
            session_locks: TokioMutex::new(HashMap::new()),
            last_gc_at: TokioMutex::new(None),
        }
    }

    pub fn from_data_dir(data_dir: &Path) -> Self {
        Self::new(
            Arc::new(HelixSpaceCliBackend::default()),
            data_dir.join("desktop-screenshots"),
        )
    }

    pub fn with_idle_timeout(mut self, timeout: Duration) -> Self {
        self.idle_timeout = timeout;
        self
    }

    pub fn with_gc_interval(mut self, interval: Duration) -> Self {
        self.gc_interval = interval;
        self
    }

    pub fn screenshot_dir(&self) -> &Path {
        &self.screenshot_dir
    }

    pub fn is_available(&self) -> bool {
        self.backend.is_available()
    }

    pub fn unavailability_reason(&self) -> Option<String> {
        self.backend.unavailability_reason()
    }

    /// Returns `true` when `helix-desktop` should be registered as an internal MCP server
    /// for local ACP sessions: automatically enabled when `helix-space` is available, or
    /// when `HELIX_DESKTOP_MCP_ENABLED=1|true` is explicitly set.
    pub fn should_register_mcp(&self) -> bool {
        if self.is_available() {
            return true;
        }
        std::env::var("HELIX_DESKTOP_MCP_ENABLED")
            .ok()
            .map(|v| {
                let low = v.trim().to_ascii_lowercase();
                matches!(low.as_str(), "1" | "true" | "yes" | "on")
            })
            .unwrap_or(false)
    }

    async fn session_lock(&self, space_id: &str) -> Arc<TokioMutex<()>> {
        let mut map = self.session_locks.lock().await;
        map.entry(space_id.to_string())
            .or_insert_with(|| Arc::new(TokioMutex::new(())))
            .clone()
    }

    /// Looks up the active `DesktopSpaceInfo` for `session_id` without creating one.
    pub async fn get_active_space(&self, session_id: &str) -> Result<Option<DesktopSpaceInfo>, String> {
        if !self.is_available() {
            return Ok(None);
        }
        let space_id = sanitize_space_session_id(session_id);
        let list = self.backend.list_spaces().await?;
        let found = list.into_iter().find(|s| s.session_id == space_id);
        let mut cache = self.spaces.lock().await;
        if let Some(ref info) = found {
            cache
                .entry(space_id)
                .and_modify(|entry| entry.info = info.clone())
                .or_insert_with(|| TrackedSpace {
                    info: info.clone(),
                    last_used: Instant::now(),
                });
        } else {
            cache.remove(&space_id);
        }
        Ok(found)
    }

    /// Ensures a virtual display is running for `session_id`, lazily allocating it on
    /// first use and reusing it across subsequent calls.
    pub async fn ensure_space(
        &self,
        session_id: &str,
        resolution: Option<&str>,
    ) -> Result<DesktopSpaceInfo, String> {
        if !self.is_available() {
            return Err(self
                .unavailability_reason()
                .unwrap_or_else(setup_hint_message));
        }

        let space_id = sanitize_space_session_id(session_id);
        let lock = self.session_lock(&space_id).await;
        let _guard = lock.lock().await;

        if resolution.is_none() {
            let mut cache = self.spaces.lock().await;
            if let Some(tracked) = cache.get_mut(&space_id) {
                tracked.last_used = Instant::now();
                return Ok(tracked.info.clone());
            }
        }

        let info = self.backend.create_space(&space_id, resolution).await?;
        self.spaces.lock().await.insert(
            space_id,
            TrackedSpace {
                info: info.clone(),
                last_used: Instant::now(),
            },
        );
        Ok(info)
    }

    /// Returns the shared `ScreenStatus` contract for `/api/sessions/{id}/screen`.
    pub async fn get_screen_status(&self, session_id: &str) -> ScreenStatus {
        if !self.is_available() {
            return ScreenStatus {
                available: false,
                active: false,
                display: None,
                resolution: None,
                backend: None,
                ws_path: None,
                remote: Some(false),
                worker_name: None,
                reason: self.unavailability_reason().or_else(|| Some(setup_hint_message())),
            };
        }

        match self.get_active_space(session_id).await {
            Ok(Some(info)) => ScreenStatus {
                available: true,
                active: true,
                display: Some(info.display),
                resolution: info.resolution,
                backend: info.backend,
                ws_path: Some(format!("/api/sessions/{}/screen/ws", session_id)),
                remote: Some(false),
                worker_name: None,
                reason: None,
            },
            Ok(None) => ScreenStatus {
                available: true,
                active: false,
                display: None,
                resolution: None,
                backend: None,
                ws_path: Some(format!("/api/sessions/{}/screen/ws", session_id)),
                remote: Some(false),
                worker_name: None,
                reason: None,
            },
            Err(err) => ScreenStatus {
                available: true,
                active: false,
                display: None,
                resolution: None,
                backend: None,
                ws_path: None,
                remote: Some(false),
                worker_name: None,
                reason: Some(err),
            },
        }
    }

    pub async fn start_screen(
        &self,
        session_id: &str,
        resolution: Option<&str>,
    ) -> Result<ScreenStatus, String> {
        let info = self.ensure_space(session_id, resolution).await?;
        Ok(ScreenStatus {
            available: true,
            active: true,
            display: Some(info.display),
            resolution: info.resolution,
            backend: info.backend,
            ws_path: Some(format!("/api/sessions/{}/screen/ws", session_id)),
            remote: Some(false),
            worker_name: None,
            reason: None,
        })
    }

    pub async fn stop_screen(&self, session_id: &str) -> Result<ScreenStatus, String> {
        if !self.is_available() {
            return Ok(self.get_screen_status(session_id).await);
        }
        let space_id = sanitize_space_session_id(session_id);
        let lock = self.session_lock(&space_id).await;
        let _guard = lock.lock().await;
        self.spaces.lock().await.remove(&space_id);
        self.backend.destroy_space(&space_id).await?;
        Ok(ScreenStatus {
            available: true,
            active: false,
            display: None,
            resolution: None,
            backend: None,
            ws_path: Some(format!("/api/sessions/{}/screen/ws", session_id)),
            remote: Some(false),
            worker_name: None,
            reason: None,
        })
    }

    /// Best-effort teardown when a session is deleted, closed, or evicted.
    pub async fn destroy_session_if_active(&self, session_id: &str) {
        if !self.is_available() {
            return;
        }
        let space_id = sanitize_space_session_id(session_id);
        let was_tracked = self.spaces.lock().await.remove(&space_id).is_some();
        if was_tracked {
            let _ = self.backend.destroy_space(&space_id).await;
            return;
        }
        // Also check the backend list in case the display was created before a restart.
        if let Ok(list) = self.backend.list_spaces().await {
            if list.iter().any(|s| s.session_id == space_id) {
                let _ = self.backend.destroy_space(&space_id).await;
            }
        }
    }

    /// Best-effort teardown of all tracked displays on shutdown.
    pub async fn destroy_all_active(&self) -> usize {
        if !self.is_available() {
            return 0;
        }
        let space_ids: Vec<String> = {
            let mut cache = self.spaces.lock().await;
            cache.drain().map(|(k, _)| k).collect()
        };
        let count = space_ids.len();
        for sid in space_ids {
            let _ = self.backend.destroy_space(&sid).await;
        }
        count
    }

    /// Destroys tracked virtual displays that have been idle longer than `self.idle_timeout`
    /// and invokes `helix-space gc`.
    pub async fn gc_idle_spaces_at(&self, now: Instant) -> Result<usize, String> {
        if !self.is_available() {
            return Ok(0);
        }
        let expired: Vec<String> = {
            let mut cache = self.spaces.lock().await;
            let mut to_remove = Vec::new();
            for (sid, tracked) in cache.iter() {
                if now.saturating_duration_since(tracked.last_used) >= self.idle_timeout {
                    to_remove.push(sid.clone());
                }
            }
            for sid in &to_remove {
                cache.remove(sid);
            }
            to_remove
        };

        let mut destroyed = 0usize;
        for sid in expired {
            if self.backend.destroy_space(&sid).await.is_ok() {
                destroyed += 1;
            }
        }

        let idle_minutes = (self.idle_timeout.as_secs() / 60).max(1);
        let _ = self.backend.gc_spaces(idle_minutes).await;
        Ok(destroyed)
    }

    /// Runs idle GC at most once per `self.gc_interval` (called from `AcpSessionManager` idle reaper).
    pub async fn gc_idle_spaces_if_due(&self) -> usize {
        if !self.is_available() {
            return 0;
        }
        let now = Instant::now();
        {
            let mut last = self.last_gc_at.lock().await;
            if let Some(prev) = *last {
                if now.saturating_duration_since(prev) < self.gc_interval {
                    return 0;
                }
            }
            *last = Some(now);
        }
        self.gc_idle_spaces_at(now).await.unwrap_or(0)
    }

    /// `desktop_status` MCP tool implementation.
    pub async fn status(
        &self,
        session_id: &str,
        ensure_active: bool,
    ) -> Result<DesktopStatusReport, String> {
        if !self.is_available() {
            let hint = self
                .unavailability_reason()
                .unwrap_or_else(setup_hint_message);
            return Ok(DesktopStatusReport {
                available: false,
                active: false,
                session_id: session_id.to_string(),
                display: None,
                resolution: None,
                backend: None,
                vnc_port: None,
                novnc_port: None,
                novnc_url: None,
                windows: Vec::new(),
                reason: Some(hint.clone()),
                setup_hint: Some(hint),
            });
        }

        let space = if ensure_active {
            Some(self.ensure_space(session_id, None).await?)
        } else {
            self.get_active_space(session_id).await?
        };

        let Some(info) = space else {
            return Ok(DesktopStatusReport {
                available: true,
                active: false,
                session_id: session_id.to_string(),
                display: None,
                resolution: None,
                backend: None,
                vnc_port: None,
                novnc_port: None,
                novnc_url: None,
                windows: Vec::new(),
                reason: Some(
                    "No virtual display is active for this session yet. Call any desktop action tool or desktop_status with ensureActive=true to allocate one lazily.".to_string(),
                ),
                setup_hint: None,
            });
        };

        let space_id = sanitize_space_session_id(session_id);
        let windows = self.list_windows_in_space(&space_id).await;

        Ok(DesktopStatusReport {
            available: true,
            active: true,
            session_id: session_id.to_string(),
            display: Some(info.display),
            resolution: info.resolution,
            backend: info.backend,
            vnc_port: info.vnc_port,
            novnc_port: info.novnc_port,
            novnc_url: info.novnc_url,
            windows,
            reason: None,
            setup_hint: None,
        })
    }

    async fn list_windows_in_space(&self, space_id: &str) -> Vec<DesktopWindowInfo> {
        let script = r#"if command -v wmctrl >/dev/null 2>&1; then wmctrl -l 2>/dev/null || true; elif command -v xdotool >/dev/null 2>&1; then for w in $(xdotool search --onlyvisible --name "." 2>/dev/null); do printf "%s 0 host %s\n" "$w" "$(xdotool getwindowname "$w" 2>/dev/null)"; done; fi"#;
        let args = vec!["-c".to_string(), script.to_string()];
        match self.backend.exec_in_space(space_id, "sh", &args).await {
            Ok(out) if out.status_code == 0 => {
                let text = String::from_utf8_lossy(&out.stdout);
                parse_wmctrl_output(&text)
            }
            _ => Vec::new(),
        }
    }

    /// `desktop_screenshot` MCP tool implementation.
    pub async fn screenshot(
        &self,
        session_id: &str,
        format: Option<&str>,
        quality: Option<u8>,
    ) -> Result<DesktopScreenshotResult, String> {
        let info = self.ensure_space(session_id, None).await?;
        let space_id = sanitize_space_session_id(session_id);

        let (fmt, ext, mime) = match format
            .unwrap_or("png")
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "png" | "" => ("png", "png", "image/png"),
            "jpg" | "jpeg" => ("jpeg", "jpg", "image/jpeg"),
            other => {
                return Err(format!(
                    "Unsupported screenshot format '{}': expected 'png' or 'jpeg'",
                    other
                ))
            }
        };
        let q = quality.unwrap_or(85).clamp(1, 100);

        let capture_script = if fmt == "png" {
            format!(
                r#"set -e
OUT="$(mktemp /tmp/helix-shot-XXXXXX.{ext})"
trap 'rm -f "$OUT"' EXIT
if command -v scrot >/dev/null 2>&1; then
  rm -f "$OUT"
  scrot "$OUT"
elif command -v import >/dev/null 2>&1; then
  import -window root "png:$OUT"
elif command -v ffmpeg >/dev/null 2>&1; then
  ffmpeg -y -loglevel error -f x11grab -i "${{DISPLAY}}" -frames:v 1 "$OUT"
else
  echo "No screenshot utility found (install scrot, imagemagick import, or ffmpeg)" >&2
  exit 127
fi
cat "$OUT""#,
                ext = ext
            )
        } else {
            format!(
                r#"set -e
OUT="$(mktemp /tmp/helix-shot-XXXXXX.{ext})"
trap 'rm -f "$OUT"' EXIT
if command -v scrot >/dev/null 2>&1; then
  rm -f "$OUT"
  scrot -q {q} "$OUT"
elif command -v import >/dev/null 2>&1; then
  import -window root -quality {q} "jpeg:$OUT"
elif command -v ffmpeg >/dev/null 2>&1; then
  ffmpeg -y -loglevel error -f x11grab -i "${{DISPLAY}}" -frames:v 1 -q:v 3 "$OUT"
else
  echo "No screenshot utility found (install scrot, imagemagick import, or ffmpeg)" >&2
  exit 127
fi
cat "$OUT""#,
                ext = ext,
                q = q
            )
        };

        let out = self
            .backend
            .exec_in_space(&space_id, "sh", &["-c".to_string(), capture_script])
            .await?;

        if out.status_code != 0 || out.stdout.is_empty() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(format!(
                "Failed to capture desktop screenshot on {}: {}",
                info.display,
                if stderr.is_empty() {
                    format!("exit code {}", out.status_code)
                } else {
                    stderr
                }
            ));
        }

        let session_shot_dir = self.screenshot_dir.join(&space_id);
        std::fs::create_dir_all(&session_shot_dir).map_err(|e| {
            format!(
                "Failed to create screenshot directory '{}': {}",
                session_shot_dir.display(),
                e
            )
        })?;
        let filename = format!(
            "desktop-{}-{}.{}",
            Utc::now().format("%Y%m%dT%H%M%SZ"),
            &Uuid::new_v4().simple().to_string()[..8],
            ext
        );
        let saved_path = session_shot_dir.join(&filename);
        std::fs::write(&saved_path, &out.stdout).map_err(|e| {
            format!(
                "Failed to write screenshot artifact '{}': {}",
                saved_path.display(),
                e
            )
        })?;

        let b64 = base64::engine::general_purpose::STANDARD.encode(&out.stdout);
        Ok(DesktopScreenshotResult {
            session_id: session_id.to_string(),
            display: info.display,
            resolution: info.resolution,
            format: fmt.to_string(),
            mime_type: mime.to_string(),
            bytes: out.stdout.len(),
            path: saved_path.to_string_lossy().into_owned(),
            base64: b64,
        })
    }

    async fn run_xdotool(
        &self,
        session_id: &str,
        args: &[String],
    ) -> Result<DesktopSpaceInfo, String> {
        let info = self.ensure_space(session_id, None).await?;
        let space_id = sanitize_space_session_id(session_id);
        let out = self
            .backend
            .exec_in_space(&space_id, "xdotool", args)
            .await?;
        if out.status_code != 0 {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(format!(
                "xdotool failed on {} (exit {}): {}",
                info.display, out.status_code, stderr
            ));
        }
        Ok(info)
    }

    /// `desktop_click` MCP tool implementation.
    pub async fn click(
        &self,
        session_id: &str,
        x: i32,
        y: i32,
        button: Option<&str>,
        double: bool,
    ) -> Result<Value, String> {
        if x < 0 || y < 0 {
            return Err(format!("Coordinates must be non-negative (got {}, {})", x, y));
        }
        let (btn_name, btn_num) = match button
            .unwrap_or("left")
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "left" | "" => ("left", "1"),
            "middle" => ("middle", "2"),
            "right" => ("right", "3"),
            other => {
                return Err(format!(
                    "Invalid mouse button '{}': expected 'left', 'right', or 'middle'",
                    other
                ))
            }
        };

        let mut args = vec![
            "mousemove".to_string(),
            "--sync".to_string(),
            x.to_string(),
            y.to_string(),
            "click".to_string(),
        ];
        if double {
            args.push("--repeat".to_string());
            args.push("2".to_string());
        }
        args.push(btn_num.to_string());

        let info = self.run_xdotool(session_id, &args).await?;
        Ok(json!({
            "ok": true,
            "display": info.display,
            "action": if double { "double_click" } else { "click" },
            "x": x,
            "y": y,
            "button": btn_name,
            "double": double,
        }))
    }

    /// `desktop_move_mouse` MCP tool implementation.
    pub async fn move_mouse(&self, session_id: &str, x: i32, y: i32) -> Result<Value, String> {
        if x < 0 || y < 0 {
            return Err(format!("Coordinates must be non-negative (got {}, {})", x, y));
        }
        let args = vec![
            "mousemove".to_string(),
            "--sync".to_string(),
            x.to_string(),
            y.to_string(),
        ];
        let info = self.run_xdotool(session_id, &args).await?;
        Ok(json!({
            "ok": true,
            "display": info.display,
            "action": "move_mouse",
            "x": x,
            "y": y,
        }))
    }

    /// `desktop_type` MCP tool implementation.
    pub async fn type_text(
        &self,
        session_id: &str,
        text: &str,
        delay_ms: Option<u64>,
    ) -> Result<Value, String> {
        let delay = delay_ms.unwrap_or(12).min(500);
        let args = vec![
            "type".to_string(),
            "--delay".to_string(),
            delay.to_string(),
            "--clearmodifiers".to_string(),
            "--".to_string(),
            text.to_string(),
        ];
        let info = self.run_xdotool(session_id, &args).await?;
        Ok(json!({
            "ok": true,
            "display": info.display,
            "action": "type",
            "length": text.chars().count(),
            "delayMs": delay,
        }))
    }

    /// `desktop_key` MCP tool implementation.
    pub async fn press_key(&self, session_id: &str, combo: &str) -> Result<Value, String> {
        let normalized = normalize_key_combo(combo)?;
        let args = vec![
            "key".to_string(),
            "--clearmodifiers".to_string(),
            "--".to_string(),
            normalized.clone(),
        ];
        let info = self.run_xdotool(session_id, &args).await?;
        Ok(json!({
            "ok": true,
            "display": info.display,
            "action": "key",
            "combo": normalized,
        }))
    }

    /// `desktop_scroll` MCP tool implementation.
    pub async fn scroll(
        &self,
        session_id: &str,
        x: i32,
        y: i32,
        delta_y: i32,
    ) -> Result<Value, String> {
        if x < 0 || y < 0 {
            return Err(format!("Coordinates must be non-negative (got {}, {})", x, y));
        }
        let mut args = vec![
            "mousemove".to_string(),
            "--sync".to_string(),
            x.to_string(),
            y.to_string(),
        ];
        let clicks = if let Some((btn, count)) = scroll_delta_to_x11_clicks(delta_y) {
            args.push("click".to_string());
            args.push("--repeat".to_string());
            args.push(count.to_string());
            args.push(btn.to_string());
            count
        } else {
            0
        };
        let info = self.run_xdotool(session_id, &args).await?;
        Ok(json!({
            "ok": true,
            "display": info.display,
            "action": "scroll",
            "x": x,
            "y": y,
            "deltaY": delta_y,
            "clicks": clicks,
        }))
    }

    /// `desktop_launch_app` MCP tool implementation — launches an application detached inside `DISPLAY=:N`.
    pub async fn launch_app(
        &self,
        session_id: &str,
        command: &str,
        args: &[String],
    ) -> Result<Value, String> {
        let trimmed_cmd = command.trim();
        if trimmed_cmd.is_empty() {
            return Err("Missing 'command' to launch".to_string());
        }
        let info = self.ensure_space(session_id, None).await?;
        let space_id = sanitize_space_session_id(session_id);

        let mut sh_args = vec![
            "-c".to_string(),
            build_launch_app_shell_script(&info.display),
            "--".to_string(),
            trimmed_cmd.to_string(),
        ];
        sh_args.extend(args.iter().cloned());

        let out = self
            .backend
            .exec_in_space(&space_id, "sh", &sh_args)
            .await?;
        if out.status_code != 0 {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(format!(
                "Failed to launch '{}' on {} (exit {}): {}",
                trimmed_cmd, info.display, out.status_code, stderr
            ));
        }

        let pid: Option<u32> = String::from_utf8_lossy(&out.stdout)
            .trim()
            .lines()
            .last()
            .and_then(|line| line.trim().parse::<u32>().ok());

        Ok(json!({
            "ok": true,
            "display": info.display,
            "action": "launch_app",
            "command": trimmed_cmd,
            "args": args,
            "pid": pid,
        }))
    }
}
