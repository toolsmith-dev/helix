use std::net::{SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::Arc;

use helix_core::db::Db;
use helix_core::events::{EventHub, EventSink};
use helix_core::service::{get_app_setting, set_app_setting, AcpSessionManager};
use helix_server::updater::{
    current_platform_key, ApplyUpdateResult, BoxFuture, SelfUpdateProvider, ServerUpdateInfo,
    UpdateApplyContext,
};
use helix_server::{
    build_router_with_asset_lookup, render_qr_svg, start_server_on, AssetLookup, ServerState,
};
use serde::{Deserialize, Serialize};
use tauri_plugin_updater::UpdaterExt;
use tokio::sync::{oneshot, Mutex};

pub const EMBEDDED_SERVER_SETTINGS_KEY: &str = "embedded_remote_server";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedServerConfig {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
}

impl Default for EmbeddedServerConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            host: "0.0.0.0".to_string(),
            port: 7878,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedServerStatus {
    pub enabled: bool,
    pub running: bool,
    pub host: String,
    pub port: u16,
    pub local_url: String,
    pub lan_url: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedPairingCodeInfo {
    pub code: String,
    pub expires_at: String,
    pub pairing_url: String,
    pub qr_svg: Option<String>,
}

pub fn detect_lan_ip() -> Option<String> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    if ip.is_loopback() || ip.is_unspecified() {
        None
    } else {
        Some(ip.to_string())
    }
}

pub fn build_urls_for_bind(
    host: &str,
    port: u16,
    lan_ip: Option<&str>,
) -> (String, Option<String>) {
    let local_url = format!("http://127.0.0.1:{}", port);
    let trimmed = host.trim();
    let lan_url = if trimmed == "0.0.0.0" {
        lan_ip.map(|ip| format!("http://{}:{}", ip, port))
    } else if trimmed != "127.0.0.1" && trimmed != "localhost" && !trimmed.is_empty() {
        Some(format!("http://{}:{}", trimmed, port))
    } else {
        None
    };
    (local_url, lan_url)
}

pub fn guess_mime_type(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".html") || lower.ends_with(".htm") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".js") || lower.ends_with(".mjs") {
        "application/javascript; charset=utf-8"
    } else if lower.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".ico") {
        "image/x-icon"
    } else if lower.ends_with(".json") {
        "application/json; charset=utf-8"
    } else if lower.ends_with(".webmanifest") {
        "application/manifest+json; charset=utf-8"
    } else if lower.ends_with(".wasm") {
        "application/wasm"
    } else if lower.ends_with(".woff2") {
        "font/woff2"
    } else {
        "application/octet-stream"
    }
}

pub async fn load_config(db: &Db) -> EmbeddedServerConfig {
    let Some(raw) = get_app_setting(db, EMBEDDED_SERVER_SETTINGS_KEY).await else {
        return EmbeddedServerConfig::default();
    };
    serde_json::from_str::<EmbeddedServerConfig>(&raw).unwrap_or_default()
}

pub async fn save_config(db: &Db, cfg: &EmbeddedServerConfig) -> Result<(), String> {
    let raw = serde_json::to_string(cfg).map_err(|e| e.to_string())?;
    set_app_setting(db, EMBEDDED_SERVER_SETTINGS_KEY, &raw).await
}

pub struct TauriSelfUpdateProvider {
    app_handle: tauri::AppHandle,
}

impl TauriSelfUpdateProvider {
    pub fn new(app_handle: tauri::AppHandle) -> Self {
        Self { app_handle }
    }
}

