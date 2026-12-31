use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::Utc;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use helix_core::db::Db;
use helix_core::events::EventSink;
use helix_core::self_update::SERVER_UPDATE_PROGRESS_EVENT;
use helix_core::service::{self, AcpSessionManager};

pub use helix_core::self_update::{
    ApplyUpdateResult, BoxFuture, SelfUpdateProvider, ServerUpdateInfo, UpdateApplyContext,
};

pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/toolsmith-dev/helix/releases/latest/download/helix-server-latest.json";
pub const DEFAULT_GITHUB_RELEASES_API: &str =
    "https://api.github.com/repos/toolsmith-dev/helix/releases/latest";
pub const APP_SETTING_SERVER_UPDATE_CONFIG: &str = "server_auto_update_config";
pub const DEFAULT_CHECK_INTERVAL_MINUTES: u32 = 60;
pub const MIN_CHECK_INTERVAL_MINUTES: u32 = 10;
pub const MAX_CHECK_INTERVAL_MINUTES: u32 = 1440;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlatformAsset {
    pub url: String,
    #[serde(default)]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServerUpdateManifest {
    pub version: String,
    #[serde(default)]
    pub pub_date: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub platforms: HashMap<String, PlatformAsset>,
}

// Self-update provider types (`SelfUpdateProvider`, `ServerUpdateInfo`,
// `UpdateApplyContext`, `ApplyUpdateResult`, `BoxFuture`) now live in
// `helix_core::self_update` so Captain MCP tools can share them without
// `helix-core` depending on `helix-server`. Re-exported above for existing
// callers (`src-tauri`, remote RPC handlers, integration tests).

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerUpdateConfig {
    pub auto_update_enabled: bool,
    pub check_interval_minutes: u32,
}

impl Default for ServerUpdateConfig {
    fn default() -> Self {
        Self {
            auto_update_enabled: false,
            check_interval_minutes: DEFAULT_CHECK_INTERVAL_MINUTES,
        }
    }
}

pub fn current_platform_key() -> String {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => "linux-x64".to_string(),
        ("linux", "aarch64") => "linux-arm64".to_string(),
        ("macos", "aarch64") => "macos-arm64".to_string(),
        ("macos", "x86_64") => "macos-x64".to_string(),
        ("windows", "x86_64") => "windows-x64".to_string(),
        (os, arch) => format!("{os}-{arch}"),
    }
}

/// Returns true if `candidate` is strictly newer than `current`.
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    helix_core::acp::updater::is_newer_version(current, candidate)
}

pub fn verify_sha256(bytes: &[u8], expected_hex: &str) -> Result<(), String> {
    let expected = expected_hex.trim().to_ascii_lowercase();
    if expected.is_empty() {
        return Ok(());
    }
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let actual = hex::encode(hasher.finalize());
    if actual != expected {
        return Err(format!(
            "SHA-256 checksum mismatch: expected {expected}, got {actual}"
        ));
    }
    Ok(())
}

fn http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!("helix-server/{}", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("failed to build HTTP client: {e}"))
}

#[derive(Deserialize)]
struct GitHubReleaseAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Deserialize)]
struct GitHubLatestRelease {
    tag_name: String,
    body: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubReleaseAsset>,
}

async fn fetch_manifest_from_github_api(
    client: &reqwest::Client,
    platform: &str,
) -> Result<ServerUpdateManifest, String> {
    let resp = client
        .get(DEFAULT_GITHUB_RELEASES_API)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("failed to query GitHub Releases API: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "GitHub Releases API returned HTTP {}",
            resp.status()
        ));
    }
    let release: GitHubLatestRelease = resp
        .json()
        .await
        .map_err(|e| format!("failed to parse GitHub Release JSON: {e}"))?;

    let version = release
        .tag_name
        .trim()
        .trim_start_matches('v')
        .trim_start_matches('V')
        .to_string();
    let expected_names = [
        format!("helix-server-{platform}.tar.gz"),
        format!("helix-server-{platform}.zip"),
    ];
    let mut platforms = HashMap::new();
    if let Some(asset) = release
        .assets
        .iter()
        .find(|a| expected_names.iter().any(|n| n == &a.name))
    {
        platforms.insert(
            platform.to_string(),
            PlatformAsset {
                url: asset.browser_download_url.clone(),
                sha256: None,
            },
        );
    }

    Ok(ServerUpdateManifest {
        version,
        pub_date: release.published_at,
        notes: release.body,
        platforms,
    })
}

