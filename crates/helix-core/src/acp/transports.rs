use async_trait::async_trait;
use eventsource_client::Client as EventSourceClient;
use futures::{SinkExt, StreamExt};
use serde_json::Value;
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, Command};
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

pub type Result<T> = std::result::Result<T, TransportError>;

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("reqwest error: {0}")]
    Reqwest(#[from] reqwest::Error),
    #[error("websocket error: {0}")]
    WebSocket(#[from] tokio_tungstenite::tungstenite::Error),
    #[error("eventsource error: {0}")]
    EventSource(String),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("no response from agent")]
    NoResponse,
    #[error("no response from agent: {0}")]
    NoResponseDetails(String),
    #[error("response id mismatch")]
    IdMismatch,
    #[error("agent error: {0}")]
    Agent(String),
    #[error("transport closed")]
    Closed,
}

pub type ServerRequestFuture =
    Pin<Box<dyn Future<Output = std::result::Result<Value, (i32, String)>> + Send>>;
pub type ServerRequestHandler = Arc<dyn Fn(String, Value) -> ServerRequestFuture + Send + Sync>;
pub type TrafficLogger = Arc<dyn Fn(&str, &str) + Send + Sync>;
pub type StderrCallback = Arc<dyn Fn(String) + Send + Sync>;

#[async_trait]
pub trait Transport: Send + Sync {
    /// Send a one-way JSON-RPC message (request or notification).
    async fn send(&self, message: String) -> Result<()>;

    /// Receive the next incoming JSON-RPC message or notification.
    async fn recv(&self) -> Result<Option<String>>;

    /// Send a request and block until the matching response is received.
    /// For HTTP/SSE this is a direct POST/response; for bidirectional
    /// transports it sends and then loops `recv` until the id matches.
    async fn request_response(&self, request: String) -> Result<String>;

    /// Send a request and forward any intermediate notifications to `on_notification`
    /// while waiting for the matching response.
    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String>;

    /// Send a request, forward notifications, handle server-to-client requests,
    /// and optionally log all traffic.
    async fn request_response_with_handlers(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
        on_server_request: Option<ServerRequestHandler>,
        on_traffic: Option<TrafficLogger>,
    ) -> Result<String>;

    async fn close(&self) -> Result<()>;

    /// Optional resolved upstream session ID (for transports that upgrade a
    /// placeholder session ID on first prompt, e.g. Devin Cloud REST launch).
    fn resolved_session_id(&self) -> Option<String> {
        None
    }

    /// Optional auto-discovered organization ID (e.g. Devin Cloud `org_id` from `session/new`).
    fn resolved_org_id(&self) -> Option<String> {
        None
    }

    /// Optional broadcast subscription for unsolicited background JSON-RPC frames
    /// (used by cloud transports like Devin Cloud to stream external web/Slack turns).
    fn subscribe_background_frames(&self) -> Option<tokio::sync::broadcast::Receiver<String>> {
        None
    }

    /// Optional best-effort process/transport diagnostics `(exit_status, stderr_snippet)`
    /// collected when a request fails or times out.
    async fn recent_diagnostics(&self) -> Option<(Option<String>, Option<String>)> {
        None
    }
}

fn extract_id(message: &str) -> Option<u64> {
    serde_json::from_str::<Value>(message)
        .ok()
        .and_then(|v| v.get("id").and_then(|id| id.as_u64()))
}

fn is_response_for_id(message: &str, req_id: u64) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(message) else {
        return false;
    };
    v.get("id").and_then(|id| id.as_u64()) == Some(req_id) && v.get("method").is_none()
}

fn extract_server_request(message: &str) -> Option<(String, Value, Value)> {
    let v = serde_json::from_str::<Value>(message).ok()?;
    let method = v.get("method")?.as_str()?.to_string();
    let id = v.get("id")?.clone();
    let params = v.get("params").cloned().unwrap_or(Value::Null);
    Some((method, id, params))
}

fn json_rpc_result_reply(id: Value, result: Value) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
    .to_string()
}

fn json_rpc_error_reply(id: Value, code: i32, message: String) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message
        }
    })
    .to_string()
}

fn unsupported_client_method_error(id: Value) -> String {
    json_rpc_error_reply(id, -32601, "Client method not supported".to_string())
}

// ---------------------------------------------------------------------------
// stdio transport
// ---------------------------------------------------------------------------