impl SelfUpdateProvider for TauriSelfUpdateProvider {
    fn target_kind(&self) -> &'static str {
        "desktop"
    }

    fn current_version(&self) -> Option<String> {
        Some(self.app_handle.package_info().version.to_string())
    }

    fn supports_auto_update(&self) -> bool {
        false
    }

    fn installer_mechanism(&self) -> String {
        match std::env::consts::OS {
            "windows" => "Tauri updater: Windows NSIS per-user installer (/UPDATE /R), installer replaces files after app exit and relaunches Helix".to_string(),
            "macos" => "Tauri updater: macOS app bundle replacement, relaunch via app restart".to_string(),
            _ => "Tauri updater: Linux AppImage/deb replacement, relaunch via app restart".to_string(),
        }
    }

    fn check(&self) -> BoxFuture<'_, Result<ServerUpdateInfo, String>> {
        Box::pin(async move {
            let current_version = self.app_handle.package_info().version.to_string();
            if tauri::is_dev() {
                return Ok(ServerUpdateInfo {
                    current_version: current_version.clone(),
                    latest_version: current_version,
                    update_available: false,
                    platform: current_platform_key(),
                    download_url: None,
                    sha256: None,
                    notes: None,
                    pub_date: None,
                    self_update_supported: false,
                    target: Some("desktop".to_string()),
                });
            }
            let updater = self
                .app_handle
                .updater()
                .map_err(|e| format!("Desktop updater unavailable: {e}"))?;
            let pending = updater
                .check()
                .await
                .map_err(|e| format!("Failed to check for updates: {e}"))?;

            if let Some(update) = pending {
                let pub_date = update
                    .raw_json
                    .get("pub_date")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .or_else(|| update.date.map(|d| d.to_string()));
                Ok(ServerUpdateInfo {
                    current_version: update.current_version,
                    latest_version: update.version,
                    update_available: true,
                    platform: update.target,
                    download_url: Some(update.download_url.to_string()),
                    sha256: None,
                    notes: update.body,
                    pub_date,
                    self_update_supported: true,
                    target: Some("desktop".to_string()),
                })
            } else {
                Ok(ServerUpdateInfo {
                    current_version: current_version.clone(),
                    latest_version: current_version,
                    update_available: false,
                    platform: current_platform_key(),
                    download_url: None,
                    sha256: None,
                    notes: None,
                    pub_date: None,
                    self_update_supported: true,
                    target: Some("desktop".to_string()),
                })
            }
        })
    }

    fn apply(&self, ctx: UpdateApplyContext) -> BoxFuture<'_, Result<ApplyUpdateResult, String>> {
        Box::pin(async move {
            if tauri::is_dev() {
                return Err(
                    "Self-update is not supported in Helix development builds; build a packaged release to use app updates."
                        .to_string(),
                );
            }
            let updater = self
                .app_handle
                .updater()
                .map_err(|e| format!("Desktop updater unavailable: {e}"))?;
            let Some(update) = updater
                .check()
                .await
                .map_err(|e| format!("Failed to check for updates: {e}"))?
            else {
                return Err("Helix is already up to date.".to_string());
            };

            let version = update.version.clone();
            let emit = {
                let emit_ctx = ctx.clone();
                let version = version.clone();
                move |stage: &str,
                      percent: Option<u8>,
                      message: &str,
                      downloaded_bytes: Option<u64>,
                      total_bytes: Option<u64>| {
                    let mut payload = serde_json::json!({
                        "stage": stage,
                        "percent": percent,
                        "version": version,
                        "message": message,
                    });
                    if let Some(bytes) = downloaded_bytes {
                        payload["downloadedBytes"] = serde_json::json!(bytes);
                    }
                    if let Some(total) = total_bytes {
                        payload["totalBytes"] = serde_json::json!(total);
                    }
                    emit_ctx.emit_progress(payload);
                }
            };

            emit("downloading", Some(0), "Downloading Helix update...", Some(0), None);

            let mut downloaded_bytes: u64 = 0;
            let mut last_pct: u8 = 0;
            let emit_chunk = emit.clone();
            let emit_finish = emit.clone();
            let bytes = match update
                .download(
                    move |chunk_len, content_length| {
                        downloaded_bytes = downloaded_bytes.saturating_add(chunk_len as u64);
                        if let Some(total) = content_length.filter(|&t| t > 0) {
                            let pct =
                                ((downloaded_bytes.saturating_mul(100)) / total).min(100) as u8;
                            if pct >= last_pct.saturating_add(5) || pct == 100 {
                                last_pct = pct;
                                emit_chunk(
                                    "downloading",
                                    Some(pct),
                                    "Downloading Helix update...",
                                    Some(downloaded_bytes),
                                    Some(total),
                                );
                            }
                        } else if downloaded_bytes == chunk_len as u64 {
                            emit_chunk(
                                "downloading",
                                None,
                                "Downloading Helix update...",
                                Some(downloaded_bytes),
                                None,
                            );
                        }
                    },
                    move || {
                        emit_finish(
                            "verifying",
                            Some(100),
                            "Verifying update signature...",
                            None,
                            None,
                        );
                    },
                )
                .await
            {
                Ok(bytes) => bytes,
                Err(e) => {
                    let msg = format!("Failed to download update: {e}");
                    emit("error", None, &msg, None, None);
                    return Err(msg);
                }
            };

            #[cfg(windows)]
            {
                // On Windows, `Update::install` launches the NSIS/MSI installer (with
                // restart-after-install enabled by default) and immediately terminates
                // the current process via `std::process::exit(0)`. Because `Update::download`
                // already verified the signature, flush HTTP 200 and the restarting progress
                // event first, then trigger `Update::install` after a brief delay.
                emit("installing", Some(100), "Installing Helix update...", None, None);
                emit(
                    "restarting",
                    Some(100),
                    "Launching installer and restarting Helix...",
                    None,
                    None,
                );

                let emit_err = emit.clone();
                let ctx_for_task = ctx.clone();
                tauri::async_runtime::spawn(async move {
                    // Leave enough time for the MCP/RPC response and the persisted
                    // update job status to be flushed before the installer exits
                    // the current process (NSIS `/R` relaunches Helix afterwards).
                    tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
                    let install_res =
                        tokio::task::spawn_blocking(move || update.install(&bytes)).await;
                    match install_res {
                        Ok(Ok(())) => {
                            ctx_for_task.mark_restart_aborted();
                        }
                        Ok(Err(e)) => {
                            let msg = format!("Failed to launch update installer: {e}");
                            eprintln!("[helix-updater] {msg}");
                            emit_err("error", None, &msg, None, None);
                            ctx_for_task.mark_restart_aborted();
                        }
                        Err(e) => {
                            let msg = format!("Update installer task failed: {e}");
                            eprintln!("[helix-updater] {msg}");
                            emit_err("error", None, &msg, None, None);
                            ctx_for_task.mark_restart_aborted();
                        }
                    }
                });
            }

            #[cfg(not(windows))]
            {
                // On macOS and Linux, `Update::install` replaces the bundle/binary without
                // exiting the process, so run it before returning HTTP 200 to surface any
                // install errors cleanly, then restart after a short flush delay.
                emit("installing", Some(100), "Installing Helix update...", None, None);
                let install_res =
                    tokio::task::spawn_blocking(move || update.install(&bytes)).await;
                match install_res {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) => {
                        let msg = format!("Failed to install update: {e}");
                        emit("error", None, &msg, None, None);
                        return Err(msg);
                    }
                    Err(e) => {
                        let msg = format!("Update install task failed: {e}");
                        emit("error", None, &msg, None, None);
                        return Err(msg);
                    }
                }

                emit("restarting", Some(100), "Restarting Helix...", None, None);
                let app_handle = self.app_handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                    app_handle.restart();
                });
            }

            Ok(ApplyUpdateResult {
                updated: true,
                version,
                restarting: true,
                message: None,
            })
        })
    }
}

