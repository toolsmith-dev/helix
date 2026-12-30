use std::collections::HashSet;
use std::path::{Path, PathBuf};
#[cfg(not(windows))]
use std::sync::{OnceLock, RwLock};
use std::time::Duration;
#[cfg(not(windows))]
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tokio::process::Command;

#[cfg(not(windows))]
use crate::acp::transports::default_posix_search_dirs;
use crate::acp::transports::{
    default_windows_search_dirs, expand_windows_env_vars, resolve_command_in_dirs,
};
use crate::models::AgentConnection;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedAcpAgent {
    pub preset_id: String,
    pub label: String,
    pub command: String,
    pub args: Vec<String>,
    /// `"binary"`, `"app_bundle"`, or `"npx"`
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub already_configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BulkAgentSpec {
    pub name: String,
    #[serde(default = "default_stdio_transport")]
    pub transport: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// Canonical agent kind (discovery preset id) detected for this agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
}

fn default_stdio_transport() -> String {
    "stdio".to_string()
}

#[cfg(windows)]
const PLATFORM_EXTENSIONS: &[&str] = &[".exe", ".cmd", ".bat", ".com"];
#[cfg(not(windows))]
const PLATFORM_EXTENSIONS: &[&str] = &[];

/// Pure, cross-platform testable list of extra Windows tool directories commonly missed
/// by GUI apps or Windows services (including `%LOCALAPPDATA%\agy\bin` and
/// `%ProgramFiles%\Antigravity\bin`).
pub fn windows_extra_tool_dirs<F>(env_lookup: F) -> Vec<PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut push_unique = |p: PathBuf| {
        if p.as_os_str().is_empty() {
            return;
        }
        let key = p.to_string_lossy().to_ascii_lowercase();
        if seen.insert(key) {
            dirs.push(p);
        }
    };

    for d in default_windows_search_dirs(&env_lookup) {
        push_unique(d);
    }
    if let Some(appdata) = env_lookup("APPDATA").filter(|v| !v.trim().is_empty()) {
        let appdata = PathBuf::from(appdata);
        push_unique(appdata.join("pnpm"));
    }
    if let Some(local_app) = env_lookup("LOCALAPPDATA").filter(|v| !v.trim().is_empty()) {
        let local_app = PathBuf::from(local_app);
        push_unique(local_app.join("pnpm"));
        push_unique(local_app.join("Yarn").join("bin"));
        push_unique(local_app.join("Programs").join("hermes"));
        push_unique(local_app.join("Programs").join("Antigravity").join("bin"));
        push_unique(local_app.join("agy").join("bin"));
        push_unique(local_app.join("jcode").join("bin"));
        push_unique(local_app.join("fnm_multishells"));
    }
    if let Some(program_files) = env_lookup("ProgramFiles")
        .or_else(|| env_lookup("PROGRAMFILES"))
        .filter(|v| !v.trim().is_empty())
    {
        let program_files = PathBuf::from(program_files);
        push_unique(program_files.join("Antigravity").join("bin"));
    }
    if let Some(profile) = env_lookup("USERPROFILE").filter(|v| !v.trim().is_empty()) {
        let home = PathBuf::from(profile);
        push_unique(home.join(".antigravity").join("bin"));
    }

    dirs
}

/// Extra tool directories commonly missed by GUI apps, systemd units, or Windows services.
pub fn platform_extra_tool_dirs() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        windows_extra_tool_dirs(|key| std::env::var(key).ok())
    }

    #[cfg(not(windows))]
    {
        let mut dirs = Vec::new();
        let home = std::env::var_os("HOME").map(PathBuf::from);
        dirs.extend(default_posix_search_dirs(home.as_deref()));
        dirs.push(PathBuf::from("/home/linuxbrew/.linuxbrew/bin"));
        if let Some(h) = home {
            dirs.push(h.join(".pnpm"));
            dirs.push(h.join(".local").join("share").join("pnpm"));
            dirs.push(h.join(".yarn").join("bin"));
            dirs.push(h.join(".antigravity").join("bin"));
            dirs.push(h.join(".jcode").join("bin"));
        }
        dirs
    }
}

/// Pure, cross-platform testable parser that merges Windows User (`HKCU\Environment`) and
/// Machine (`HKLM\...\Environment`) registry `Path` strings, expanding `%ENVVAR%` tokens
/// and deduplicating entries case-insensitively.
pub fn parse_and_expand_registry_paths<F>(
    user_path: Option<&str>,
    machine_path: Option<&str>,
    env_lookup: F,
) -> Vec<PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    for raw in [user_path, machine_path].into_iter().flatten() {
        for segment in raw.split(';') {
            let trimmed = segment.trim().trim_matches('"').trim();
            if trimmed.is_empty() {
                continue;
            }
            let expanded = expand_windows_env_vars(trimmed, &env_lookup);
            let cleaned = expanded.trim().trim_matches('"').trim();
            if cleaned.is_empty() {
                continue;
            }
            let key = cleaned.to_ascii_lowercase();
            if seen.insert(key) {
                dirs.push(PathBuf::from(cleaned));
            }
        }
    }

    dirs
}

