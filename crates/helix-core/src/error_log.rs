use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitStatus;
use std::sync::Mutex;

use chrono::Utc;
use serde::Serialize;

/// Default maximum size (in bytes) of a single persistent error log file before rotation (2 MB).
pub const DEFAULT_MAX_LOG_FILE_BYTES: u64 = 2 * 1024 * 1024;

/// Default number of rotated backup log files to retain (total max disk usage ~6 MB).
pub const DEFAULT_MAX_ROTATED_FILES: usize = 2;

/// Maximum serialized byte length of a single log entry line (4 KB).
const MAX_LOG_ENTRY_BYTES: usize = 4096;

/// Actionable user-facing hint shown when a disk-full / ENOSPC condition is detected.
pub const DISK_FULL_HINT: &str =
    "Hint: Your disk appears to be full (out of free space). Free up disk space and retry.";

/// Check whether a `std::io::Error` indicates an out-of-disk-space condition
/// (`StorageFull`, POSIX `ENOSPC` / errno 28, Windows `ERROR_DISK_FULL` / 112 or `ERROR_HANDLE_DISK_FULL` / 39).
pub fn is_disk_full_io_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::StorageFull {
        return true;
    }
    if let Some(code) = err.raw_os_error() {
        #[cfg(windows)]
        if code == 112 || code == 39 {
            return true;
        }
        #[cfg(unix)]
        if code == 28 {
            return true;
        }
        let _ = code;
    }
    is_disk_full_text(&err.to_string())
}

/// Check whether an arbitrary error message or agent stderr snippet indicates a disk-full condition.
pub fn is_disk_full_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("enospc")
        || lower.contains("no space left on device")
        || lower.contains("no space on device")
        || lower.contains("not enough space on the disk")
        || lower.contains("disk is full")
        || lower.contains("disk full")
        || lower.contains("sqlite_full")
        || lower.contains("database or disk is full")
        || lower.contains("os error 112")
        || lower.contains("win32 error 112")
        || lower.contains("errno 28")
}

/// Return `Some(DISK_FULL_HINT)` if `text` contains a disk-full indicator (and does not already include the hint).
pub fn disk_full_hint_for_text(text: &str) -> Option<&'static str> {
    if is_disk_full_text(text) && !text.contains(DISK_FULL_HINT) {
        Some(DISK_FULL_HINT)
    } else {
        None
    }
}

/// Strip simple ANSI CSI escape sequences (e.g. `\x1b[31m`) so stderr snippets stay readable in UI alerts.
pub fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Truncate a string safely at a UTF-8 character boundary to at most `max_chars` characters.
fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let keep = max_chars.saturating_sub(3);
    let mut out: String = s.chars().take(keep).collect();
    out.push_str("...");
    out
}

/// Summarize the last `max_lines` non-empty trimmed stderr lines into a concise, single-line snippet
/// capped at `max_chars` characters.
pub fn summarize_stderr_lines(
    lines: &[String],
    max_lines: usize,
    max_chars: usize,
) -> Option<String> {
    if max_lines == 0 || max_chars == 0 {
        return None;
    }
    let cleaned: Vec<String> = lines
        .iter()
        .map(|l| strip_ansi_codes(l).trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let start = cleaned.len().saturating_sub(max_lines);
    let joined = cleaned[start..].join(" | ");
    Some(truncate_chars(&joined, max_chars))
}

/// Format a child process `ExitStatus` into a human-readable string (including signal on Unix
/// or hex NTSTATUS on Windows when applicable).
pub fn format_process_exit_status(status: &ExitStatus) -> String {
    if let Some(code) = status.code() {
        #[cfg(windows)]
        {
            // Negative / high-bit Windows exit codes are often NTSTATUS values (e.g. 0xC0000005).
            if code < 0 {
                return format!("exit code {} (0x{:08X})", code, code as u32);
            }
        }
        return format!("exit code {}", code);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return format!("terminated by signal {}", sig);
        }
    }
    status.to_string()
}

/// Format a rich, actionable ACP error message with phase context, exit status, stderr snippet,
/// disk-full hint (when detected), and optional persistent error log path.
pub fn format_acp_diagnostic_error(
    phase: &str,
    agent_name: Option<&str>,
    base_error: &str,
    exit_status: Option<&str>,
    stderr_snippet: Option<&str>,
    log_path: Option<&Path>,
) -> String {
    let prefix = match agent_name.map(str::trim).filter(|s| !s.is_empty()) {
        Some(name) => format!("ACP {} failed for '{}'", phase, name),
        None => format!("ACP {} failed", phase),
    };

    let base_trimmed = base_error.trim();
    let mut parts: Vec<String> = Vec::new();
    if base_trimmed.is_empty() {
        parts.push(prefix);
    } else if base_trimmed.starts_with(&prefix) {
        parts.push(base_trimmed.to_string());
    } else {
        parts.push(format!("{}: {}", prefix, base_trimmed));
    }

    if let Some(status) = exit_status.map(str::trim).filter(|s| !s.is_empty()) {
        if !parts[0].contains(status) {
            parts.push(format!("Process status: {}", status));
        }
    }

    if let Some(stderr) = stderr_snippet.map(str::trim).filter(|s| !s.is_empty()) {
        if !parts[0].contains(stderr) {
            parts.push(format!("Agent stderr: {}", stderr));
        }
    }

    let combined = parts.join(" — ");
    let mut final_msg = combined;
    if let Some(hint) = disk_full_hint_for_text(&final_msg) {
        final_msg.push('\n');
        final_msg.push_str(hint);
    }

    if let Some(path) = log_path {
        let path_str = path.display().to_string();
        if !final_msg.contains(&path_str) {
            final_msg.push_str(&format!("\nDetails logged to: {}", path_str));
        }
    }

    final_msg
}