pub async fn check_for_server_update(
    manifest_url_override: Option<&str>,
    current_version: &str,
    platform: &str,
    self_update_supported: bool,
) -> Result<ServerUpdateInfo, String> {
    let client = http_client()?;
    let env_url = std::env::var("HELIX_UPDATE_MANIFEST_URL")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let effective_url = manifest_url_override
        .map(str::to_string)
        .or(env_url)
        .unwrap_or_else(|| DEFAULT_MANIFEST_URL.to_string());
    let is_default_url = effective_url == DEFAULT_MANIFEST_URL;

    let manifest = match client.get(&effective_url).send().await {
        Ok(resp) if resp.status().is_success() => resp
            .json::<ServerUpdateManifest>()
            .await
            .map_err(|e| format!("failed to parse update manifest: {e}"))?,
        Ok(resp) if resp.status().as_u16() == 404 && is_default_url => {
            fetch_manifest_from_github_api(&client, platform).await?
        }
        Ok(resp) => {
            return Err(format!(
                "update manifest request failed with HTTP {}",
                resp.status()
            ));
        }
        Err(e) => return Err(format!("failed to fetch update manifest: {e}")),
    };

    let latest_version = manifest
        .version
        .trim()
        .trim_start_matches('v')
        .trim_start_matches('V')
        .to_string();
    let asset = manifest.platforms.get(platform);
    let update_available =
        is_newer_version(current_version, &latest_version) && asset.is_some();

    Ok(ServerUpdateInfo {
        current_version: current_version.to_string(),
        latest_version,
        update_available,
        platform: platform.to_string(),
        download_url: asset.map(|a| a.url.clone()),
        sha256: asset.and_then(|a| a.sha256.clone()),
        notes: manifest.notes,
        pub_date: manifest.pub_date,
        self_update_supported,
        target: Some("server".to_string()),
    })
}

fn find_extracted_artifacts(root: &Path) -> Result<(PathBuf, Option<PathBuf>), String> {
    let bin_name = if cfg!(windows) {
        "helix-server.exe"
    } else {
        "helix-server"
    };

    // Check root directly, then immediate subdirectories (e.g. helix-server-linux-x64/)
    let mut candidate_dirs = vec![root.to_path_buf()];
    if let Ok(entries) = std::fs::read_dir(root) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                candidate_dirs.push(entry.path());
            }
        }
    }

    for dir in candidate_dirs {
        let bin = dir.join(bin_name);
        if bin.is_file() {
            let dist = dir.join("dist");
            let dist_opt = if dist.is_dir() { Some(dist) } else { None };
            return Ok((bin, dist_opt));
        }
    }

    Err(format!(
        "archive did not contain expected binary '{bin_name}'"
    ))
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dst)
        .map_err(|e| format!("failed to create directory {}: {e}", dst.display()))?;
    let entries = std::fs::read_dir(src)
        .map_err(|e| format!("failed to read directory {}: {e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("failed to read dir entry: {e}"))?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dst_path)?;
        } else {
            std::fs::copy(&src_path, &dst_path).map_err(|e| {
                format!(
                    "failed to copy {} -> {}: {e}",
                    src_path.display(),
                    dst_path.display()
                )
            })?;
        }
    }
    Ok(())
}