#[cfg(windows)]
pub(crate) mod win_job {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::os::windows::io::RawHandle;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn TerminateJobObject(h_job: *mut c_void, u_exit_code: u32) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    /// RAII wrapper around a Windows Job Object configured with
    /// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Dropping or terminating this handle
    /// asks the Windows kernel to terminate the assigned process and all of its
    /// descendant processes (e.g., grandchild `node.exe` stdio MCP servers).
    pub struct WindowsJobObject {
        handle: *mut c_void,
    }

    // SAFETY: Windows kernel HANDLEs are process-wide and safe to send/share across threads
    // when access is synchronized (e.g., via Mutex or owned exclusively on Drop).
    unsafe impl Send for WindowsJobObject {}
    unsafe impl Sync for WindowsJobObject {}

    impl WindowsJobObject {
        pub fn attach_to_process(process_handle: RawHandle) -> Option<Self> {
            unsafe {
                let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok_info = SetInformationJobObject(
                    job,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &info as *const _ as *const c_void,
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
                if ok_info == 0 {
                    CloseHandle(job);
                    return None;
                }
                let ok_assign = AssignProcessToJobObject(job, process_handle as *mut c_void);
                if ok_assign == 0 {
                    CloseHandle(job);
                    return None;
                }
                Some(Self { handle: job })
            }
        }

        pub fn terminate(&self) {
            if !self.handle.is_null() {
                unsafe {
                    let _ = TerminateJobObject(self.handle, 1);
                }
            }
        }

        /// Clears `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so dropping the handle does not
        /// terminate processes that are still in the job after a normal command exit.
        pub fn clear_kill_on_close(&self) {
            if self.handle.is_null() {
                return;
            }
            unsafe {
                let mut info = JobObjectExtendedLimitInformation::default();
                info.basic_limit_information.limit_flags = 0;
                let _ = SetInformationJobObject(
                    self.handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &info as *const _ as *const c_void,
                    size_of::<JobObjectExtendedLimitInformation>() as u32,
                );
            }
        }
    }

    impl Drop for WindowsJobObject {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    let _ = CloseHandle(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

pub struct StdioTransport {
    command_label: String,
    child: Arc<Mutex<Child>>,
    stdin: Arc<Mutex<ChildStdin>>,
    stdout_rx: Arc<Mutex<mpsc::UnboundedReceiver<std::io::Result<String>>>>,
    stderr_lines: Arc<Mutex<Vec<String>>>,
    stderr_done_rx: tokio::sync::watch::Receiver<bool>,
    #[cfg(windows)]
    job: Arc<Mutex<Option<win_job::WindowsJobObject>>>,
    #[cfg(windows)]
    child_pid: Option<u32>,
    #[cfg(windows)]
    closed: std::sync::atomic::AtomicBool,
}

#[cfg(windows)]
impl Drop for StdioTransport {
    fn drop(&mut self) {
        if self.closed.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let mut had_job = false;
        if let Ok(mut guard) = self.job.try_lock() {
            if let Some(job) = guard.take() {
                job.terminate();
                drop(job);
                had_job = true;
            }
        }
        if !had_job {
            if let Some(pid) = self.child_pid {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                let _ = std::process::Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .creation_flags(CREATE_NO_WINDOW)
                    .spawn();
            }
        }
    }
}

pub fn resolve_command_in_dirs(
    command: &str,
    search_dirs: &[std::path::PathBuf],
    extensions: &[&str],
) -> Option<std::path::PathBuf> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }

    let direct = std::path::Path::new(trimmed);
    let has_separator =
        trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains(':');
    if has_separator {
        if direct.is_file() {
            return Some(direct.to_path_buf());
        }
        if direct.extension().is_none() {
            for ext in extensions {
                let candidate = std::path::PathBuf::from(format!("{}{}", trimmed, ext));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
        return None;
    }

    let has_ext = direct.extension().is_some();
    for dir in search_dirs {
        if has_ext {
            let candidate = dir.join(trimmed);
            if candidate.is_file() {
                return Some(candidate);
            }
        } else {
            for ext in extensions {
                let candidate = dir.join(format!("{}{}", trimmed, ext));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
            let bare = dir.join(trimmed);
            if bare.is_file() {
                return Some(bare);
            }
        }
    }

    None
}

/// Parse a Node version directory name like `"v22.14.0"` or `"20.11.0"` into `(major, minor, patch)`
/// so semver comparison picks `v22.5.0` over `v9.9.0` and `v20.11.0` over `v20.9.0`.
fn parse_node_version_tuple(name: &str) -> Option<(u64, u64, u64)> {
    let trimmed = name.trim().trim_start_matches(['v', 'V']);
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let patch_raw = parts.next().unwrap_or("0");
    let patch_digits: String = patch_raw.chars().take_while(|c| c.is_ascii_digit()).collect();
    let patch = patch_digits.parse::<u64>().unwrap_or(0);
    Some((major, minor, patch))
}

/// Expand Windows-style `%ENVVAR%` tokens using the provided lookup function.
/// Unknown variables are preserved verbatim (matching Windows `ExpandEnvironmentStrings`).
pub fn expand_windows_env_vars<F>(raw: &str, lookup: F) -> String
where
    F: Fn(&str) -> Option<String>,
{
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 1..];
        if let Some(end) = after_start.find('%') {
            let var_name = &after_start[..end];
            if !var_name.is_empty()
                && !var_name.contains([';', '/', '\\', '\r', '\n'])
            {
                if let Some(val) = lookup(var_name) {
                    out.push_str(&val);
                    rest = &after_start[end + 1..];
                    continue;
                }
            }
            out.push('%');
            out.push_str(var_name);
            out.push('%');
            rest = &after_start[end + 1..];
        } else {
            out.push('%');
            rest = after_start;
        }
    }
    out.push_str(rest);
    out
}

/// Pure, cross-platform testable list of common Windows Node.js / runtime tool directories.
pub fn default_windows_search_dirs<F>(env_lookup: F) -> Vec<std::path::PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    let mut dirs = Vec::new();
    let mut push_non_empty = |p: std::path::PathBuf| {
        if !p.as_os_str().is_empty() {
            dirs.push(p);
        }
    };

    if let Some(pf) = env_lookup("ProgramFiles").or_else(|| env_lookup("PROGRAMFILES")) {
        if !pf.trim().is_empty() {
            let pf = std::path::PathBuf::from(pf);
            push_non_empty(pf.join("nodejs"));
            push_non_empty(pf.join("Antigravity").join("bin"));
        }
    }
    push_non_empty(std::path::PathBuf::from(r"C:\Program Files\nodejs"));

    if let Some(pf86) = env_lookup("ProgramFiles(x86)") {
        if !pf86.trim().is_empty() {
            push_non_empty(std::path::PathBuf::from(pf86).join("nodejs"));
        }
    }
    if let Some(local_app) = env_lookup("LOCALAPPDATA") {
        if !local_app.trim().is_empty() {
            let local_app = std::path::PathBuf::from(local_app);
            push_non_empty(local_app.join("Programs").join("nodejs"));
            push_non_empty(local_app.join("Volta").join("bin"));
            push_non_empty(local_app.join("Programs").join("opencode"));
            push_non_empty(local_app.join("agy").join("bin"));
            push_non_empty(local_app.join("Programs").join("Antigravity").join("bin"));
        }
    }
    if let Some(appdata) = env_lookup("APPDATA") {
        if !appdata.trim().is_empty() {
            push_non_empty(std::path::PathBuf::from(appdata).join("npm"));
        }
    }
    if let Some(nvm_symlink) = env_lookup("NVM_SYMLINK") {
        let trimmed = nvm_symlink.trim();
        if !trimmed.is_empty() {
            push_non_empty(std::path::PathBuf::from(trimmed));
        }
    }
    if let Some(profile) = env_lookup("USERPROFILE") {
        if !profile.trim().is_empty() {
            let home = std::path::PathBuf::from(profile);
            push_non_empty(home.join(".volta").join("bin"));
            push_non_empty(home.join("scoop").join("shims"));
            push_non_empty(home.join(".bun").join("bin"));
            push_non_empty(home.join(".opencode").join("bin"));
            push_non_empty(home.join(".local").join("bin"));
            push_non_empty(home.join(".cargo").join("bin"));
            push_non_empty(home.join("AppData").join("Roaming").join("npm"));
        }
    }