#[cfg(windows)]
mod win_reg_path {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    type HKEY = *mut std::ffi::c_void;
    const HKEY_CURRENT_USER: HKEY = 0x8000_0001usize as HKEY;
    const HKEY_LOCAL_MACHINE: HKEY = 0x8000_0002usize as HKEY;
    const KEY_READ: u32 = 0x0002_0019;
    const REG_SZ: u32 = 1;
    const REG_EXPAND_SZ: u32 = 2;
    const ERROR_SUCCESS: i32 = 0;

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn RegOpenKeyExW(
            h_key: HKEY,
            lp_sub_key: *const u16,
            ul_options: u32,
            sam_desired: u32,
            phk_result: *mut HKEY,
        ) -> i32;
        fn RegQueryValueExW(
            h_key: HKEY,
            lp_value_name: *const u16,
            lp_reserved: *mut u32,
            lp_type: *mut u32,
            lp_data: *mut u8,
            lpcb_data: *mut u32,
        ) -> i32;
        fn RegCloseKey(h_key: HKEY) -> i32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn read_reg_string(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
        let subkey_w = to_wide(subkey);
        let value_w = to_wide(value_name);
        let mut hkey: HKEY = std::ptr::null_mut();

        unsafe {
            if RegOpenKeyExW(root, subkey_w.as_ptr(), 0, KEY_READ, &mut hkey) != ERROR_SUCCESS {
                return None;
            }
            let mut value_type: u32 = 0;
            let mut byte_len: u32 = 0;
            let status = RegQueryValueExW(
                hkey,
                value_w.as_ptr(),
                std::ptr::null_mut(),
                &mut value_type,
                std::ptr::null_mut(),
                &mut byte_len,
            );
            if status != ERROR_SUCCESS
                || byte_len == 0
                || (value_type != REG_SZ && value_type != REG_EXPAND_SZ)
            {
                RegCloseKey(hkey);
                return None;
            }

            let mut buf = vec![0u8; byte_len as usize];
            let status2 = RegQueryValueExW(
                hkey,
                value_w.as_ptr(),
                std::ptr::null_mut(),
                &mut value_type,
                buf.as_mut_ptr(),
                &mut byte_len,
            );
            RegCloseKey(hkey);
            if status2 != ERROR_SUCCESS {
                return None;
            }

            let u16_len = (byte_len as usize) / 2;
            let mut wide = Vec::with_capacity(u16_len);
            for chunk in buf[..u16_len * 2].chunks_exact(2) {
                wide.push(u16::from_le_bytes([chunk[0], chunk[1]]));
            }
            while wide.last() == Some(&0) {
                wide.pop();
            }
            Some(OsString::from_wide(&wide).to_string_lossy().to_string())
        }
    }

    pub fn read_windows_registry_paths() -> (Option<String>, Option<String>) {
        let user = read_reg_string(HKEY_CURRENT_USER, "Environment", "Path");
        let machine = read_reg_string(
            HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
            "Path",
        );
        (user, machine)
    }
}

#[cfg(not(windows))]
fn shell_path_cache() -> &'static RwLock<Option<(Instant, Vec<PathBuf>)>> {
    static CACHED: OnceLock<RwLock<Option<(Instant, Vec<PathBuf>)>>> = OnceLock::new();
    CACHED.get_or_init(|| RwLock::new(None))
}

/// Clear any cached shell PATH probe results (e.g. right after installing Node.js).
pub fn invalidate_shell_path_cache() {
    #[cfg(not(windows))]
    {
        if let Ok(mut guard) = shell_path_cache().write() {
            *guard = None;
        }
    }
}

/// Probe the user's OS registry / login shell PATH so GUI apps and headless services see
/// tools installed in user profiles or installed while Helix is already running.
fn probe_shell_path_dirs() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let (user_path, machine_path) = win_reg_path::read_windows_registry_paths();
        let env_snapshot: Vec<(String, String)> = std::env::vars().collect();
        parse_and_expand_registry_paths(
            user_path.as_deref(),
            machine_path.as_deref(),
            |name| {
                env_snapshot
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case(name))
                    .map(|(_, v)| v.clone())
            },
        )
    }

    #[cfg(not(windows))]
    {
        const CACHE_TTL: Duration = Duration::from_secs(15);
        if let Ok(guard) = shell_path_cache().read() {
            if let Some((captured_at, ref dirs)) = *guard {
                if captured_at.elapsed() < CACHE_TTL {
                    return dirs.clone();
                }
            }
        }

        let shell = std::env::var("SHELL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") {
                    "/bin/zsh".to_string()
                } else {
                    "/bin/bash".to_string()
                }
            });
        let start_marker = "__HELIX_PATH_START__";
        let end_marker = "__HELIX_PATH_END__";
        let script = format!(
            "printf '%s\\n%s\\n%s\\n' '{}' \"$PATH\" '{}'",
            start_marker, end_marker
        );
        let mut cmd = std::process::Command::new(&shell);
        cmd.args(["-lc", &script])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let probed = if let Ok(out) = cmd.output() {
            if out.status.success() {
                let raw = String::from_utf8_lossy(&out.stdout);
                if let Some(after_start) = raw.split(start_marker).nth(1) {
                    if let Some(val) = after_start.split(end_marker).next() {
                        let trimmed = val.trim();
                        if !trimmed.is_empty() {
                            std::env::split_paths(trimmed)
                                .filter(|p| !p.as_os_str().is_empty())
                                .collect()
                        } else {
                            Vec::new()
                        }
                    } else {
                        Vec::new()
                    }
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        if let Ok(mut guard) = shell_path_cache().write() {
            *guard = Some((Instant::now(), probed.clone()));
        }
        probed
    }
}

/// Build the full deduplicated list of directories to search for CLI executables.
pub fn enriched_search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut push_unique = |p: PathBuf| {
        if p.as_os_str().is_empty() {
            return;
        }
        #[cfg(windows)]
        let key = p.to_string_lossy().to_ascii_lowercase();
        #[cfg(not(windows))]
        let key = p.to_string_lossy().to_string();
        if seen.insert(key) {
            dirs.push(p);
        }
    };

    if let Some(path_var) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&path_var) {
            push_unique(d);
        }
    }
    for d in probe_shell_path_dirs() {
        push_unique(d);
    }
    for d in platform_extra_tool_dirs() {
        push_unique(d);
    }

    dirs
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .map(|m| m.is_file() && (m.permissions().mode() & 0o111 != 0))
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn is_executable_file(path: &Path) -> bool {
    path.is_file()
}