/// Extract a `.tar.gz` or `.zip` release archive and atomically replace `target_exe` and `dist/`.
pub fn extract_and_install_archive(
    archive_bytes: &[u8],
    is_zip: bool,
    target_exe: &Path,
    target_static_dir: Option<&Path>,
) -> Result<(), String> {
    let parent_dir = target_exe
        .parent()
        .ok_or_else(|| format!("target binary has no parent directory: {}", target_exe.display()))?;
    std::fs::create_dir_all(parent_dir)
        .map_err(|e| format!("failed to create {}: {e}", parent_dir.display()))?;

    let stage_dir = parent_dir.join(format!(
        ".helix-update-stage-{}",
        Utc::now().timestamp_millis()
    ));
    std::fs::create_dir_all(&stage_dir)
        .map_err(|e| format!("failed to create staging dir: {e}"))?;

    let result = (|| -> Result<(), String> {
        if is_zip {
            let reader = Cursor::new(archive_bytes);
            let mut archive = zip::ZipArchive::new(reader)
                .map_err(|e| format!("failed to open zip archive: {e}"))?;
            for i in 0..archive.len() {
                let mut file = archive
                    .by_index(i)
                    .map_err(|e| format!("failed to read zip entry: {e}"))?;
                let Some(rel_path) = file.enclosed_name().map(PathBuf::from) else {
                    continue;
                };
                let out_path = stage_dir.join(&rel_path);
                if file.is_dir() {
                    std::fs::create_dir_all(&out_path)
                        .map_err(|e| format!("failed to create dir {}: {e}", out_path.display()))?;
                } else {
                    if let Some(p) = out_path.parent() {
                        std::fs::create_dir_all(p)
                            .map_err(|e| format!("failed to create dir {}: {e}", p.display()))?;
                    }
                    let mut buf = Vec::new();
                    file.read_to_end(&mut buf)
                        .map_err(|e| format!("failed to extract zip entry: {e}"))?;
                    std::fs::write(&out_path, &buf)
                        .map_err(|e| format!("failed to write {}: {e}", out_path.display()))?;
                }
            }
        } else {
            let gz = flate2::read::GzDecoder::new(Cursor::new(archive_bytes));
            let mut archive = tar::Archive::new(gz);
            archive
                .unpack(&stage_dir)
                .map_err(|e| format!("failed to unpack tar.gz archive: {e}"))?;
        }

        let (staged_bin, staged_dist) = find_extracted_artifacts(&stage_dir)?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&staged_bin)
                .map_err(|e| format!("failed to stat staged binary: {e}"))?
                .permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&staged_bin, perms)
                .map_err(|e| format!("failed to chmod staged binary: {e}"))?;
        }

        // Replace web UI dist/ first if present in archive
        if let Some(new_dist) = staged_dist {
            let dest_dist = target_static_dir
                .map(PathBuf::from)
                .unwrap_or_else(|| parent_dir.join("dist"));
            let backup_dist = parent_dir.join(format!(
                ".dist-backup-{}",
                Utc::now().timestamp_millis()
            ));
            let had_old = dest_dist.exists();
            if had_old {
                std::fs::rename(&dest_dist, &backup_dist).map_err(|e| {
                    format!(
                        "failed to move old static dir {} aside: {e}",
                        dest_dist.display()
                    )
                })?;
            }
            if let Err(err) = std::fs::rename(&new_dist, &dest_dist)
                .or_else(|_| copy_dir_recursive(&new_dist, &dest_dist).map_err(std::io::Error::other))
            {
                if had_old && backup_dist.exists() {
                    let _ = std::fs::rename(&backup_dist, &dest_dist);
                }
                return Err(format!("failed to install new static dir: {err}"));
            }
            if backup_dist.exists() {
                let _ = std::fs::remove_dir_all(&backup_dist);
            }
        }

        // Replace binary
        #[cfg(windows)]
        {
            let old_exe = target_exe.with_extension("exe.old");
            if old_exe.exists() {
                let _ = std::fs::remove_file(&old_exe);
            }
            if target_exe.exists() {
                std::fs::rename(target_exe, &old_exe).map_err(|e| {
                    format!(
                        "failed to move running binary {} aside: {e}",
                        target_exe.display()
                    )
                })?;
            }
            if let Err(e) = std::fs::rename(&staged_bin, target_exe)
                .or_else(|_| std::fs::copy(&staged_bin, target_exe).map(|_| ()))
            {
                if old_exe.exists() {
                    let _ = std::fs::rename(&old_exe, target_exe);
                }
                return Err(format!("failed to install new binary: {e}"));
            }
        }

        #[cfg(not(windows))]
        {
            if let Err(_) = std::fs::rename(&staged_bin, target_exe) {
                let tmp_target = parent_dir.join(".helix-server.new");
                std::fs::copy(&staged_bin, &tmp_target)
                    .map_err(|e| format!("failed to copy staged binary: {e}"))?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mut perms = std::fs::metadata(&tmp_target)
                        .map_err(|e| format!("failed to stat temp binary: {e}"))?
                        .permissions();
                    perms.set_mode(0o755);
                    let _ = std::fs::set_permissions(&tmp_target, perms);
                }
                std::fs::rename(&tmp_target, target_exe)
                    .map_err(|e| format!("failed to atomically replace binary: {e}"))?;
            }
        }

        Ok(())
    })();

    let _ = std::fs::remove_dir_all(&stage_dir);
    result
}