    dirs
}

pub fn default_posix_search_dirs(home: Option<&std::path::Path>) -> Vec<std::path::PathBuf> {
    let mut dirs = vec![
        std::path::PathBuf::from("/opt/homebrew/bin"),
        std::path::PathBuf::from("/opt/homebrew/sbin"),
        std::path::PathBuf::from("/usr/local/bin"),
        std::path::PathBuf::from("/usr/local/sbin"),
        std::path::PathBuf::from("/usr/bin"),
        std::path::PathBuf::from("/bin"),
        std::path::PathBuf::from("/usr/sbin"),
        std::path::PathBuf::from("/sbin"),
        std::path::PathBuf::from("/snap/bin"),
    ];

    if let Some(h) = home {
        dirs.push(h.join(".local").join("bin"));
        dirs.push(h.join(".opencode").join("bin"));
        dirs.push(h.join(".bun").join("bin"));
        dirs.push(h.join(".cargo").join("bin"));
        dirs.push(h.join(".volta").join("bin"));
        dirs.push(h.join(".fnm").join("aliases").join("default").join("bin"));
        dirs.push(h.join(".fnm").join("current").join("bin"));
        dirs.push(h.join(".asdf").join("shims"));
        dirs.push(h.join(".mise").join("shims"));
        dirs.push(h.join(".npm-global").join("bin"));
        dirs.push(h.join("go").join("bin"));

        let nvm_versions = h.join(".nvm").join("versions").join("node");
        if let Ok(entries) = std::fs::read_dir(&nvm_versions) {
            let mut version_bins: Vec<(Option<(u64, u64, u64)>, String, std::path::PathBuf)> =
                entries
                    .filter_map(|e| {
                        let entry = e.ok()?;
                        let name = entry.file_name().to_string_lossy().to_string();
                        let bin = entry.path().join("bin");
                        if bin.is_dir() {
                            Some((parse_node_version_tuple(&name), name, bin))
                        } else {
                            None
                        }
                    })
                    .collect();
            version_bins.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
            if let Some((_, _, latest)) = version_bins.pop() {
                dirs.push(latest);
            }
        }
    }

    dirs
}

pub fn merge_path_dirs(
    existing_path: Option<&std::ffi::OsStr>,
    extra_dirs: &[std::path::PathBuf],
) -> std::ffi::OsString {
    let mut merged: Vec<std::path::PathBuf> = existing_path
        .map(|p| std::env::split_paths(p).filter(|d| !d.as_os_str().is_empty()).collect())
        .unwrap_or_default();

    for dir in extra_dirs {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let already_present = merged.iter().any(|existing| {
            #[cfg(windows)]
            {
                existing
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&dir.to_string_lossy())
            }
            #[cfg(not(windows))]
            {
                existing == dir
            }
        });
        if !already_present {
            merged.push(dir.clone());
        }
    }

    std::env::join_paths(&merged)
        .unwrap_or_else(|_| existing_path.map(|p| p.to_os_string()).unwrap_or_default())
}

#[cfg(windows)]
fn platform_extra_search_dirs() -> Vec<std::path::PathBuf> {
    default_windows_search_dirs(|key| std::env::var(key).ok())
}

#[cfg(not(windows))]
fn platform_extra_search_dirs() -> Vec<std::path::PathBuf> {
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    default_posix_search_dirs(home.as_deref())
}

/// Returns a `PATH` value combining `override_path` (or the current process `PATH`)
/// with standard platform tool directories that exist on disk. This ensures child
/// processes spawned from macOS `.app` bundles or Linux desktop launchers can find
/// tools like `node`, `npx`, `uv`, `git`, and Homebrew/user-local binaries.
pub fn enriched_process_path(override_path: Option<&str>) -> Option<std::ffi::OsString> {
    let base: Option<std::ffi::OsString> = override_path
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os("PATH"));
    let mut extra_dirs = platform_extra_search_dirs();
    extra_dirs.extend(crate::acp::discovery::enriched_search_dirs());
    let existing_extras: Vec<std::path::PathBuf> = extra_dirs
        .into_iter()
        .filter(|d| d.is_dir())
        .collect();
    let merged = merge_path_dirs(base.as_deref(), &existing_extras);
    if merged.is_empty() {
        None
    } else {
        Some(merged)
    }
}

fn resolve_stdio_command(command: &str) -> String {
    if let Some(found) = crate::acp::discovery::resolve_executable_path(command) {
        return found.to_string_lossy().to_string();
    }

    command.to_string()
}

impl StdioTransport {
    pub async fn spawn(
        command: String,
        args: Vec<String>,
        working_dir: Option<String>,
    ) -> Result<Self> {
        Self::spawn_with_stderr(command, args, working_dir, None).await
    }

    pub async fn spawn_with_stderr(
        command: String,
        args: Vec<String>,
        working_dir: Option<String>,
        on_stderr: Option<StderrCallback>,
    ) -> Result<Self> {
        Self::spawn_with_env(command, args, working_dir, HashMap::new(), on_stderr).await
    }