/// Pure, testable executable resolution against explicit directories and extensions.
pub fn resolve_executable_in_dirs(
    command: &str,
    search_dirs: &[PathBuf],
    extensions: &[&str],
) -> Option<PathBuf> {
    let candidate = resolve_command_in_dirs(command, search_dirs, extensions)?;
    if is_executable_file(&candidate) {
        Some(candidate)
    } else {
        None
    }
}

/// Windows fallback using `where.exe` for shims or App Execution Aliases that
/// might live in directories not enumerated by standard PATH scans.
#[cfg(windows)]
fn where_exe_fallback(command: &str) -> Option<PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() || trimmed.contains(['/', '\\', ':', ' ']) {
        return None;
    }
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let out = std::process::Command::new("where.exe")
        .arg(trimmed)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut fallback_cmd: Option<PathBuf> = None;
    for line in stdout.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let path = PathBuf::from(line);
        if !path.is_file() {
            continue;
        }
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());
        if matches!(ext.as_deref(), Some("exe")) {
            return Some(path);
        }
        if fallback_cmd.is_none()
            && matches!(ext.as_deref(), Some("cmd" | "bat" | "com"))
        {
            fallback_cmd = Some(path);
        }
    }
    fallback_cmd
}

/// Resolve a command name (e.g. `"omp"`, `"agy"`, `"npx"`) or explicit path
/// to a full absolute executable path on disk.
pub fn resolve_executable_path(command: &str) -> Option<PathBuf> {
    let dirs = enriched_search_dirs();
    if let Some(found) = resolve_executable_in_dirs(command, &dirs, PLATFORM_EXTENSIONS) {
        return Some(found);
    }
    #[cfg(windows)]
    {
        if let Some(found) = where_exe_fallback(command) {
            return Some(found);
        }
    }
    None
}

fn app_bundle_candidates(preset_id: &str) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    match preset_id {
        "deepseek-harness" => {
            if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
                candidates.push(
                    PathBuf::from(local_app_data)
                        .join("Programs")
                        .join("DeepSeek Harness")
                        .join("resources")
                        .join("runtime")
                        .join("cli")
                        .join("bin")
                        .join("dsh.cmd"),
                );
            }
            if let Ok(program_files) = std::env::var("PROGRAMFILES") {
                candidates.push(
                    PathBuf::from(program_files)
                        .join("DeepSeek Harness")
                        .join("resources")
                        .join("runtime")
                        .join("cli")
                        .join("bin")
                        .join("dsh.cmd"),
                );
            }
            candidates.push(PathBuf::from(
                "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
            ));
        }
        "devin-desktop" => {
            if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
                candidates.push(
                    PathBuf::from(local_app_data)
                        .join("Programs")
                        .join("Devin")
                        .join("resources")
                        .join("app")
                        .join("extensions")
                        .join("windsurf")
                        .join("devin")
                        .join("bin")
                        .join("devin.exe"),
                );
            }
            if let Ok(program_files) = std::env::var("PROGRAMFILES") {
                candidates.push(
                    PathBuf::from(program_files)
                        .join("Devin")
                        .join("resources")
                        .join("app")
                        .join("extensions")
                        .join("windsurf")
                        .join("devin")
                        .join("bin")
                        .join("devin.exe"),
                );
            }
            candidates.push(PathBuf::from(
                "/Applications/Devin.app/Contents/Resources/app/extensions/windsurf/devin/bin/devin",
            ));
        }
        _ => {}
    }
    candidates
}

/// Detect the full executable path for a specific ACP preset ID.
pub fn detect_agent_executable(preset_id: &str) -> Option<String> {
    for candidate in app_bundle_candidates(preset_id) {
        if is_executable_file(&candidate) {
            return Some(candidate.to_string_lossy().to_string());
        }
    }

    let binary_candidates: &[&str] = match preset_id {
        "antigravity" => &["agy"],
        "omp" => &["omp"],
        "jcode" => &["jcode"],
        "opencode" => &["opencode"],
        "hermes" => &["hermes"],
        "devin-cli" => &["devin"],
        "deepseek-harness" => &["dsh"],
        "copilot" => &["copilot"],
        "claude-code" => &["claude-agent-acp", "npx"],
        "codex" => &["codex-acp", "npx"],
        "gemini-cli" => &["gemini", "npx"],
        _ => &[],
    };

    for bin in binary_candidates {
        if let Some(found) = resolve_executable_path(bin) {
            return Some(found.to_string_lossy().to_string());
        }
    }
    None
}