/// Remove any leftover `.exe.old` binary from a prior Windows self-update.
pub fn cleanup_stale_old_binary() {
    #[cfg(windows)]
    if let Ok(exe) = std::env::current_exe() {
        let old_exe = exe.with_extension("exe.old");
        if old_exe.exists() {
            let _ = std::fs::remove_file(&old_exe);
        }
    }
}

pub async fn download_and_install_update(
    info: &ServerUpdateInfo,
    target_exe: &Path,
    target_static_dir: Option<&Path>,
    event_sink: Option<&Arc<dyn EventSink>>,
) -> Result<(), String> {
    let emit = |stage: &str, percent: Option<u8>, message: &str| {
        if let Some(sink) = event_sink {
            sink.emit(
                SERVER_UPDATE_PROGRESS_EVENT,
                json!({
                    "stage": stage,
                    "percent": percent,
                    "version": info.latest_version,
                    "message": message,
                }),
            );
        }
    };
    download_and_install_update_with_progress(info, target_exe, target_static_dir, &emit).await
}

/// Downloads, verifies, and installs an update archive, reporting progress
/// through `emit(stage, percent, message)`. Used by the standalone server
/// provider so progress can also be forwarded to the persisted update job log.
pub async fn download_and_install_update_with_progress(
    info: &ServerUpdateInfo,
    target_exe: &Path,
    target_static_dir: Option<&Path>,
    emit: &(dyn Fn(&str, Option<u8>, &str) + Send + Sync),
) -> Result<(), String> {
    let url = info
        .download_url
        .as_deref()
        .ok_or_else(|| format!("no download URL available for platform '{}'", info.platform))?;

    emit("downloading", Some(0), "Downloading update archive...");

    let client = http_client()?;
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("failed to download update archive: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "update archive download failed with HTTP {}",
            resp.status()
        ));
    }

    let total = resp.content_length().unwrap_or(0);
    let mut bytes = Vec::with_capacity(total.min(64 * 1024 * 1024) as usize);
    let mut stream = resp.bytes_stream();
    let mut last_pct: u8 = 0;

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("download stream error: {e}"))?;
        bytes.extend_from_slice(&chunk);
        if total > 0 {
            let pct = ((bytes.len() as u64 * 100) / total).min(100) as u8;
            if pct >= last_pct.saturating_add(5) || pct == 100 {
                last_pct = pct;
                emit("downloading", Some(pct), "Downloading update archive...");
            }
        }
    }

    if let Some(expected_sha) = info.sha256.as_deref() {
        emit("verifying", Some(100), "Verifying SHA-256 checksum...");
        verify_sha256(&bytes, expected_sha)?;
    }

    emit("installing", Some(100), "Installing update...");
    let is_zip = url.to_ascii_lowercase().ends_with(".zip");
    let exe_owned = target_exe.to_path_buf();
    let static_owned = target_static_dir.map(PathBuf::from);
    tokio::task::spawn_blocking(move || {
        extract_and_install_archive(&bytes, is_zip, &exe_owned, static_owned.as_deref())
    })
    .await
    .map_err(|e| format!("install task failed: {e}"))??;

    emit("restarting", Some(100), "Restarting helix-server...");
    Ok(())
}

/// Standalone `helix-server` self-update provider. Checks the release manifest,
/// installs the platform archive in place (binary + static `dist/`), and asks
/// the server main loop to shut down and relaunch. Used by Captain app-control
/// tools when the host is a headless/managed `helix-server`.
pub struct ServerSelfUpdateProvider {
    manifest_url: Option<String>,
    static_dir: Option<PathBuf>,
    /// Override for the binary to replace. Defaults to the running executable;
    /// tests set this to a temp path so they never touch the test binary.
    target_exe: Option<PathBuf>,
    restart_tx: Arc<tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
    self_update_supported: bool,
    current_version: String,
}