    pub async fn spawn_with_env(
        command: String,
        args: Vec<String>,
        working_dir: Option<String>,
        env: HashMap<String, String>,
        on_stderr: Option<StderrCallback>,
    ) -> Result<Self> {
        let override_path = env
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .map(|(_, v)| v.clone());
        let command_for_resolve = command.clone();
        let override_path_for_resolve = override_path.clone();
        let (resolved_command, enriched_path) = tokio::task::spawn_blocking(move || {
            let resolved = resolve_stdio_command(&command_for_resolve);
            let path = enriched_process_path(override_path_for_resolve.as_deref());
            (resolved, path)
        })
        .await
        .unwrap_or_else(|_| (command.clone(), None));
        let command_label = resolved_command.clone();
        let mut cmd = Command::new(&resolved_command);
        cmd.args(args)
            .envs(env)
            .kill_on_drop(true)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        if let Some(enriched_path) = enriched_path {
            cmd.env("PATH", enriched_path);
        }

        let working_dir_for_err = working_dir.clone();
        if let Some(dir) = working_dir {
            if !dir.trim().is_empty() {
                cmd.current_dir(dir);
            }
        }

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|io_err| {
            let mut msg = format!(
                "failed to spawn agent command '{}': {}",
                command_label, io_err
            );
            if let Some(ref dir) = working_dir_for_err {
                if !dir.trim().is_empty() {
                    msg.push_str(&format!(" (cwd: {})", dir));
                }
            }
            if crate::error_log::is_disk_full_io_error(&io_err) {
                msg.push('\n');
                msg.push_str(crate::error_log::DISK_FULL_HINT);
            }
            TransportError::Agent(msg)
        })?;

        #[cfg(windows)]
        let child_pid = child.id();
        #[cfg(windows)]
        let job = child
            .raw_handle()
            .and_then(win_job::WindowsJobObject::attach_to_process);

        let stdin = child.stdin.take().ok_or(TransportError::Closed)?;
        let stdout = child.stdout.take().ok_or(TransportError::Closed)?;
        let stderr_lines = Arc::new(Mutex::new(Vec::new()));
        let (stderr_done_tx, stderr_done_rx) = tokio::sync::watch::channel(false);

        let (stdout_tx, stdout_rx) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line).await {
                    Ok(0) => break,
                    Ok(_) => {
                        line.truncate(line.trim_end().len());
                        if stdout_tx.send(Ok(line)).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = stdout_tx.send(Err(e));
                        break;
                    }
                }
            }
        });

        // Forward stderr to the Tauri log and keep recent lines for error diagnostics.
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(log_stderr(
                stderr,
                stderr_lines.clone(),
                on_stderr,
                stderr_done_tx,
            ));
        } else {
            let _ = stderr_done_tx.send(true);
        }

        Ok(Self {
            command_label,
            child: Arc::new(Mutex::new(child)),
            stdin: Arc::new(Mutex::new(stdin)),
            stdout_rx: Arc::new(Mutex::new(stdout_rx)),
            stderr_lines,
            stderr_done_rx,
            #[cfg(windows)]
            job: Arc::new(Mutex::new(job)),
            #[cfg(windows)]
            child_pid,
            #[cfg(windows)]
            closed: std::sync::atomic::AtomicBool::new(false),
        })
    }

    async fn collect_exit_diagnostics(&self, wait_for_exit: bool) -> (Option<String>, Option<String>) {
        // Give the async stderr reader task a brief window to finish draining buffered lines
        // written right before the child exited.
        let mut done_rx = self.stderr_done_rx.clone();
        if !*done_rx.borrow() {
            let _ = tokio::time::timeout(
                std::time::Duration::from_millis(150),
                done_rx.wait_for(|&done| done),
            )
            .await;
        }

        let exit_status = {
            let mut child = self.child.lock().await;
            match child.try_wait() {
                Ok(Some(status)) => Some(crate::error_log::format_process_exit_status(&status)),
                Ok(None) if wait_for_exit => {
                    match tokio::time::timeout(
                        std::time::Duration::from_millis(150),
                        child.wait(),
                    )
                    .await
                    {
                        Ok(Ok(status)) => {
                            Some(crate::error_log::format_process_exit_status(&status))
                        }
                        _ => None,
                    }
                }
                _ => None,
            }
        };

        let stderr_snippet = {
            let lines = self.stderr_lines.lock().await;
            crate::error_log::summarize_stderr_lines(&lines, 5, 600)
        };

        (exit_status, stderr_snippet)
    }

    fn format_disconnect_detail(
        &self,
        io_context: Option<&str>,
        exit_status: Option<&str>,
        stderr_snippet: Option<&str>,
    ) -> String {
        let mut detail = match (io_context, exit_status) {
            (Some(ctx), Some(status)) => format!(
                "{} (agent '{}' exited with {})",
                ctx, self.command_label, status
            ),
            (Some(ctx), None) => format!("{} (agent '{}')", ctx, self.command_label),
            (None, Some(status)) => format!(
                "agent process '{}' exited ({}) before responding",
                self.command_label, status
            ),
            (None, None) => format!(
                "agent process '{}' closed stdout without sending a response",
                self.command_label
            ),
        };
        if let Some(stderr) = stderr_snippet {
            detail.push_str(&format!("; stderr: {}", stderr));
        }
        if let Some(hint) = crate::error_log::disk_full_hint_for_text(&detail) {
            detail.push('\n');
            detail.push_str(hint);
        }
        detail
    }
}