pub async fn probe_cli_version(executable: &str) -> Option<String> {
    let mut cmd = {
        #[cfg(windows)]
        {
            let lower = executable.to_ascii_lowercase();
            if lower.ends_with(".cmd") || lower.ends_with(".bat") {
                let mut c = Command::new("cmd.exe");
                c.args(["/C", executable, "--version"]);
                c
            } else {
                let mut c = Command::new(executable);
                c.arg("--version");
                c
            }
        }
        #[cfg(not(windows))]
        {
            let mut c = Command::new(executable);
            c.arg("--version");
            c
        }
    };
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = tokio::time::timeout(Duration::from_secs(4), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout_text = String::from_utf8_lossy(&output.stdout);
    let first_line = stdout_text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .or_else(|| {
            let stderr_text = std::str::from_utf8(&output.stderr).ok()?;
            stderr_text.lines().map(str::trim).find(|l| !l.is_empty())
        })?
        .to_string();
    if first_line.len() > 80 {
        Some(format!("{}...", &first_line[..77]))
    } else {
        Some(first_line)
    }
}

pub(crate) fn normalized_command_stem(cmd: &str) -> String {
    let trimmed = cmd.trim().trim_end_matches(['/', '\\']);
    let base = trimmed
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(trimmed);
    let lower = base.to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com"] {
        if let Some(stripped) = lower.strip_suffix(ext) {
            return stripped.to_string();
        }
    }
    lower
}

/// Returns true if an existing connection's transport + config matches this preset's
/// command/args signature (the matcher used by discovery and kind backfill).
pub fn connection_matches_preset(
    preset_id: &str,
    detected_command: &str,
    detected_args: &[String],
    transport: &str,
    config: &str,
) -> bool {
    if transport != "stdio" {
        return false;
    }
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(config) else {
        return false;
    };
    let Some(cmd) = parsed.get("command").and_then(|v| v.as_str()) else {
        return false;
    };
    let args: Vec<String> = parsed
        .get("args")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let target_stem = normalized_command_stem(detected_command);
    let existing_stem = normalized_command_stem(cmd);
    if existing_stem == "npx" && target_stem == "npx" {
        // Compare the npm package name inside args
        let target_pkg = detected_args.iter().find(|a| !a.starts_with('-'));
        let existing_pkg = args.iter().find(|a| !a.starts_with('-'));
        if target_pkg.is_some() && target_pkg == existing_pkg {
            return true;
        }
        if preset_id == "codex"
            && target_pkg.is_some_and(|p| p.contains("codex-acp"))
            && existing_pkg.is_some_and(|p| p.contains("codex-acp"))
        {
            return true;
        }
        return false;
    }

    if existing_stem == target_stem {
        return true;
    }

    // Cross-match dedicated binary vs npx preset (e.g. existing `npx @agentclientprotocol/claude-agent-acp` vs detected `claude-agent-acp`)
    let joined_args = args.join(" ").to_ascii_lowercase();
    match preset_id {
        "claude-code" if joined_args.contains("claude-agent-acp") => true,
        "codex" if joined_args.contains("codex-acp") => true,
        "gemini-cli" if joined_args.contains("gemini-cli") || existing_stem == "gemini" => true,
        "copilot" if joined_args.contains("@github/copilot") => true,
        _ => false,
    }
}

/// Returns true if an existing `AgentConnection` already represents this detected preset.
pub fn is_preset_already_configured(
    preset_id: &str,
    detected_command: &str,
    detected_args: &[String],
    existing: &[AgentConnection],
) -> bool {
    existing.iter().any(|conn| {
        connection_matches_preset(
            preset_id,
            detected_command,
            detected_args,
            &conn.transport,
            &conn.config,
        )
    })
}

/// Infers the canonical agent kind (discovery preset id) for a connection from its
/// transport + config using the same command/args matcher used by discovery.
pub fn infer_preset_id_from_transport_config(transport: &str, config: &str) -> Option<String> {
    if !transport.eq_ignore_ascii_case("stdio") {
        return None;
    }
    let parsed = serde_json::from_str::<serde_json::Value>(config).ok()?;
    let command = parsed.get("command").and_then(|v| v.as_str())?;
    let normalized_cmd = command.trim().replace('\\', "/").to_ascii_lowercase();

    // Exact app-bundle path matches take precedence over generic command stems
    // (e.g. Devin Desktop's nested `devin.exe` vs the Devin CLI `devin` binary).
    for spec in PRESET_SCAN_SPECS {
        if !spec.check_app_bundle {
            continue;
        }
        for cand in app_bundle_candidates(spec.preset_id) {
            let cand_norm = cand
                .to_string_lossy()
                .replace('\\', "/")
                .to_ascii_lowercase();
            if normalized_cmd == cand_norm {
                return Some(spec.preset_id.to_string());
            }
        }
    }

    for spec in PRESET_SCAN_SPECS {
        if !spec.binary.is_empty() {
            let args: Vec<String> = spec.args.iter().map(|s| s.to_string()).collect();
            if connection_matches_preset(spec.preset_id, spec.binary, &args, transport, config) {
                return Some(spec.preset_id.to_string());
            }
        }
        if let Some(npx_args) = spec.npx_package {
            let args: Vec<String> = npx_args.iter().map(|s| s.to_string()).collect();
            if connection_matches_preset(spec.preset_id, "npx", &args, transport, config) {
                return Some(spec.preset_id.to_string());
            }
        }
    }
    None
}

/// Infers the canonical agent kind (discovery preset id) for an existing connection.
pub fn infer_preset_id_for_connection(conn: &AgentConnection) -> Option<String> {
    infer_preset_id_from_transport_config(&conn.transport, &conn.config)
}

struct PresetScanSpec {
    preset_id: &'static str,
    label: &'static str,
    binary: &'static str,
    args: &'static [&'static str],
    npx_package: Option<&'static [&'static str]>,
    companion_cli: Option<&'static str>,
    auth_hint: Option<&'static str>,
    check_app_bundle: bool,
}