#[derive(Default)]
struct EmbeddedServerInner {
    config: EmbeddedServerConfig,
    shutdown_tx: Option<oneshot::Sender<()>>,
    server_state: Option<Arc<ServerState>>,
    bound_port: Option<u16>,
    last_error: Option<String>,
}

#[derive(Default)]
pub struct EmbeddedServerManager {
    inner: Mutex<EmbeddedServerInner>,
}

impl EmbeddedServerManager {
    fn make_status(inner: &EmbeddedServerInner) -> EmbeddedServerStatus {
        let running = inner.server_state.is_some();
        let port = inner.bound_port.unwrap_or(inner.config.port);
        let lan_ip = detect_lan_ip();
        let (local_url, lan_url) =
            build_urls_for_bind(&inner.config.host, port, lan_ip.as_deref());
        EmbeddedServerStatus {
            enabled: inner.config.enabled,
            running,
            host: inner.config.host.clone(),
            port,
            local_url,
            lan_url,
            error: inner.last_error.clone(),
        }
    }

    pub async fn status(&self) -> EmbeddedServerStatus {
        let inner = self.inner.lock().await;
        Self::make_status(&inner)
    }

    pub async fn stop(&self, cfg: EmbeddedServerConfig) -> EmbeddedServerStatus {
        let mut inner = self.inner.lock().await;
        if let Some(tx) = inner.shutdown_tx.take() {
            let _ = tx.send(());
        }
        inner.server_state = None;
        inner.bound_port = None;
        inner.last_error = None;
        inner.config = cfg;
        Self::make_status(&inner)
    }