async fn log_stderr(
    stderr: ChildStderr,
    stderr_lines: Arc<Mutex<Vec<String>>>,
    on_stderr: Option<StderrCallback>,
    done_tx: tokio::sync::watch::Sender<bool>,
) {
    let mut reader = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = reader.next_line().await {
        eprintln!("[agent stderr] {}", line);
        if let Some(cb) = &on_stderr {
            cb(line.clone());
        }
        let mut lines = stderr_lines.lock().await;
        if lines.len() >= 40 {
            lines.remove(0);
        }
        lines.push(line);
    }
    let _ = done_tx.send(true);
}

#[async_trait]
impl Transport for StdioTransport {
    async fn send(&self, message: String) -> Result<()> {
        let mut stdin = self.stdin.lock().await;
        let line = message.replace('\n', " ");
        stdin.write_all(line.as_bytes()).await?;
        stdin.write_all(b"\n").await?;
        stdin.flush().await?;
        Ok(())
    }

    async fn recv(&self) -> Result<Option<String>> {
        let mut rx = self.stdout_rx.lock().await;
        match rx.recv().await {
            Some(Ok(line)) => Ok(Some(line)),
            Some(Err(e)) => Err(TransportError::Io(e)),
            None => Ok(None),
        }
    }

    async fn request_response(&self, request: String) -> Result<String> {
        self.request_response_with_notifications(request, Box::new(|_| {}))
            .await
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
        on_server_request: Option<ServerRequestHandler>,
        on_traffic: Option<TrafficLogger>,
    ) -> Result<String> {
        let req_id = extract_id(&request).ok_or(TransportError::IdMismatch)?;
        if let Some(logger) = &on_traffic {
            logger("out", &request);
        }
        if let Err(send_err) = self.send(request).await {
            let (exit_status, stderr_snippet) = self.collect_exit_diagnostics(true).await;
            let io_ctx = format!("failed to write request to agent stdin: {}", send_err);
            let detail = self.format_disconnect_detail(
                Some(&io_ctx),
                exit_status.as_deref(),
                stderr_snippet.as_deref(),
            );
            if let Some(logger) = &on_traffic {
                logger("error", &detail);
            }
            return Err(TransportError::NoResponseDetails(detail));
        }
        loop {
            match self.recv().await {
                Ok(Some(line)) => {
                    if let Some(logger) = &on_traffic {
                        logger("in", &line);
                    }
                    if is_response_for_id(&line, req_id) {
                        return Ok(line);
                    } else if let Some((method, server_req_id, params)) =
                        extract_server_request(&line)
                    {
                        let reply = if let Some(handler) = &on_server_request {
                            match handler(method, params).await {
                                Ok(res) => json_rpc_result_reply(server_req_id, res),
                                Err((code, msg)) => {
                                    json_rpc_error_reply(server_req_id, code, msg)
                                }
                            }
                        } else {
                            unsupported_client_method_error(server_req_id)
                        };
                        if let Some(logger) = &on_traffic {
                            logger("out", &reply);
                        }
                        let _ = self.send(reply).await;
                    } else {
                        on_notification(line);
                    }
                }
                Ok(None) => {
                    let (exit_status, stderr_snippet) = self.collect_exit_diagnostics(true).await;
                    let detail = self.format_disconnect_detail(
                        None,
                        exit_status.as_deref(),
                        stderr_snippet.as_deref(),
                    );
                    if let Some(logger) = &on_traffic {
                        logger(
                            if stderr_snippet.is_some() {
                                "stderr"
                            } else {
                                "error"
                            },
                            &detail,
                        );
                    }
                    return Err(TransportError::NoResponseDetails(detail));
                }
                Err(recv_err) => {
                    let (exit_status, stderr_snippet) = self.collect_exit_diagnostics(true).await;
                    let io_ctx = format!("failed reading agent stdout: {}", recv_err);
                    let detail = self.format_disconnect_detail(
                        Some(&io_ctx),
                        exit_status.as_deref(),
                        stderr_snippet.as_deref(),
                    );
                    if let Some(logger) = &on_traffic {
                        logger("error", &detail);
                    }
                    return Err(TransportError::NoResponseDetails(detail));
                }
            }
        }
    }