const PRESET_SCAN_SPECS: &[PresetScanSpec] = &[
    PresetScanSpec {
        preset_id: "antigravity",
        label: "Antigravity",
        binary: "agy",
        args: &["acp"],
        npx_package: None,
        companion_cli: None,
        auth_hint: Some("google_oauth"),
        check_app_bundle: false,
    },
    PresetScanSpec {
        preset_id: "omp",
        label: "Oh My Pi (OMP)",
        binary: "omp",
        args: &["acp"],
        npx_package: None,
        companion_cli: None,
        auth_hint: Some("cli_login"),
        check_app_bundle: false,
    },
    PresetScanSpec {
        preset_id: "jcode",
        label: "Jcode",
        binary: "jcode",
        args: &["acp"],
        npx_package: None,
        companion_cli: None,
        auth_hint: Some("cli_login"),
        check_app_bundle: false,
    },
    PresetScanSpec {
        preset_id: "opencode",
        label: "OpenCode",
        binary: "opencode",
        args: &["acp"],
        npx_package: None,
        companion_cli: None,
        auth_hint: Some("cli_login"),
        check_app_bundle: false,
    },
    PresetScanSpec {
        preset_id: "hermes",
        label: "Hermes (Local)",
        binary: "hermes",
        args: &["acp"],
        npx_package: None,
        companion_cli: None,
        auth_hint: Some("cli_login"),
        check_app_bundle: false,
    },
    PresetScanSpec {
        preset_id: "claude-code",
        label: "Claude Code",
        binary: "claude-agent-acp",
        args: &[],
        npx_package: Some(&["-y", "@agentclientprotocol/claude-agent-acp"]),
        companion_cli: Some("claude"),
        auth_hint: Some("claude_login"),
        check_app_bundle: false,
    },
    PresetScanSpec {
        preset_id: "codex",
        label: "Codex",
        binary: "codex-acp",
        args: &[],
        npx_package: Some(&["-y", "@agentclientprotocol/codex-acp"]),
        companion_cli: Some("codex"),
        auth_hint: Some("codex_login"),
        check_app_bundle: false,
    },
    PresetScanSpec {
        preset_id: "gemini-cli",
        label: "Gemini CLI",
        binary: "gemini",
        args: &["--acp"],
        npx_package: Some(&["-y", "@google/gemini-cli", "--acp"]),
        companion_cli: None,
        auth_hint: Some("google_oauth"),
        check_app_bundle: false,
    },
    PresetScanSpec {
        preset_id: "devin-cli",
        label: "Devin CLI",
        binary: "devin",
        args: &["acp"],
        npx_package: None,
        companion_cli: None,
        auth_hint: Some("cli_login"),
        check_app_bundle: false,
    },
    PresetScanSpec {
        preset_id: "devin-desktop",
        label: "Devin Desktop",
        binary: "",
        args: &["acp"],
        npx_package: None,
        companion_cli: None,
        auth_hint: Some("cli_login"),
        check_app_bundle: true,
    },
    PresetScanSpec {
        preset_id: "deepseek-harness",
        label: "DeepSeek Harness",
        binary: "dsh",
        args: &["--profile", "acp"],
        npx_package: None,
        companion_cli: None,
        auth_hint: Some("api_key"),
        check_app_bundle: true,
    },
    PresetScanSpec {
        preset_id: "copilot",
        label: "GitHub Copilot CLI",
        binary: "copilot",
        args: &["--acp"],
        npx_package: None,
        companion_cli: None,
        auth_hint: Some("cli_login"),
        check_app_bundle: false,
    },
];

