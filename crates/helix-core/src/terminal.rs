use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};

use chrono::Utc;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{query, query_as};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{oneshot, watch};
use uuid::Uuid;

use crate::db::Db;
use crate::events::EventSink;

const TERMINAL_CONFIG_KEY: &str = "terminal_config";
const DEFAULT_OUTPUT_BYTE_LIMIT: usize = 256 * 1024;
const DEFAULT_PTY_SCROLLBACK_BYTES: usize = 256 * 1024;
const DEFAULT_PTY_COLS: u16 = 80;
const DEFAULT_PTY_ROWS: u16 = 24;
pub const PTY_OUTPUT_BATCH_WINDOW: std::time::Duration = std::time::Duration::from_millis(16);
pub const PTY_OUTPUT_BATCH_MAX_BYTES: usize = 32 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedShell {
    pub id: String,
    pub name: String,
    pub executable: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalConfig {
    pub preferred_shell: String,
}

impl Default for TerminalConfig {
    fn default() -> Self {
        Self {
            preferred_shell: "auto".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalExitStatus {
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOutput {
    pub output: String,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_status: Option<TerminalExitStatus>,
}

fn find_in_path(candidates: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for cand in candidates {
            let full = dir.join(cand);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

pub fn detect_available_shells() -> Vec<DetectedShell> {
    let mut shells = Vec::new();

    #[cfg(windows)]
    {
        if let Some(p) = find_in_path(&["pwsh.exe", "pwsh"]) {
            shells.push(DetectedShell {
                id: "pwsh".to_string(),
                name: "PowerShell 7".to_string(),
                executable: p.to_string_lossy().to_string(),
            });
        }

        if let Some(p) = find_in_path(&["powershell.exe", "powershell"]) {
            shells.push(DetectedShell {
                id: "powershell".to_string(),
                name: "Windows PowerShell".to_string(),
                executable: p.to_string_lossy().to_string(),
            });
        } else {
            let sys_ps = PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
            if sys_ps.is_file() {
                shells.push(DetectedShell {
                    id: "powershell".to_string(),
                    name: "Windows PowerShell".to_string(),
                    executable: sys_ps.to_string_lossy().to_string(),
                });
            }
        }

        if let Some(p) = find_in_path(&["cmd.exe", "cmd"]) {
            shells.push(DetectedShell {
                id: "cmd".to_string(),
                name: "Command Prompt".to_string(),
                executable: p.to_string_lossy().to_string(),
            });
        } else {
            let sys_cmd = PathBuf::from(r"C:\Windows\System32\cmd.exe");
            if sys_cmd.is_file() {
                shells.push(DetectedShell {
                    id: "cmd".to_string(),
                    name: "Command Prompt".to_string(),
                    executable: sys_cmd.to_string_lossy().to_string(),
                });
            }
        }

        let git_bash_candidates = [
            PathBuf::from(r"C:\Program Files\Git\bin\bash.exe"),
            PathBuf::from(r"C:\Program Files\Git\usr\bin\bash.exe"),
            PathBuf::from(r"C:\Program Files (x86)\Git\bin\bash.exe"),
        ];
        let mut git_bash = find_in_path(&["bash.exe", "bash"]).filter(|p| {
            let lower = p.to_string_lossy().to_ascii_lowercase();
            !lower.contains(r"\windows\system32\bash.exe")
        });
        if git_bash.is_none() {
            git_bash = git_bash_candidates.into_iter().find(|p| p.is_file());
        }
        if let Some(p) = git_bash {
            shells.push(DetectedShell {
                id: "bash".to_string(),
                name: "Git Bash".to_string(),
                executable: p.to_string_lossy().to_string(),
            });
        }
    }

    #[cfg(not(windows))]
    {
        for (id, name, bins, fallbacks) in [
            (
                "zsh",
                "Zsh",
                &["zsh"][..],
                &["/bin/zsh", "/usr/bin/zsh", "/opt/homebrew/bin/zsh", "/usr/local/bin/zsh"][..],
            ),
            (
                "bash",
                "Bash",
                &["bash"][..],
                &["/bin/bash", "/usr/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"][..],
            ),
            ("sh", "POSIX sh", &["sh"][..], &["/bin/sh", "/usr/bin/sh"][..]),
            (
                "fish",
                "Fish",
                &["fish"][..],
                &["/opt/homebrew/bin/fish", "/usr/local/bin/fish", "/usr/bin/fish"][..],
            ),
            (
                "pwsh",
                "PowerShell",
                &["pwsh"][..],
                &["/opt/homebrew/bin/pwsh", "/usr/local/bin/pwsh", "/usr/bin/pwsh"][..],
            ),
        ] {
            let found = find_in_path(bins).or_else(|| {
                fallbacks
                    .iter()
                    .map(PathBuf::from)
                    .find(|p| p.is_file())
            });
            if let Some(p) = found {
                shells.push(DetectedShell {
                    id: id.to_string(),
                    name: name.to_string(),
                    executable: p.to_string_lossy().to_string(),
                });
            }
        }
    }

    shells
}

pub async fn load_terminal_config(db: &Db) -> TerminalConfig {
    let row: Option<(String,)> = query_as("SELECT value FROM app_settings WHERE key = ?")
        .bind(TERMINAL_CONFIG_KEY)
        .fetch_optional(db)
        .await
        .ok()
        .flatten();
    if let Some((json_str,)) = row {
        if let Ok(cfg) = serde_json::from_str::<TerminalConfig>(&json_str) {
            if !cfg.preferred_shell.trim().is_empty() {
                return cfg;
            }
        }
    }
    TerminalConfig::default()
}

pub async fn save_terminal_config(
    db: &Db,
    config: TerminalConfig,
) -> Result<TerminalConfig, String> {
    let normalized = TerminalConfig {
        preferred_shell: if config.preferred_shell.trim().is_empty() {
            "auto".to_string()
        } else {
            config.preferred_shell.trim().to_string()
        },
    };
    let json_str = serde_json::to_string(&normalized).map_err(|e| e.to_string())?;
    let now = Utc::now().to_rfc3339();
    query(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(TERMINAL_CONFIG_KEY)
    .bind(&json_str)
    .bind(&now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(normalized)
}

pub fn resolve_preferred_shell<'a>(
    config: &TerminalConfig,
    shells: &'a [DetectedShell],
) -> Option<&'a DetectedShell> {
    if config.preferred_shell != "auto" {
        if let Some(found) = shells.iter().find(|s| s.id == config.preferred_shell) {
            return Some(found);
        }
    }
    shells.first()
}

pub fn build_terminal_context(config: &TerminalConfig, shells: &[DetectedShell]) -> String {
    let os_label = std::env::consts::OS;
    let available = if shells.is_empty() {
        "none detected".to_string()
    } else {
        shells
            .iter()
            .map(|s| format!("{} ({})", s.id, s.executable))
            .collect::<Vec<_>>()
            .join(", ")
    };

    let preferred = resolve_preferred_shell(config, shells)
        .map(|s| format!("{} ({})", s.id, s.name))
        .unwrap_or_else(|| config.preferred_shell.clone());

    #[cfg(windows)]
    let os_hint = " Note: Running on Windows — do not use Unix `bash` unless Git Bash is explicitly targeted; prefer the configured Windows shell. For GUI apps like `explorer.exe`, launch detached or via `Start-Process`.";
    #[cfg(not(windows))]
    let os_hint = "";

    format!(
        "[Host Environment]\nOS: {}\nPreferred shell: {}\nAvailable shells: {}{}\n\n",
        os_label, preferred, available, os_hint
    )
}

#[derive(Default)]
struct OutputBuffer {
    bytes: Vec<u8>,
    truncated: bool,
    limit: usize,
}

impl OutputBuffer {
    fn new(limit: usize) -> Self {
        Self {
            bytes: Vec::new(),
            truncated: false,
            limit: limit.max(1),
        }
    }

    fn append(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
        self.bytes.extend_from_slice(chunk);
        if self.bytes.len() > self.limit {
            let excess = self.bytes.len() - self.limit;
            self.bytes.drain(..excess);
            self.truncated = true;
        }
    }
}

pub const EXITED_TERMINAL_TTL: std::time::Duration = std::time::Duration::from_secs(15 * 60);
pub const MAX_EXITED_TERMINALS: usize = 64;

struct ManagedTerminal {
    buffer: Arc<StdMutex<OutputBuffer>>,
    exit_rx: watch::Receiver<Option<TerminalExitStatus>>,
    exited_at: Arc<StdMutex<Option<std::time::Instant>>>,
    kill_tx: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
pub struct TerminalManager {
    terminals: StdMutex<HashMap<String, ManagedTerminal>>,
}

fn looks_like_shell_command_line(command: &str) -> bool {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return false;
    }
    if Path::new(trimmed).exists() {
        return false;
    }
    trimmed.contains(char::is_whitespace)
        || trimmed.contains('|')
        || trimmed.contains('&')
        || trimmed.contains(';')
        || trimmed.contains('>')
        || trimmed.contains('<')
}

#[cfg(windows)]
fn is_explorer_executable(exe: &str) -> bool {
    let name = Path::new(exe)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(name.as_str(), "explorer" | "explorer.exe")
}

impl TerminalManager {
    pub fn create(
        &self,
        command: String,
        args: Vec<String>,
        env: Vec<(String, String)>,
        cwd: Option<String>,
        output_byte_limit: Option<usize>,
        preferred_shell: Option<&DetectedShell>,
    ) -> Result<String, String> {
        let (program, final_args): (String, Vec<String>) =
            if args.is_empty() && looks_like_shell_command_line(&command) {
                if let Some(shell) = preferred_shell {
                    match shell.id.as_str() {
                        "pwsh" | "powershell" => (
                            shell.executable.clone(),
                            vec!["-NoProfile".to_string(), "-Command".to_string(), command],
                        ),
                        "cmd" => (
                            shell.executable.clone(),
                            vec!["/C".to_string(), command],
                        ),
                        _ => (
                            shell.executable.clone(),
                            vec!["-c".to_string(), command],
                        ),
                    }
                } else {
                    #[cfg(windows)]
                    {
                        (
                            "cmd.exe".to_string(),
                            vec!["/C".to_string(), command],
                        )
                    }
                    #[cfg(not(windows))]
                    {
                        (
                            "sh".to_string(),
                            vec!["-c".to_string(), command],
                        )
                    }
                }
            } else {
                (command, args)
            };

        let mut cmd = Command::new(&program);
        cmd.args(&final_args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        if let Some(dir) = cwd {
            if !dir.trim().is_empty() {
                cmd.current_dir(dir);
            }
        }
        let override_path = env
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .map(|(_, v)| v.clone());
        for (k, v) in env {
            cmd.env(k, v);
        }
        if let Some(enriched_path) =
            crate::acp::transports::enriched_process_path(override_path.as_deref())
        {
            cmd.env("PATH", enriched_path);
        }

        #[cfg(windows)]
        {
            if !is_explorer_executable(&program) {
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
        }

        let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn '{}': {}", program, e))?;
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let limit = output_byte_limit.unwrap_or(DEFAULT_OUTPUT_BYTE_LIMIT);
        let buffer = Arc::new(StdMutex::new(OutputBuffer::new(limit)));
        let (exit_tx, exit_rx) = watch::channel(None);
        let (kill_tx, mut kill_rx) = oneshot::channel();

        if let Some(mut out) = stdout {
            let buf = buffer.clone();
            tokio::spawn(async move {
                let mut chunk = [0u8; 4096];
                while let Ok(n) = out.read(&mut chunk).await {
                    if n == 0 {
                        break;
                    }
                    if let Ok(mut guard) = buf.lock() {
                        guard.append(&chunk[..n]);
                    }
                }
            });
        }

        if let Some(mut err) = stderr {
            let buf = buffer.clone();
            tokio::spawn(async move {
                let mut chunk = [0u8; 4096];
                while let Ok(n) = err.read(&mut chunk).await {
                    if n == 0 {
                        break;
                    }
                    if let Ok(mut guard) = buf.lock() {
                        guard.append(&chunk[..n]);
                    }
                }
            });
        }

        let exited_at = Arc::new(StdMutex::new(None));
        let exited_at_task = Arc::clone(&exited_at);

        tokio::spawn(async move {
            let status = tokio::select! {
                res = child.wait() => res.ok(),
                _ = &mut kill_rx => {
                    let _ = child.kill().await;
                    child.wait().await.ok()
                }
            };
            let exit_status = match status {
                Some(s) => {
                    #[cfg(unix)]
                    let signal = {
                        use std::os::unix::process::ExitStatusExt;
                        s.signal().map(|sig| sig.to_string())
                    };
                    #[cfg(not(unix))]
                    let signal = None;
                    TerminalExitStatus {
                        exit_code: s.code(),
                        signal,
                    }
                }
                None => TerminalExitStatus {
                    exit_code: None,
                    signal: None,
                },
            };
            if let Ok(mut guard) = exited_at_task.lock() {
                *guard = Some(std::time::Instant::now());
            }
            let _ = exit_tx.send(Some(exit_status));
        });

        let id = Uuid::new_v4().to_string();
        if let Ok(mut map) = self.terminals.lock() {
            map.insert(
                id.clone(),
                ManagedTerminal {
                    buffer,
                    exit_rx,
                    exited_at,
                    kill_tx: Some(kill_tx),
                },
            );
        }
        let _ = self.prune_exited();
        Ok(id)
    }

    pub fn output(&self, terminal_id: &str) -> Result<TerminalOutput, String> {
        let map = self
            .terminals
            .lock()
            .map_err(|_| "Terminal lock poisoned".to_string())?;
        let term = map
            .get(terminal_id)
            .ok_or_else(|| format!("Unknown terminalId: {}", terminal_id))?;
        let buf = term
            .buffer
            .lock()
            .map_err(|_| "Terminal buffer lock poisoned".to_string())?;
        let exit_status = term.exit_rx.borrow().clone();
        Ok(TerminalOutput {
            output: String::from_utf8_lossy(&buf.bytes).to_string(),
            truncated: buf.truncated,
            exit_status,
        })
    }

    pub async fn wait_for_exit(&self, terminal_id: &str) -> Result<TerminalExitStatus, String> {
        let mut rx = {
            let map = self
                .terminals
                .lock()
                .map_err(|_| "Terminal lock poisoned".to_string())?;
            let term = map
                .get(terminal_id)
                .ok_or_else(|| format!("Unknown terminalId: {}", terminal_id))?;
            term.exit_rx.clone()
        };

        if let Some(status) = rx.borrow().clone() {
            return Ok(status);
        }
        while rx.changed().await.is_ok() {
            if let Some(status) = rx.borrow().clone() {
                return Ok(status);
            }
        }
        Err(format!("Terminal {} closed unexpectedly", terminal_id))
    }

    pub async fn kill(&self, terminal_id: &str) -> Result<(), String> {
        let kill_tx = {
            let mut map = self
                .terminals
                .lock()
                .map_err(|_| "Terminal lock poisoned".to_string())?;
            let term = map
                .get_mut(terminal_id)
                .ok_or_else(|| format!("Unknown terminalId: {}", terminal_id))?;
            term.kill_tx.take()
        };
        if let Some(tx) = kill_tx {
            let _ = tx.send(());
        }
        Ok(())
    }

    pub async fn release(&self, terminal_id: &str) -> Result<(), String> {
        let removed = {
            let mut map = self
                .terminals
                .lock()
                .map_err(|_| "Terminal lock poisoned".to_string())?;
            map.remove(terminal_id)
        };
        let Some(mut term) = removed else {
            return Err(format!("Unknown terminalId: {}", terminal_id));
        };
        if let Some(tx) = term.kill_tx.take() {
            let _ = tx.send(());
        }
        Ok(())
    }

    pub fn len(&self) -> usize {
        self.terminals.lock().map(|m| m.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Reaps exited, unreleased terminals older than `EXITED_TERMINAL_TTL` and
    /// caps total retained exited terminals at `MAX_EXITED_TERMINALS`.
    pub fn prune_exited(&self) -> usize {
        self.prune_exited_with_policy(EXITED_TERMINAL_TTL, MAX_EXITED_TERMINALS)
    }

    pub fn prune_exited_with_policy(
        &self,
        ttl: std::time::Duration,
        max_exited: usize,
    ) -> usize {
        let Ok(mut map) = self.terminals.lock() else {
            return 0;
        };
        let now = std::time::Instant::now();
        let mut expired: Vec<String> = Vec::new();
        let mut surviving_exited: Vec<(String, std::time::Instant)> = Vec::new();

        for (id, term) in map.iter() {
            let exited_ts = term.exited_at.lock().ok().and_then(|g| *g);
            if let Some(ts) = exited_ts {
                if now.saturating_duration_since(ts) >= ttl {
                    expired.push(id.clone());
                } else {
                    surviving_exited.push((id.clone(), ts));
                }
            }
        }

        let mut removed = 0usize;
        for id in expired {
            if map.remove(&id).is_some() {
                removed += 1;
            }
        }

        if surviving_exited.len() > max_exited {
            surviving_exited.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
            let excess = surviving_exited.len() - max_exited;
            for (id, _) in surviving_exited.into_iter().take(excess) {
                if map.remove(&id).is_some() {
                    removed += 1;
                }
            }
        }

        removed
    }
}

// ---------------------------------------------------------------------------
// Interactive PTY Session Manager (portable-pty)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PtySessionInfo {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub title: String,
    pub shell: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PtyScrollback {
    pub pty_id: String,
    pub data: String,
    pub seq: u64,
    pub truncated: bool,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone, Default)]
pub struct PtyCreateOptions {
    pub session_id: Option<String>,
    pub cwd: Option<String>,
    pub shell: Option<String>,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    pub title: Option<String>,
}

/// Resolve the shell executable, default interactive args, and display label.
pub fn resolve_interactive_shell(
    requested_shell: Option<&str>,
    config: &TerminalConfig,
    shells: &[DetectedShell],
) -> (String, Vec<String>, String) {
    let explicit = requested_shell
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let matched = if let Some(req) = explicit {
        if let Some(found) = shells.iter().find(|s| s.id.eq_ignore_ascii_case(req)) {
            Some(found)
        } else {
            let label = Path::new(req)
                .file_stem()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or(req)
                .to_string();
            return (req.to_string(), Vec::new(), label);
        }
    } else {
        resolve_preferred_shell(config, shells)
    };

    if let Some(shell) = matched {
        let args = match shell.id.as_str() {
            "pwsh" | "powershell" => vec!["-NoLogo".to_string()],
            _ => Vec::new(),
        };
        return (shell.executable.clone(), args, shell.name.clone());
    }

    #[cfg(windows)]
    {
        (
            "cmd.exe".to_string(),
            Vec::new(),
            "Command Prompt".to_string(),
        )
    }
    #[cfg(not(windows))]
    {
        let fallback = std::env::var("SHELL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/bin/sh".to_string());
        let label = Path::new(&fallback)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("sh")
            .to_string();
        (fallback, Vec::new(), label)
    }
}

/// Decode a byte chunk into UTF-8 while preserving incomplete trailing multi-byte
/// UTF-8 sequences in `pending` across read boundaries.
pub fn decode_utf8_streaming(pending: &mut Vec<u8>, chunk: &[u8]) -> String {
    if chunk.is_empty() && pending.is_empty() {
        return String::new();
    }
    pending.extend_from_slice(chunk);
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(valid) => {
                out.push_str(valid);
                pending.clear();
                break;
            }
            Err(err) => {
                let valid_up_to = err.valid_up_to();
                if valid_up_to > 0 {
                    if let Ok(valid) = std::str::from_utf8(&pending[..valid_up_to]) {
                        out.push_str(valid);
                    }
                }
                match err.error_len() {
                    Some(invalid_len) => {
                        out.push('\u{FFFD}');
                        pending.drain(..valid_up_to + invalid_len);
                    }
                    None => {
                        // Incomplete UTF-8 sequence at the end of the buffer; wait for more bytes.
                        pending.drain(..valid_up_to);
                        break;
                    }
                }
            }
        }
    }
    out
}

/// Coalesce bursty PTY text chunks over a short time window or up to `max_bytes`
/// before invoking `on_batch`, ensuring interactive output flushes within `window`
/// and any buffered data flushes immediately when the sender disconnects.
pub fn run_pty_output_coalescer<F>(
    rx: std::sync::mpsc::Receiver<String>,
    window: std::time::Duration,
    max_bytes: usize,
    mut on_batch: F,
) where
    F: FnMut(String),
{
    let max_bytes = max_bytes.max(1);
    let mut batch = String::new();
    let mut batch_deadline: Option<std::time::Instant> = None;

    loop {
        if let Some(deadline) = batch_deadline {
            let now = std::time::Instant::now();
            if now >= deadline {
                if !batch.is_empty() {
                    on_batch(std::mem::take(&mut batch));
                }
                batch_deadline = None;
                continue;
            }
            let remaining = deadline.saturating_duration_since(now);
            match rx.recv_timeout(remaining) {
                Ok(chunk) => {
                    if !chunk.is_empty() {
                        batch.push_str(&chunk);
                        if batch.len() >= max_bytes {
                            on_batch(std::mem::take(&mut batch));
                            batch_deadline = None;
                        }
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if !batch.is_empty() {
                        on_batch(std::mem::take(&mut batch));
                    }
                    batch_deadline = None;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    if !batch.is_empty() {
                        on_batch(std::mem::take(&mut batch));
                    }
                    break;
                }
            }
        } else {
            match rx.recv() {
                Ok(chunk) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    batch.push_str(&chunk);
                    if batch.len() >= max_bytes || window.is_zero() {
                        on_batch(std::mem::take(&mut batch));
                    } else {
                        batch_deadline = Some(std::time::Instant::now() + window);
                    }
                }
                Err(_) => break,
            }
        }
    }
}

struct PtyScrollbackState {
    buffer: OutputBuffer,
    seq: u64,
}

impl PtyScrollbackState {
    fn new(limit: usize) -> Self {
        Self {
            buffer: OutputBuffer::new(limit),
            seq: 0,
        }
    }

    fn append(&mut self, text: &str) -> u64 {
        self.buffer.append(text.as_bytes());
        self.seq = self.seq.saturating_add(1);
        self.seq
    }
}

struct ManagedPty {
    info: Arc<StdMutex<PtySessionInfo>>,
    scrollback: Arc<StdMutex<PtyScrollbackState>>,
    writer: Arc<StdMutex<Option<Box<dyn Write + Send>>>>,
    master: Arc<StdMutex<Option<Box<dyn MasterPty + Send>>>>,
    killer: Arc<StdMutex<Option<Box<dyn ChildKiller + Send + Sync>>>>,
}

impl ManagedPty {
    fn terminate(&self) {
        if let Ok(mut killer_guard) = self.killer.lock() {
            if let Some(mut killer) = killer_guard.take() {
                let _ = killer.kill();
            }
        }
        if let Ok(mut writer_guard) = self.writer.lock() {
            let _ = writer_guard.take();
        }
        if let Ok(mut master_guard) = self.master.lock() {
            let _ = master_guard.take();
        }
    }
}

#[derive(Default)]
pub struct PtySessionManager {
    sessions: StdMutex<HashMap<String, Arc<ManagedPty>>>,
}

impl Drop for PtySessionManager {
    fn drop(&mut self) {
        if let Ok(mut map) = self.sessions.lock() {
            for (_, pty) in map.drain() {
                pty.terminate();
            }
        }
    }
}

impl PtySessionManager {
    pub fn create(
        &self,
        options: PtyCreateOptions,
        config: &TerminalConfig,
        shells: &[DetectedShell],
        event_sink: Option<Arc<dyn EventSink>>,
    ) -> Result<PtySessionInfo, String> {
        let cols = options.cols.unwrap_or(DEFAULT_PTY_COLS).clamp(2, 1000);
        let rows = options.rows.unwrap_or(DEFAULT_PTY_ROWS).clamp(1, 500);

        let (program, args, shell_label) =
            resolve_interactive_shell(options.shell.as_deref(), config, shells);

        let effective_cwd = options
            .cwd
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && Path::new(s).is_dir())
            .map(String::from)
            .or_else(|| {
                std::env::current_dir()
                    .ok()
                    .map(|p| p.to_string_lossy().to_string())
            })
            .unwrap_or_else(|| ".".to_string());

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to open PTY: {}", e))?;

        let mut cmd_builder = CommandBuilder::new(&program);
        for arg in &args {
            cmd_builder.arg(arg);
        }
        cmd_builder.cwd(&effective_cwd);
        cmd_builder.env("TERM", "xterm-256color");
        cmd_builder.env("COLORTERM", "truecolor");
        if let Some(enriched_path) = crate::acp::transports::enriched_process_path(None) {
            cmd_builder.env("PATH", enriched_path);
        }

        let mut child = pair
            .slave
            .spawn_command(cmd_builder)
            .map_err(|e| format!("Failed to spawn shell '{}': {}", program, e))?;
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("Failed to clone PTY reader: {}", e))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("Failed to acquire PTY writer: {}", e))?;
        let killer = child.clone_killer();

        let id = Uuid::new_v4().to_string();
        let title = options
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| shell_label.clone());

        let initial_info = PtySessionInfo {
            id: id.clone(),
            session_id: options.session_id.clone(),
            title,
            shell: program,
            cwd: effective_cwd,
            cols,
            rows,
            running: true,
            exit_code: None,
            created_at: Utc::now().to_rfc3339(),
        };

        let info_arc = Arc::new(StdMutex::new(initial_info.clone()));
        let scrollback_arc = Arc::new(StdMutex::new(PtyScrollbackState::new(
            DEFAULT_PTY_SCROLLBACK_BYTES,
        )));

        let managed = Arc::new(ManagedPty {
            info: info_arc.clone(),
            scrollback: scrollback_arc.clone(),
            writer: Arc::new(StdMutex::new(Some(writer))),
            master: Arc::new(StdMutex::new(Some(pair.master))),
            killer: Arc::new(StdMutex::new(Some(killer))),
        });

        {
            let mut map = self
                .sessions
                .lock()
                .map_err(|_| "PTY manager lock poisoned".to_string())?;
            map.insert(id.clone(), managed);
        }

        // Output reader + coalescer threads: reads raw PTY bytes, decodes UTF-8 safely across
        // chunk boundaries, coalesces bursts over PTY_OUTPUT_BATCH_WINDOW / PTY_OUTPUT_BATCH_MAX_BYTES,
        // appends to scrollback ring buffer, and emits batched "pty-output" events.
        {
            let (chunk_tx, chunk_rx) = std::sync::mpsc::channel::<String>();
            let pty_id_short = &id[..8.min(id.len())];
            let pty_id = id.clone();
            let session_id = options.session_id.clone();
            let scrollback = scrollback_arc.clone();
            let sink = event_sink.clone();

            std::thread::Builder::new()
                .name(format!("helix-pty-batch-{}", pty_id_short))
                .spawn(move || {
                    run_pty_output_coalescer(
                        chunk_rx,
                        PTY_OUTPUT_BATCH_WINDOW,
                        PTY_OUTPUT_BATCH_MAX_BYTES,
                        |batch| {
                            let seq = if let Ok(mut guard) = scrollback.lock() {
                                guard.append(&batch)
                            } else {
                                0
                            };
                            if let Some(ref s) = sink {
                                s.emit(
                                    "pty-output",
                                    json!({
                                        "ptyId": pty_id,
                                        "sessionId": session_id,
                                        "data": batch,
                                        "seq": seq,
                                    }),
                                );
                            }
                        },
                    );
                })
                .map_err(|e| format!("Failed to spawn PTY coalescer thread: {}", e))?;

            std::thread::Builder::new()
                .name(format!("helix-pty-read-{}", pty_id_short))
                .spawn(move || {
                    let mut buf = [0u8; 4096];
                    let mut pending_utf8 = Vec::new();
                    loop {
                        match reader.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                let text = decode_utf8_streaming(&mut pending_utf8, &buf[..n]);
                                if text.is_empty() {
                                    continue;
                                }
                                if chunk_tx.send(text).is_err() {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    if !pending_utf8.is_empty() {
                        let tail = String::from_utf8_lossy(&pending_utf8).to_string();
                        if !tail.is_empty() {
                            let _ = chunk_tx.send(tail);
                        }
                    }
                })
                .map_err(|e| format!("Failed to spawn PTY reader thread: {}", e))?;
        }

        // Child exit waiter thread: updates running/exit_code and emits "pty-exit".
        {
            let pty_id = id.clone();
            let session_id = options.session_id.clone();
            let info = info_arc;
            let sink = event_sink;
            std::thread::Builder::new()
                .name(format!("helix-pty-wait-{}", &pty_id[..8.min(pty_id.len())]))
                .spawn(move || {
                    let status = child.wait().ok();
                    let exit_code = status.as_ref().map(|s| s.exit_code() as i32);
                    let signal: Option<String> = None;
                    if let Ok(mut guard) = info.lock() {
                        guard.running = false;
                        guard.exit_code = exit_code;
                    }
                    if let Some(ref s) = sink {
                        s.emit(
                            "pty-exit",
                            json!({
                                "ptyId": pty_id,
                                "sessionId": session_id,
                                "exitCode": exit_code,
                                "signal": signal,
                            }),
                        );
                    }
                })
                .map_err(|e| format!("Failed to spawn PTY waiter thread: {}", e))?;
        }

        Ok(initial_info)
    }

    pub fn list(&self, session_id: Option<&str>) -> Result<Vec<PtySessionInfo>, String> {
        let map = self
            .sessions
            .lock()
            .map_err(|_| "PTY manager lock poisoned".to_string())?;
        let mut items: Vec<PtySessionInfo> = map
            .values()
            .filter_map(|pty| pty.info.lock().ok().map(|g| g.clone()))
            .filter(|info| match session_id {
                Some(sid) => info.session_id.as_deref() == Some(sid),
                None => true,
            })
            .collect();
        items.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
        Ok(items)
    }

    pub fn get(&self, pty_id: &str) -> Result<PtySessionInfo, String> {
        let pty = {
            let map = self
                .sessions
                .lock()
                .map_err(|_| "PTY manager lock poisoned".to_string())?;
            map.get(pty_id)
                .cloned()
                .ok_or_else(|| format!("Unknown ptyId: {}", pty_id))?
        };
        let guard = pty
            .info
            .lock()
            .map_err(|_| "PTY info lock poisoned".to_string())?;
        Ok(guard.clone())
    }

    pub fn write(&self, pty_id: &str, data: &str) -> Result<(), String> {
        let pty = {
            let map = self
                .sessions
                .lock()
                .map_err(|_| "PTY manager lock poisoned".to_string())?;
            map.get(pty_id)
                .cloned()
                .ok_or_else(|| format!("Unknown ptyId: {}", pty_id))?
        };
        let mut writer_guard = pty
            .writer
            .lock()
            .map_err(|_| "PTY writer lock poisoned".to_string())?;
        let writer = writer_guard
            .as_mut()
            .ok_or_else(|| format!("PTY {} is closed", pty_id))?;
        writer
            .write_all(data.as_bytes())
            .map_err(|e| format!("Failed to write to PTY {}: {}", pty_id, e))?;
        writer
            .flush()
            .map_err(|e| format!("Failed to flush PTY {}: {}", pty_id, e))?;
        Ok(())
    }

    pub fn resize(&self, pty_id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let cols = cols.clamp(2, 1000);
        let rows = rows.clamp(1, 500);
        let pty = {
            let map = self
                .sessions
                .lock()
                .map_err(|_| "PTY manager lock poisoned".to_string())?;
            map.get(pty_id)
                .cloned()
                .ok_or_else(|| format!("Unknown ptyId: {}", pty_id))?
        };
        let master_guard = pty
            .master
            .lock()
            .map_err(|_| "PTY master lock poisoned".to_string())?;
        let master = master_guard
            .as_ref()
            .ok_or_else(|| format!("PTY {} is closed", pty_id))?;
        master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("Failed to resize PTY {}: {}", pty_id, e))?;
        if let Ok(mut info) = pty.info.lock() {
            info.cols = cols;
            info.rows = rows;
        }
        Ok(())
    }

    pub fn get_scrollback(&self, pty_id: &str) -> Result<PtyScrollback, String> {
        let pty = {
            let map = self
                .sessions
                .lock()
                .map_err(|_| "PTY manager lock poisoned".to_string())?;
            map.get(pty_id)
                .cloned()
                .ok_or_else(|| format!("Unknown ptyId: {}", pty_id))?
        };
        let info = pty
            .info
            .lock()
            .map_err(|_| "PTY info lock poisoned".to_string())?
            .clone();
        let sb = pty
            .scrollback
            .lock()
            .map_err(|_| "PTY scrollback lock poisoned".to_string())?;
        Ok(PtyScrollback {
            pty_id: info.id,
            data: String::from_utf8_lossy(&sb.buffer.bytes).to_string(),
            seq: sb.seq,
            truncated: sb.buffer.truncated,
            running: info.running,
            exit_code: info.exit_code,
        })
    }

    pub fn close(&self, pty_id: &str) -> Result<(), String> {
        let removed = {
            let mut map = self
                .sessions
                .lock()
                .map_err(|_| "PTY manager lock poisoned".to_string())?;
            map.remove(pty_id)
        };
        let Some(pty) = removed else {
            return Err(format!("Unknown ptyId: {}", pty_id));
        };
        pty.terminate();
        Ok(())
    }

    pub fn close_for_session(&self, session_id: &str) -> usize {
        let to_close: Vec<Arc<ManagedPty>> = {
            let Ok(mut map) = self.sessions.lock() else {
                return 0;
            };
            let keys: Vec<String> = map
                .iter()
                .filter_map(|(k, pty)| {
                    let matches = pty
                        .info
                        .lock()
                        .ok()
                        .map(|i| i.session_id.as_deref() == Some(session_id))
                        .unwrap_or(false);
                    if matches {
                        Some(k.clone())
                    } else {
                        None
                    }
                })
                .collect();
            keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        };
        let count = to_close.len();
        for pty in to_close {
            pty.terminate();
        }
        count
    }
}