impl ServerSelfUpdateProvider {
    pub fn new(
        manifest_url: Option<String>,
        static_dir: Option<PathBuf>,
        restart_tx: Arc<tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
        self_update_supported: bool,
    ) -> Self {
        Self {
            manifest_url,
            static_dir,
            target_exe: None,
            restart_tx,
            self_update_supported,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }

    pub fn manifest_url(mut self, manifest_url: Option<String>) -> Self {
        self.manifest_url = manifest_url;
        self
    }

    pub fn target_exe(mut self, target_exe: Option<PathBuf>) -> Self {
        self.target_exe = target_exe;
        self
    }
}

impl SelfUpdateProvider for ServerSelfUpdateProvider {
    fn target_kind(&self) -> &'static str {
        "server"
    }

    fn current_version(&self) -> Option<String> {
        Some(self.current_version.clone())
    }

    fn supports_auto_update(&self) -> bool {
        self.self_update_supported
    }

    fn installer_mechanism(&self) -> String {
        let exe = if cfg!(windows) {
            "helix-server.exe"
        } else {
            "helix-server"
        };
        format!(
            "helix-server release archive for {} (SHA-256 verified, in-place {exe} + dist/ replacement, server restart)",
            current_platform_key()
        )
    }

    fn check(&self) -> BoxFuture<'_, Result<ServerUpdateInfo, String>> {
        Box::pin(async move {
            let platform = current_platform_key();
            check_for_server_update(
                self.manifest_url.as_deref(),
                &self.current_version,
                &platform,
                self.self_update_supported,
            )
            .await
        })
    }

    fn apply(&self, ctx: UpdateApplyContext) -> BoxFuture<'_, Result<ApplyUpdateResult, String>> {
        Box::pin(async move {
            if !self.self_update_supported {
                return Err("Self-update is not supported on this server instance.".to_string());
            }
            let platform = current_platform_key();
            let info = check_for_server_update(
                self.manifest_url.as_deref(),
                &self.current_version,
                &platform,
                true,
            )
            .await?;
            if !info.update_available {
                return Err(format!(
                    "helix-server is already up to date (v{}).",
                    info.current_version
                ));
            }
            let exe = match self.target_exe.clone() {
                Some(path) => path,
                None => std::env::current_exe()
                    .map_err(|e| format!("failed to resolve current executable path: {e}"))?,
            };
            let emit = |stage: &str, percent: Option<u8>, message: &str| {
                ctx.emit_progress(json!({
                    "stage": stage,
                    "percent": percent,
                    "version": info.latest_version,
                    "message": message,
                }));
            };
            download_and_install_update_with_progress(
                &info,
                &exe,
                self.static_dir.as_deref(),
                &emit,
            )
            .await?;

            let restart_tx = self.restart_tx.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(350)).await;
                if let Some(tx) = restart_tx.lock().await.take() {
                    let _ = tx.send(());
                }
            });

            Ok(ApplyUpdateResult {
                updated: true,
                version: info.latest_version,
                restarting: true,
                message: None,
            })
        })
    }
}

pub async fn get_server_update_config(db: &Db) -> ServerUpdateConfig {
    let row: Option<(String,)> =
        sqlx::query_as("SELECT value FROM app_settings WHERE key = ?")
            .bind(APP_SETTING_SERVER_UPDATE_CONFIG)
            .fetch_optional(db)
            .await
            .ok()
            .flatten();

    let mut cfg = row
        .and_then(|(v,)| serde_json::from_str::<ServerUpdateConfig>(&v).ok())
        .unwrap_or_default();

    cfg.check_interval_minutes = cfg
        .check_interval_minutes
        .clamp(MIN_CHECK_INTERVAL_MINUTES, MAX_CHECK_INTERVAL_MINUTES);
    cfg
}