/// Scan the host machine for all installed ACP-compatible agents and return them
/// with their full resolved executable paths.
pub async fn detect_installed_agents(existing: &[AgentConnection]) -> Vec<DetectedAcpAgent> {
    let search_dirs = enriched_search_dirs();
    let npx_path = resolve_executable_in_dirs("npx", &search_dirs, PLATFORM_EXTENSIONS)
        .or_else(|| {
            #[cfg(windows)]
            {
                where_exe_fallback("npx")
            }
            #[cfg(not(windows))]
            {
                None
            }
        });

    let mut handles = Vec::new();
    for spec in PRESET_SCAN_SPECS {
        let search_dirs = search_dirs.clone();
        let npx_path = npx_path.clone();
        let existing_clone = existing.to_vec();

        handles.push(tokio::spawn(async move {
            let mut found: Option<(String, Vec<String>, String, bool)> = None;

            if spec.check_app_bundle {
                for cand in app_bundle_candidates(spec.preset_id) {
                    if is_executable_file(&cand) {
                        found = Some((
                            cand.to_string_lossy().to_string(),
                            spec.args.iter().map(|s| s.to_string()).collect(),
                            "app_bundle".to_string(),
                            true,
                        ));
                        break;
                    }
                }
            }

            if found.is_none() && !spec.binary.is_empty() {
                let bin_path =
                    resolve_executable_in_dirs(spec.binary, &search_dirs, PLATFORM_EXTENSIONS)
                        .or_else(|| {
                            #[cfg(windows)]
                            {
                                where_exe_fallback(spec.binary)
                            }
                            #[cfg(not(windows))]
                            {
                                None
                            }
                        });
                if let Some(path) = bin_path {
                    found = Some((
                        path.to_string_lossy().to_string(),
                        spec.args.iter().map(|s| s.to_string()).collect(),
                        "binary".to_string(),
                        true,
                    ));
                }
            }

            if found.is_none() {
                if let (Some(npx_args), Some(npx_exe)) = (spec.npx_package, npx_path) {
                    // For npx-backed adapters, prefer showing them when the companion CLI is installed
                    // or as an npx option when npx is available.
                    let has_companion = spec.companion_cli.map_or(false, |cli| {
                        resolve_executable_in_dirs(cli, &search_dirs, PLATFORM_EXTENSIONS).is_some()
                    });
                    let source = if has_companion { "npx_companion" } else { "npx" };
                    found = Some((
                        npx_exe.to_string_lossy().to_string(),
                        npx_args.iter().map(|s| s.to_string()).collect(),
                        source.to_string(),
                        false,
                    ));
                }
            }

            let (command, args, source, should_probe_version) = found?;
            let version = if should_probe_version {
                probe_cli_version(&command).await
            } else {
                None
            };
            let already_configured =
                is_preset_already_configured(spec.preset_id, &command, &args, &existing_clone);

            Some(DetectedAcpAgent {
                preset_id: spec.preset_id.to_string(),
                label: spec.label.to_string(),
                command,
                args,
                source,
                version,
                already_configured,
                auth_hint: spec.auth_hint.map(String::from),
            })
        }));
    }

    let mut results = Vec::new();
    for handle in handles {
        if let Ok(Some(item)) = handle.await {
            results.push(item);
        }
    }
    results
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeAccountInfo {
    /// OS username running the backend process (e.g. `"DOMAIN\\alice"` or `"NT AUTHORITY\\SYSTEM"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os_user: Option<String>,
    /// User profile / home directory (`%USERPROFILE%` on Windows, `$HOME` on Unix).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_profile: Option<String>,
    /// True when running under Windows `NT AUTHORITY\SYSTEM` / `systemprofile`.
    #[serde(default)]
    pub running_as_system: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRuntimePrereqs {
    /// `"windows"` | `"macos"` | `"linux"`
    pub os: String,
    pub node_installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_version: Option<String>,
    pub npx_installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub npx_path: Option<String>,
    /// `"winget"` on Windows, `"brew"` on macOS, or `None`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<String>,
    pub can_auto_install_node: bool,
    /// Suggested manual install command for copy-paste UX
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_command: Option<String>,
    /// OS account running the Helix backend process (e.g. `"MYPC\\alice"` or `"NT AUTHORITY\\SYSTEM"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os_user: Option<String>,
    /// Profile / home directory of the running OS account (`%USERPROFILE%` or `$HOME`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_profile: Option<String>,
    /// True on Windows when the backend process is running as `NT AUTHORITY\SYSTEM` (`systemprofile`).
    #[serde(default)]
    pub running_as_system: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallNodejsResult {
    pub ok: bool,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_path: Option<String>,
    pub needs_restart: bool,
}

/// Detect whether an agent spawn/test error indicates a missing runtime executable
/// such as `npx`, `node`, `npm`, `bun`, or `uvx`.
pub fn detect_missing_runtime_from_error(err: &str) -> Option<&'static str> {
    let lower = err.to_ascii_lowercase();
    let looks_missing = lower.contains("program not found")
        || lower.contains("no such file or directory")
        || lower.contains("cannot find the file")
        || lower.contains("os error 2")
        || lower.contains("enoent")
        || lower.contains("not recognized as an internal or external command");
    if !looks_missing {
        return None;
    }

    // Prefer extracting the command quoted in `failed to spawn agent command '<cmd>'`
    if let Some(after) = lower.split("failed to spawn agent command '").nth(1) {
        if let Some(cmd_raw) = after.split('\'').next() {
            let stem = normalized_command_stem(cmd_raw);
            return match stem.as_str() {
                "npx" => Some("npx"),
                "node" => Some("node"),
                "npm" => Some("npm"),
                "bun" | "bunx" => Some("bun"),
                "uvx" | "uv" => Some("uvx"),
                _ => None,
            };
        }
    }

    for runtime in ["npx", "node", "npm", "bunx", "bun", "uvx"] {
        let quoted_single = format!("'{}'", runtime);
        let quoted_double = format!("\"{}\"", runtime);
        let backticked = format!("`{}`", runtime);
        if lower.contains(&quoted_single)
            || lower.contains(&quoted_double)
            || lower.contains(&backticked)
        {
            return Some(match runtime {
                "bunx" => "bun",
                other => other,
            });
        }
    }

    None
}

fn current_os_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn non_empty_trimmed(val: Option<String>) -> Option<String> {
    val.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn path_points_to_windows_systemprofile(raw: &str) -> bool {
    let normalized = raw
        .trim()
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    normalized.ends_with(r"\config\systemprofile")
        || normalized.contains(r"\config\systemprofile\")
}

/// Pure, cross-platform testable detector for Windows `NT AUTHORITY\SYSTEM` / `systemprofile`.
pub fn detect_windows_system_account(
    username: Option<&str>,
    userdomain: Option<&str>,
    userprofile: Option<&str>,
    localappdata: Option<&str>,
) -> bool {
    if let Some(raw_user) = username.map(str::trim).filter(|s| !s.is_empty()) {
        let lower_user = raw_user.replace('/', "\\").to_ascii_lowercase();
        if lower_user == "system"
            || lower_user == r"nt authority\system"
            || lower_user.ends_with(r"\system")
        {
            return true;
        }
        if let Some(domain) = userdomain.map(str::trim).filter(|s| !s.is_empty()) {
            if domain.eq_ignore_ascii_case("nt authority") && lower_user.ends_with('$') {
                return true;
            }
        }
    } else if let Some(domain) = userdomain.map(str::trim).filter(|s| !s.is_empty()) {
        if domain.eq_ignore_ascii_case("nt authority") {
            return true;
        }
    }

    if userprofile.is_some_and(path_points_to_windows_systemprofile)
        || localappdata.is_some_and(path_points_to_windows_systemprofile)
    {
        return true;
    }

    false
}

/// Pure, cross-platform testable resolver for runtime OS account and profile diagnostics.
pub fn resolve_runtime_account_info<F>(os: &str, env_lookup: F) -> RuntimeAccountInfo
where
    F: Fn(&str) -> Option<String>,
{
    if os.eq_ignore_ascii_case("windows") {
        let username = non_empty_trimmed(env_lookup("USERNAME"));
        let userdomain = non_empty_trimmed(env_lookup("USERDOMAIN"));
        let user_profile = non_empty_trimmed(env_lookup("USERPROFILE"))
            .or_else(|| non_empty_trimmed(env_lookup("HOME")));
        let local_appdata = non_empty_trimmed(env_lookup("LOCALAPPDATA"));

        let running_as_system = detect_windows_system_account(
            username.as_deref(),
            userdomain.as_deref(),
            user_profile.as_deref(),
            local_appdata.as_deref(),
        );

        let os_user = match (userdomain, username) {
            (_, Some(user)) if user.contains('\\') || user.contains('/') => {
                Some(user.replace('/', "\\"))
            }
            (Some(domain), Some(user)) => Some(format!("{}\\{}", domain, user)),
            (None, Some(user)) => Some(user),
            (_, None) if running_as_system => Some(r"NT AUTHORITY\SYSTEM".to_string()),
            _ => None,
        };

        RuntimeAccountInfo {
            os_user,
            user_profile,
            running_as_system,
        }
    } else {
        let os_user = non_empty_trimmed(env_lookup("USER"))
            .or_else(|| non_empty_trimmed(env_lookup("LOGNAME")));
        let user_profile = non_empty_trimmed(env_lookup("HOME"));
        RuntimeAccountInfo {
            os_user,
            user_profile,
            running_as_system: false,
        }
    }
}

/// Inspect the current process environment for OS account / profile / Windows `SYSTEM` diagnostics.
pub fn detect_runtime_account_info() -> RuntimeAccountInfo {
    resolve_runtime_account_info(current_os_name(), |key| std::env::var(key).ok())
}

/// Check whether Node.js / `npx` and a supported system package manager (`winget` / `brew`)
/// are available on this machine, refreshing OS PATH / registry lookups first.
pub async fn check_agent_runtime_prereqs() -> AgentRuntimePrereqs {
    let (os, node_path, npx_path, package_manager, install_command, account_info) =
        tokio::task::spawn_blocking(|| {
            invalidate_shell_path_cache();
            let os = current_os_name().to_string();
            let account_info = detect_runtime_account_info();
            let node_path =
                resolve_executable_path("node").map(|p| p.to_string_lossy().to_string());
            let npx_path =
                resolve_executable_path("npx").map(|p| p.to_string_lossy().to_string());

            let (package_manager, install_command) = if cfg!(target_os = "windows") {
                let has_winget = resolve_executable_path("winget").is_some();
                (
                    has_winget.then(|| "winget".to_string()),
                    Some("winget install OpenJS.NodeJS.LTS".to_string()),
                )
            } else if cfg!(target_os = "macos") {
                let has_brew = resolve_executable_path("brew").is_some();
                (
                    has_brew.then(|| "brew".to_string()),
                    Some("brew install node".to_string()),
                )
            } else {
                (None, None)
            };

            (
                os,
                node_path,
                npx_path,
                package_manager,
                install_command,
                account_info,
            )
        })
        .await
        .unwrap_or_else(|_| {
            (
                current_os_name().to_string(),
                None,
                None,
                None,
                None,
                detect_runtime_account_info(),
            )
        });

    let node_version = match node_path.as_deref() {
        Some(path) => probe_cli_version(path).await,
        None => None,
    };

    let can_auto_install_node = package_manager.is_some();

    AgentRuntimePrereqs {
        os,
        node_installed: node_path.is_some(),
        node_path,
        node_version,
        npx_installed: npx_path.is_some(),
        npx_path,
        package_manager,
        can_auto_install_node,
        install_command,
        os_user: account_info.os_user,
        user_profile: account_info.user_profile,
        running_as_system: account_info.running_as_system,
    }
}

/// Explicitly user-triggered 1-click Node.js LTS installer using `winget` (Windows)
/// or `brew` (macOS). Refreshes PATH after installation so callers can immediately re-test.
pub async fn install_nodejs_runtime() -> InstallNodejsResult {
    #[cfg(target_os = "windows")]
    {
        let winget_path = tokio::task::spawn_blocking(|| {
            invalidate_shell_path_cache();
            resolve_executable_path("winget")
        })
        .await
        .ok()
        .flatten();

        let Some(winget) = winget_path else {
            return InstallNodejsResult {
                ok: false,
                message: "Windows Package Manager (winget) is not available on this machine. Please download Node.js LTS from nodejs.org.".to_string(),
                installed_path: None,
                needs_restart: false,
            };
        };

        let mut cmd = Command::new(&winget);
        cmd.args([
            "install",
            "--id",
            "OpenJS.NodeJS.LTS",
            "-e",
            "--accept-package-agreements",
            "--accept-source-agreements",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);

        let output = match tokio::time::timeout(Duration::from_secs(300), cmd.output()).await {
            Ok(Ok(out)) => out,
            Ok(Err(e)) => {
                return InstallNodejsResult {
                    ok: false,
                    message: format!("Failed to launch winget: {}", e),
                    installed_path: None,
                    needs_restart: false,
                };
            }
            Err(_) => {
                return InstallNodejsResult {
                    ok: false,
                    message: "Node.js installation timed out after 5 minutes. You can complete installation manually or download Node.js LTS from nodejs.org.".to_string(),
                    installed_path: None,
                    needs_restart: false,
                };
            }
        };

        // Refresh Registry/PATH lookup immediately after winget completes
        let installed_path = tokio::task::spawn_blocking(|| {
            invalidate_shell_path_cache();
            resolve_executable_path("npx")
                .or_else(|| resolve_executable_path("node"))
                .map(|p| p.to_string_lossy().to_string())
        })
        .await
        .ok()
        .flatten();

        if output.status.success() {
            if let Some(path) = installed_path {
                return InstallNodejsResult {
                    ok: true,
                    message: "Node.js LTS installed successfully.".to_string(),
                    installed_path: Some(path),
                    needs_restart: false,
                };
            }
            return InstallNodejsResult {
                ok: true,
                message: "Node.js LTS installation completed, but npx was not detected in PATH yet. Restart Helix if re-testing still fails.".to_string(),
                installed_path: None,
                needs_restart: true,
            };
        }

        // winget returns non-zero (e.g. APPINSTALLER_CLI_ERROR_PACKAGE_ALREADY_INSTALLED)
        // when Node.js LTS is already installed; if npx is now resolvable, treat as success.
        if let Some(path) = installed_path {
            return InstallNodejsResult {
                ok: true,
                message: "Node.js LTS is installed and ready.".to_string(),
                installed_path: Some(path),
                needs_restart: false,
            };
        }

        let stderr_text = String::from_utf8_lossy(&output.stderr);
        let stdout_text = String::from_utf8_lossy(&output.stdout);
        let detail = stderr_text
            .lines()
            .chain(stdout_text.lines())
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .last()
            .unwrap_or("winget exited with an error");

        InstallNodejsResult {
            ok: false,
            message: format!("Could not install Node.js LTS via winget: {}", detail),
            installed_path: None,
            needs_restart: false,
        }
    }

    #[cfg(target_os = "macos")]
    {
        let (brew_path, enriched_path) = tokio::task::spawn_blocking(|| {
            invalidate_shell_path_cache();
            (
                resolve_executable_path("brew"),
                crate::acp::transports::enriched_process_path(None),
            )
        })
        .await
        .unwrap_or((None, None));

        let Some(brew) = brew_path else {
            return InstallNodejsResult {
                ok: false,
                message: "Homebrew (brew) is not available on this machine. Please download Node.js LTS from nodejs.org.".to_string(),
                installed_path: None,
                needs_restart: false,
            };
        };

        let mut cmd = Command::new(&brew);
        cmd.args(["install", "node"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        if let Some(path) = enriched_path {
            cmd.env("PATH", path);
        }

        let output = match tokio::time::timeout(Duration::from_secs(300), cmd.output()).await {
            Ok(Ok(out)) => out,
            Ok(Err(e)) => {
                return InstallNodejsResult {
                    ok: false,
                    message: format!("Failed to launch Homebrew: {}", e),
                    installed_path: None,
                    needs_restart: false,
                };
            }
            Err(_) => {
                return InstallNodejsResult {
                    ok: false,
                    message: "Node.js installation timed out after 5 minutes. You can install manually via `brew install node` or nodejs.org.".to_string(),
                    installed_path: None,
                    needs_restart: false,
                };
            }
        };

        let installed_path = tokio::task::spawn_blocking(|| {
            invalidate_shell_path_cache();
            resolve_executable_path("npx")
                .or_else(|| resolve_executable_path("node"))
                .map(|p| p.to_string_lossy().to_string())
        })
        .await
        .ok()
        .flatten();

        if output.status.success() {
            if let Some(path) = installed_path {
                return InstallNodejsResult {
                    ok: true,
                    message: "Node.js installed successfully via Homebrew.".to_string(),
                    installed_path: Some(path),
                    needs_restart: false,
                };
            }
            return InstallNodejsResult {
                ok: true,
                message: "Node.js installation completed, but npx was not detected in PATH yet. Restart Helix if re-testing still fails.".to_string(),
                installed_path: None,
                needs_restart: true,
            };
        }

        if let Some(path) = installed_path {
            return InstallNodejsResult {
                ok: true,
                message: "Node.js is installed and ready.".to_string(),
                installed_path: Some(path),
                needs_restart: false,
            };
        }

        let stderr_text = String::from_utf8_lossy(&output.stderr);
        let stdout_text = String::from_utf8_lossy(&output.stdout);
        let detail = stderr_text
            .lines()
            .chain(stdout_text.lines())
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .last()
            .unwrap_or("brew exited with an error");

        InstallNodejsResult {
            ok: false,
            message: format!("Could not install Node.js via Homebrew: {}", detail),
            installed_path: None,
            needs_restart: false,
        }
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        InstallNodejsResult {
            ok: false,
            message: "One-click Node.js installation is supported on Windows (winget) and macOS (Homebrew). Please install Node.js LTS from nodejs.org or your system package manager.".to_string(),
            installed_path: None,
            needs_restart: false,
        }
    }
}