    async fn recent_diagnostics(&self) -> Option<(Option<String>, Option<String>)> {
        Some(self.collect_exit_diagnostics(false).await)
    }

    async fn close(&self) -> Result<()> {
        #[cfg(windows)]
        {
            self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
            if let Some(job) = self.job.lock().await.take() {
                job.terminate();
                drop(job);
            }
        }
        let mut child = self.child.lock().await;
        #[cfg(windows)]
        if let Some(pid) = child.id() {
            // On Windows, .cmd/.bat shims (e.g. opencode.cmd, dsh.cmd, npx.cmd)
            // spawn grandchild processes via cmd.exe; child.kill() alone only
            // terminates cmd.exe and leaves grandchildren orphaned.
            let mut tk = Command::new("taskkill");
            tk.args(["/PID", &pid.to_string(), "/T", "/F"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            tk.creation_flags(CREATE_NO_WINDOW);
            let _ = tk.status().await;
        }
        let _ = child.kill().await;
        let _ = child.wait().await;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// WebSocket transport
// ---------------------------------------------------------------------------

type WsStream = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

pub struct WebSocketTransport {
    tx: Arc<Mutex<futures::stream::SplitSink<WsStream, tokio_tungstenite::tungstenite::Message>>>,
    rx: Arc<Mutex<futures::stream::SplitStream<WsStream>>>,
}

impl WebSocketTransport {
    pub async fn connect(url: String) -> Result<Self> {
        Self::connect_with_headers(url, HashMap::new()).await
    }

    pub async fn connect_with_headers(
        url: String,
        headers: HashMap<String, String>,
    ) -> Result<Self> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};

        let mut request = url.as_str().into_client_request()?;
        for (k, v) in headers {
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(k.trim().as_bytes()),
                HeaderValue::from_str(&v),
            ) {
                request.headers_mut().insert(name, val);
            }
        }
        let (ws_stream, _) = connect_async(request).await?;
        let (tx, rx) = ws_stream.split();
        Ok(Self {
            tx: Arc::new(Mutex::new(tx)),
            rx: Arc::new(Mutex::new(rx)),
        })
    }
}

#[async_trait]
impl Transport for WebSocketTransport {
    async fn send(&self, message: String) -> Result<()> {
        let mut tx = self.tx.lock().await;
        tx.send(tokio_tungstenite::tungstenite::Message::Text(message.into()))
            .await?;
        Ok(())
    }

    async fn recv(&self) -> Result<Option<String>> {
        let mut rx = self.rx.lock().await;
        loop {
            match rx.next().await {
                Some(Ok(tokio_tungstenite::tungstenite::Message::Text(text))) => {
                    return Ok(Some(text.to_string()));
                }
                Some(Ok(tokio_tungstenite::tungstenite::Message::Close(_))) => return Ok(None),
                Some(Ok(_)) => continue, // ignore ping/pong/binary
                Some(Err(e)) => return Err(e.into()),
                None => return Ok(None),
            }
        }
    }