pub async fn update_server_update_config(
    db: &Db,
    auto_update_enabled: bool,
    check_interval_minutes: u32,
) -> Result<ServerUpdateConfig, String> {
    let cfg = ServerUpdateConfig {
        auto_update_enabled,
        check_interval_minutes: check_interval_minutes
            .clamp(MIN_CHECK_INTERVAL_MINUTES, MAX_CHECK_INTERVAL_MINUTES),
    };
    let serialized =
        serde_json::to_string(&cfg).map_err(|e| format!("failed to serialize config: {e}"))?;
    let now = Utc::now().to_rfc3339();
    sqlx::query(
        "INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(APP_SETTING_SERVER_UPDATE_CONFIG)
    .bind(serialized)
    .bind(now)
    .execute(db)
    .await
    .map_err(|e| e.to_string())?;
    Ok(cfg)
}

pub async fn is_server_idle(db: &Db, acp_manager: &AcpSessionManager) -> bool {
    match service::list_active_sessions(db, acp_manager).await {
        Ok(summary) => {
            summary.prompt_session_ids.is_empty()
                && summary.teamwork_session_ids.is_empty()
                && summary.pending_permission_session_ids.is_empty()
        }
        Err(_) => false,
    }
}

/// Spawn background task that periodically checks for updates and applies them when idle.
pub fn spawn_auto_update_task(
    db: Db,
    acp_manager: Arc<AcpSessionManager>,
    event_sink: Arc<dyn EventSink>,
    restart_tx: Arc<tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
    static_dir: Option<PathBuf>,
    cli_auto_update: bool,
) {
    tokio::spawn(async move {
        // Initial delay so startup finishes cleanly
        tokio::time::sleep(Duration::from_secs(60)).await;
        loop {
            let cfg = get_server_update_config(&db).await;
            let enabled = cli_auto_update || cfg.auto_update_enabled;
            let sleep_mins = cfg
                .check_interval_minutes
                .clamp(MIN_CHECK_INTERVAL_MINUTES, MAX_CHECK_INTERVAL_MINUTES);

            if enabled && is_server_idle(&db, &acp_manager).await {
                let platform = current_platform_key();
                if let Ok(info) =
                    check_for_server_update(None, env!("CARGO_PKG_VERSION"), &platform, true).await
                {
                    if info.update_available {
                        // Double-check idle right before applying
                        if is_server_idle(&db, &acp_manager).await {
                            if let Ok(exe) = std::env::current_exe() {
                                println!(
                                    "[auto-update] Updating helix-server v{} -> v{}...",
                                    info.current_version, info.latest_version
                                );
                                match download_and_install_update(
                                    &info,
                                    &exe,
                                    static_dir.as_deref(),
                                    Some(&event_sink),
                                )
                                .await
                                {
                                    Ok(()) => {
                                        println!(
                                            "[auto-update] Installed v{}; restarting server...",
                                            info.latest_version
                                        );
                                        tokio::time::sleep(Duration::from_millis(400)).await;
                                        if let Some(tx) = restart_tx.lock().await.take() {
                                            let _ = tx.send(());
                                        }
                                        return;
                                    }
                                    Err(err) => {
                                        eprintln!("[auto-update] Failed to apply update: {err}");
                                    }
                                }
                            }
                        }
                    }
                }
            }

            tokio::time::sleep(Duration::from_secs(u64::from(sleep_mins) * 60)).await;
        }
    });
}

pub async fn run_update_cli(args: &[String]) -> Result<(), String> {
    if args.iter().any(|a| a == "-h" || a == "--help") {
        println!(
            "Check for and install helix-server updates\n\n\
             Usage: helix-server update [OPTIONS]\n\n\
             Options:\n  \
               --check                Check for updates without installing\n  \
               --manifest-url <URL>   Override update manifest URL\n  \
               -h, --help             Print help"
        );
        return Ok(());
    }

    let check_only = args.iter().any(|a| a == "--check");
    let manifest_url = args
        .windows(2)
        .find(|w| w[0] == "--manifest-url")
        .map(|w| w[1].as_str());

    let platform = current_platform_key();
    let current = env!("CARGO_PKG_VERSION");
    println!("Checking for updates (current: v{current}, platform: {platform})...");

    let info = check_for_server_update(manifest_url, current, &platform, true).await?;
    if !info.update_available {
        println!("helix-server is up to date (v{}).", info.current_version);
        return Ok(());
    }

    println!(
        "Update available: v{} -> v{}",
        info.current_version, info.latest_version
    );
    if check_only {
        return Ok(());
    }

    let exe = std::env::current_exe()
        .map_err(|e| format!("failed to resolve current executable path: {e}"))?;
    let static_dir = crate::resolve_static_dir(None, Some(&exe), std::env::current_dir().ok().as_deref());
    download_and_install_update(&info, &exe, static_dir.as_deref(), None).await?;
    println!(
        "Updated helix-server to v{}. Restart the service (`helix-server service restart`) if running in the background.",
        info.latest_version
    );
    Ok(())
}