/// Structured persistent error log entry written as compact JSONL to `helix-errors.log`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistentErrorEntry {
    pub timestamp: String,
    pub level: String,
    pub category: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_status: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stderr_snippet: Option<String>,
}

impl PersistentErrorEntry {
    pub fn acp_error(
        phase: impl Into<String>,
        session_id: Option<String>,
        agent_id: Option<String>,
        agent_name: Option<String>,
        exit_status: Option<String>,
        message: impl Into<String>,
        stderr_snippet: Option<String>,
    ) -> Self {
        Self {
            timestamp: Utc::now().to_rfc3339(),
            level: "ERROR".to_string(),
            category: "acp".to_string(),
            phase: Some(phase.into()),
            session_id,
            agent_id,
            agent_name,
            exit_status,
            message: message.into(),
            stderr_snippet,
        }
    }

    pub fn backend_error(
        category: impl Into<String>,
        phase: Option<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            timestamp: Utc::now().to_rfc3339(),
            level: "ERROR".to_string(),
            category: category.into(),
            phase,
            session_id: None,
            agent_id: None,
            agent_name: None,
            exit_status: None,
            message: message.into(),
            stderr_snippet: None,
        }
    }
}

/// Lightweight, size-bounded, rotating file logger for persistent backend & ACP error diagnostics.
///
/// All I/O errors (e.g. disk full, read-only directory) are gracefully ignored so logging itself
/// can never crash the app or worsen an out-of-space failure.
pub struct PersistentErrorLogger {
    path: PathBuf,
    max_file_bytes: u64,
    max_rotated_files: usize,
    write_lock: Mutex<()>,
}

impl PersistentErrorLogger {
    pub fn from_data_dir(data_dir: &Path) -> Self {
        Self::new(
            data_dir.join("logs").join("helix-errors.log"),
            DEFAULT_MAX_LOG_FILE_BYTES,
            DEFAULT_MAX_ROTATED_FILES,
        )
    }

    pub fn new(path: PathBuf, max_file_bytes: u64, max_rotated_files: usize) -> Self {
        Self {
            path,
            max_file_bytes: max_file_bytes.max(1024),
            max_rotated_files,
            write_lock: Mutex::new(()),
        }
    }

    pub fn log_path(&self) -> &Path {
        &self.path
    }

    /// Append a structured JSONL error entry, rotating the log file if it would exceed
    /// `max_file_bytes`. Silently ignores any filesystem errors.
    pub fn log_entry(&self, entry: &PersistentErrorEntry) {
        let Ok(mut line) = serde_json::to_string(entry) else {
            return;
        };
        if line.len() > MAX_LOG_ENTRY_BYTES {
            // Re-serialize a truncated fallback so output remains valid JSONL.
            let truncated_entry = PersistentErrorEntry {
                timestamp: entry.timestamp.clone(),
                level: entry.level.clone(),
                category: entry.category.clone(),
                phase: entry.phase.clone(),
                session_id: entry.session_id.clone(),
                agent_id: entry.agent_id.clone(),
                agent_name: entry.agent_name.clone(),
                exit_status: entry.exit_status.clone(),
                message: truncate_chars(&entry.message, 1500),
                stderr_snippet: entry
                    .stderr_snippet
                    .as_deref()
                    .map(|s| truncate_chars(s, 800)),
            };
            match serde_json::to_string(&truncated_entry) {
                Ok(s) => line = s,
                Err(_) => return,
            }
        }
        line.push('\n');

        let Ok(_guard) = self.write_lock.lock() else {
            return;
        };

        if let Some(parent) = self.path.parent() {
            if fs::create_dir_all(parent).is_err() {
                return;
            }
        }

        if let Ok(meta) = fs::metadata(&self.path) {
            if meta.len().saturating_add(line.len() as u64) > self.max_file_bytes {
                self.rotate_locked();
            }
        }

        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
        {
            let _ = file.write_all(line.as_bytes());
        }
    }

    fn rotated_path(&self, index: usize) -> PathBuf {
        let mut os = self.path.as_os_str().to_os_string();
        os.push(format!(".{}", index));
        PathBuf::from(os)
    }

    fn rotate_locked(&self) {
        if self.max_rotated_files == 0 {
            let _ = fs::remove_file(&self.path);
            return;
        }
        let oldest = self.rotated_path(self.max_rotated_files);
        let _ = fs::remove_file(&oldest);

        for idx in (1..self.max_rotated_files).rev() {
            let src = self.rotated_path(idx);
            let dst = self.rotated_path(idx + 1);
            if src.exists() {
                let _ = fs::rename(&src, &dst);
            }
        }

        if self.path.exists() {
            let _ = fs::rename(&self.path, self.rotated_path(1));
        }
    }
}