    async fn request_response(&self, request: String) -> Result<String> {
        self.request_response_with_notifications(request, Box::new(|_| {}))
            .await
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String> {
        self.request_response_with_handlers(request, on_notification, None, None)
            .await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        on_notification: Box<dyn Fn(String) + Send + Sync>,
        on_server_request: Option<ServerRequestHandler>,
        on_traffic: Option<TrafficLogger>,
    ) -> Result<String> {
        let req_id = extract_id(&request).ok_or(TransportError::IdMismatch)?;
        if let Some(logger) = &on_traffic {
            logger("out", &request);
        }
        self.send(request).await?;
        loop {
            match self.recv().await? {
                Some(line) => {
                    if let Some(logger) = &on_traffic {
                        logger("in", &line);
                    }
                    if is_response_for_id(&line, req_id) {
                        return Ok(line);
                    } else if let Some((method, server_req_id, params)) =
                        extract_server_request(&line)
                    {
                        let reply = if let Some(handler) = &on_server_request {
                            match handler(method, params).await {
                                Ok(res) => json_rpc_result_reply(server_req_id, res),
                                Err((code, msg)) => {
                                    json_rpc_error_reply(server_req_id, code, msg)
                                }
                            }
                        } else {
                            unsupported_client_method_error(server_req_id)
                        };
                        if let Some(logger) = &on_traffic {
                            logger("out", &reply);
                        }
                        let _ = self.send(reply).await;
                    } else {
                        on_notification(line);
                    }
                }
                None => {
                    let detail = "WebSocket connection closed before agent responded".to_string();
                    if let Some(logger) = &on_traffic {
                        logger("error", &detail);
                    }
                    return Err(TransportError::NoResponseDetails(detail));
                }
            }
        }
    }

    async fn close(&self) -> Result<()> {
        let mut tx = self.tx.lock().await;
        futures::SinkExt::close(&mut *tx).await?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// HTTP/SSE transport
// ---------------------------------------------------------------------------

pub struct HttpSseTransport {
    client: reqwest::Client,
    post_url: String,
    sse_rx: Arc<Mutex<tokio::sync::mpsc::UnboundedReceiver<String>>>,
}

impl HttpSseTransport {
    pub async fn connect(base_url: String) -> Result<Self> {
        Self::connect_with_headers(base_url, HashMap::new()).await
    }

    pub async fn connect_with_headers(
        base_url: String,
        headers: HashMap<String, String>,
    ) -> Result<Self> {
        let post_url = if base_url.ends_with('/') {
            format!("{}message", base_url)
        } else {
            format!("{}/message", base_url)
        };
        let sse_url = if base_url.ends_with('/') {
            format!("{}events", base_url)
        } else {
            format!("{}/events", base_url)
        };

        let mut default_headers = reqwest::header::HeaderMap::new();
        for (k, v) in &headers {
            if let (Ok(name), Ok(val)) = (
                reqwest::header::HeaderName::from_bytes(k.trim().as_bytes()),
                reqwest::header::HeaderValue::from_str(v),
            ) {
                default_headers.insert(name, val);
            }
        }
        let reqwest_client = reqwest::Client::builder()
            .default_headers(default_headers)
            .build()?;

        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let sse_headers = headers;

        tokio::spawn(async move {
            let mut builder = match eventsource_client::ClientBuilder::for_url(&sse_url) {
                Ok(b) => b,
                Err(_) => return,
            };
            builder = match builder.header("Accept", "text/event-stream") {
                Ok(b) => b,
                Err(_) => return,
            };
            for (k, v) in sse_headers {
                builder = match builder.header(k.trim(), &v) {
                    Ok(b) => b,
                    Err(_) => return,
                };
            }
            let client = builder.build();
            let mut stream = client.stream();
            loop {
                match stream.next().await {
                    Some(Ok(eventsource_client::SSE::Event(ev))) => {
                        let _ = tx.send(ev.data);
                    }
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                    None => break,
                }
            }
        });

        Ok(Self {
            client: reqwest_client,
            post_url,
            sse_rx: Arc::new(Mutex::new(rx)),
        })
    }
}

#[async_trait]
impl Transport for HttpSseTransport {
    async fn send(&self, message: String) -> Result<()> {
        self.client
            .post(&self.post_url)
            .header("Content-Type", "application/json")
            .body(message)
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }

    async fn recv(&self) -> Result<Option<String>> {
        let mut rx = self.sse_rx.lock().await;
        Ok(rx.recv().await)
    }

    async fn request_response(&self, request: String) -> Result<String> {
        let resp = self
            .client
            .post(&self.post_url)
            .header("Content-Type", "application/json")
            .body(request)
            .send()
            .await?;
        let text = resp.error_for_status()?.text().await?;
        if text.trim().is_empty() {
            return Err(TransportError::NoResponseDetails(
                "HTTP agent endpoint returned an empty response body".to_string(),
            ));
        }
        Ok(text)
    }

    async fn request_response_with_notifications(
        &self,
        request: String,
        _on_notification: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<String> {
        self.request_response(request).await
    }

    async fn request_response_with_handlers(
        &self,
        request: String,
        _on_notification: Box<dyn Fn(String) + Send + Sync>,
        _on_server_request: Option<ServerRequestHandler>,
        on_traffic: Option<TrafficLogger>,
    ) -> Result<String> {
        if let Some(logger) = &on_traffic {
            logger("out", &request);
        }
        let resp = self.request_response(request).await?;
        if let Some(logger) = &on_traffic {
            logger("in", &resp);
        }
        Ok(resp)
    }

    async fn close(&self) -> Result<()> {
        Ok(())
    }
}