    pub async fn start(
        &self,
        app: &tauri::AppHandle,
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        event_hub: Arc<EventHub>,
        event_sink: Arc<dyn EventSink>,
        cfg: EmbeddedServerConfig,
    ) -> EmbeddedServerStatus {
        {
            let mut inner = self.inner.lock().await;
            if let Some(tx) = inner.shutdown_tx.take() {
                let _ = tx.send(());
            }
            inner.server_state = None;
            inner.bound_port = None;
            inner.last_error = None;
            inner.config = cfg.clone();
        }

        let addr_str = format!("{}:{}", cfg.host.trim(), cfg.port);
        let addr: SocketAddr = match addr_str.parse() {
            Ok(a) => a,
            Err(e) => {
                let mut inner = self.inner.lock().await;
                inner.last_error = Some(format!("Invalid bind address '{}': {}", addr_str, e));
                return Self::make_status(&inner);
            }
        };

        let listener = match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => l,
            Err(e) => {
                let mut inner = self.inner.lock().await;
                inner.last_error = Some(format!("Failed to bind {}: {}", addr, e));
                return Self::make_status(&inner);
            }
        };

        let actual_port = listener.local_addr().map(|a| a.port()).unwrap_or(cfg.port);
        let external_updater: Arc<dyn SelfUpdateProvider> =
            Arc::new(TauriSelfUpdateProvider::new(app.clone()));
        let state = ServerState::with_external_updater(
            db,
            acp_manager,
            event_hub.sender(),
            event_sink,
            external_updater,
        );
        let app_handle = app.clone();
        let asset_lookup: AssetLookup = Arc::new(move |rel_path: &str| {
            let clean = rel_path.trim_start_matches('/');
            if let Some(asset) = app_handle.asset_resolver().get(clean.to_string()) {
                return Some((asset.bytes.to_vec(), asset.mime_type));
            }
            if clean.contains("..") {
                return None;
            }
            for base in [PathBuf::from("dist"), PathBuf::from("../dist")] {
                let candidate = base.join(clean);
                if let Ok(bytes) = std::fs::read(&candidate) {
                    return Some((bytes, guess_mime_type(clean).to_string()));
                }
            }
            None
        });

        let router = build_router_with_asset_lookup(state.clone(), asset_lookup);
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

        tauri::async_runtime::spawn(async move {
            let _ = start_server_on(listener, router, shutdown_rx).await;
        });

        let mut inner = self.inner.lock().await;
        inner.config = cfg;
        inner.shutdown_tx = Some(shutdown_tx);
        inner.server_state = Some(state);
        inner.bound_port = Some(actual_port);
        inner.last_error = None;
        Self::make_status(&inner)
    }

    pub async fn generate_pairing_code(&self) -> Result<EmbeddedPairingCodeInfo, String> {
        let (state, base_url) = {
            let inner = self.inner.lock().await;
            let state = inner
                .server_state
                .clone()
                .ok_or_else(|| "Remote access server is not running".to_string())?;
            let status = Self::make_status(&inner);
            let base = status.lan_url.unwrap_or(status.local_url);
            (state, base)
        };
        let info = state.auth.generate_pairing_code().await;
        let pairing_url = format!("{}/?pair={}", base_url, info.code);
        let qr_svg = render_qr_svg(&pairing_url).ok();
        Ok(EmbeddedPairingCodeInfo {
            code: info.code,
            expires_at: info.expires_at.to_rfc3339(),
            pairing_url,
            qr_svg,
        })
    }
}
