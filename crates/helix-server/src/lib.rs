use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub mod openapi;
pub mod project_sync;
mod screen;
pub mod service_mgr;
pub mod updater;

pub use updater::{ApplyUpdateResult, SelfUpdateProvider, UpdateApplyContext};

use axum::body::{Body, Bytes};
use axum::extract::ws::{Message as WsMessage, WebSocket};
use axum::extract::{Multipart, Path, Query, State, WebSocketUpgrade};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures::{SinkExt, StreamExt};
use qrcode::render::{svg, unicode};
use qrcode::QrCode;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::broadcast;
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};

use helix_core::auth::{
    authenticate_device_token, list_paired_devices, revoke_paired_device,
    scopes_satisfy, verify_device_token_with_scope, AuthManager, AuthenticatedDevice,
    SCOPE_RPC_FULL, SCOPE_WORKER_EXEC, SCOPE_WORKER_READ,
};
use helix_core::db::Db;
use helix_core::events::{EventHub, EventSink};
use helix_core::service::{self, list_pending_permission_events, AcpSessionManager};
use helix_core::worker::{PeerWorkerManager, RemoteTaskSpec};

pub struct WsEventSink {
    tx: broadcast::Sender<String>,
}

impl WsEventSink {
    pub fn new(tx: broadcast::Sender<String>) -> Self {
        Self { tx }
    }
}

impl EventSink for WsEventSink {
    fn emit(&self, event: &str, payload: Value) {
        let msg = json!({
            "event": event,
            "payload": payload,
        })
        .to_string();
        let _ = self.tx.send(msg);
    }
}

pub const LOCAL_ADMIN_HEADER: &str = "x-helix-local-admin";

#[derive(Debug, Clone, serde::Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalRuntimeInfo {
    pub host: String,
    pub port: u16,
    pub token: String,
}

/// Detect a reachable LAN IPv4 address for display in pairing URLs when bound to `0.0.0.0`.
/// Does not send any network packets (UDP `connect` only queries the OS routing table).
pub fn detect_lan_ip() -> Option<String> {
    let sock = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_unspecified() || ip.is_loopback() {
        None
    } else {
        Some(ip.to_string())
    }
}

/// Compute a user-friendly server base URL (replacing `0.0.0.0` / `::` with detected LAN IP).
pub fn display_server_base_url(host: &str, port: u16) -> String {
    let trimmed = host.trim();
    if trimmed == "0.0.0.0" || trimmed == "::" || trimmed == "[::]" {
        let resolved = detect_lan_ip().unwrap_or_else(|| "127.0.0.1".to_string());
        format!("http://{resolved}:{port}")
    } else {
        format!("http://{trimmed}:{port}")
    }
}

pub fn generate_local_admin_token() -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .unwrap_or(0)
            .to_le_bytes(),
    );
    let mut rng_buf = [0u8; 32];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut rng_buf);
    } else {
        // Fallback entropy on Windows using SystemTime + address randomization
        let stack_addr = (&rng_buf as *const _) as usize;
        hasher.update(stack_addr.to_le_bytes());
        if let Ok(dur) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
            hasher.update(dur.as_nanos().to_le_bytes());
        }
    }
    hasher.update(rng_buf);
    hex::encode(hasher.finalize())
}

pub fn runtime_info_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("runtime.json")
}

pub fn write_runtime_info(data_dir: &std::path::Path, info: &LocalRuntimeInfo) -> Result<(), String> {
    std::fs::create_dir_all(data_dir)
        .map_err(|e| format!("failed to create {}: {e}", data_dir.display()))?;
    let path = runtime_info_path(data_dir);
    let json = serde_json::to_string_pretty(info)
        .map_err(|e| format!("failed to serialize runtime info: {e}"))?;
    std::fs::write(&path, json)
        .map_err(|e| format!("failed to write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn read_runtime_info(data_dir: &std::path::Path) -> Result<LocalRuntimeInfo, String> {
    let path = runtime_info_path(data_dir);
    let text = std::fs::read_to_string(&path).map_err(|e| {
        format!(
            "Could not read running server info at {} ({e}). Is helix-server running?",
            path.display()
        )
    })?;
    serde_json::from_str(&text)
        .map_err(|e| format!("Invalid runtime info at {}: {e}", path.display()))
}

/// Bind the server TCP listener first so ephemeral ports (`--port 0`) resolve to their real
/// OS-assigned port before writing `runtime.json` or logging the listening URL.
pub async fn bind_listener_and_record_runtime(
    host: &str,
    requested_port: u16,
    data_dir: &std::path::Path,
    local_admin_token: &str,
) -> Result<(tokio::net::TcpListener, std::net::SocketAddr, LocalRuntimeInfo), String> {
    let addr: std::net::SocketAddr = format!("{host}:{requested_port}")
        .parse()
        .map_err(|e| format!("invalid host:port address ({host}:{requested_port}): {e}"))?;
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("failed to bind TCP listener on {addr}: {e}"))?;
    let bound_addr = listener
        .local_addr()
        .map_err(|e| format!("failed to inspect bound listener address: {e}"))?;
    let runtime_info = LocalRuntimeInfo {
        host: host.to_string(),
        port: bound_addr.port(),
        token: local_admin_token.to_string(),
    };
    if let Err(err) = write_runtime_info(data_dir, &runtime_info) {
        eprintln!("[helix-server] Warning: failed to write runtime.json: {err}");
    }
    Ok((listener, bound_addr, runtime_info))
}

const WS_PING_INTERVAL: std::time::Duration = std::time::Duration::from_secs(25);
const ASYNC_PROMPT_TURN_RETENTION: std::time::Duration = std::time::Duration::from_secs(3600);
const ASYNC_PROMPT_TURN_MAX_COMPLETED: usize = 256;

#[derive(Debug, Clone)]
pub struct AsyncPromptTurnEntry {
    pub turn_id: String,
    pub session_id: String,
    pub status: String,
    pub error: Option<String>,
    pub assistant_text: Option<String>,
    pub finished_at: Option<std::time::Instant>,
}

fn generate_prompt_turn_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("turn-{:x}-{}", nanos, seq)
}

fn prune_stale_prompt_turns(turns: &mut HashMap<String, AsyncPromptTurnEntry>) {
    let now = std::time::Instant::now();
    turns.retain(|_, entry| match entry.finished_at {
        None => true,
        Some(done_at) => now.saturating_duration_since(done_at) < ASYNC_PROMPT_TURN_RETENTION,
    });
    let completed_count = turns.values().filter(|e| e.finished_at.is_some()).count();
    if completed_count > ASYNC_PROMPT_TURN_MAX_COMPLETED {
        let mut completed: Vec<(String, std::time::Instant)> = turns
            .iter()
            .filter_map(|(k, v)| v.finished_at.map(|t| (k.clone(), t)))
            .collect();
        completed.sort_by_key(|(_, t)| *t);
        let to_remove = completed_count - ASYNC_PROMPT_TURN_MAX_COMPLETED;
        for (k, _) in completed.into_iter().take(to_remove) {
            turns.remove(&k);
        }
    }
}

struct UpdateInFlightGuard {
    flag: Arc<AtomicBool>,
    armed: bool,
}

impl UpdateInFlightGuard {
    fn try_acquire(flag: &Arc<AtomicBool>) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self {
                flag: flag.clone(),
                armed: true,
            })
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for UpdateInFlightGuard {
    fn drop(&mut self) {
        if self.armed {
            self.flag.store(false, Ordering::SeqCst);
        }
    }
}

pub struct ServerState {
    pub db: Db,
    pub acp_manager: Arc<AcpSessionManager>,
    pub auth: Arc<AuthManager>,
    pub events_tx: broadcast::Sender<String>,
    pub event_sink: Arc<dyn EventSink>,
    pub peer_workers: Arc<PeerWorkerManager>,
    pub prompt_turns: Arc<tokio::sync::Mutex<HashMap<String, AsyncPromptTurnEntry>>>,
    pub bundle_cache: Arc<tokio::sync::Mutex<HashMap<(String, String), Vec<u8>>>>,
    pub self_update_supported: bool,
    pub external_updater: Option<Arc<dyn updater::SelfUpdateProvider>>,
    pub update_in_flight: Arc<AtomicBool>,
    pub static_dir: Option<PathBuf>,
    pub update_manifest_url: Option<String>,
    pub restart_tx: Arc<tokio::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>>,
    pub local_admin_token: Option<String>,
    pub webhook_rate_limiter: Arc<helix_core::webhooks::WebhookRateLimiter>,
}

impl ServerState {
    pub fn new(db: Db) -> Arc<Self> {
        Self::with_shared(db, Arc::new(AcpSessionManager::default()))
    }

    pub fn with_shared(db: Db, acp_manager: Arc<AcpSessionManager>) -> Arc<Self> {
        let hub = Arc::new(EventHub::with_default_capacity());
        let events_tx = hub.sender();
        let event_sink: Arc<dyn EventSink> = hub;
        Self::with_shared_events(db, acp_manager, events_tx, event_sink)
    }

    pub fn with_shared_events(
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        events_tx: broadcast::Sender<String>,
        event_sink: Arc<dyn EventSink>,
    ) -> Arc<Self> {
        Self::with_shared_events_and_updater(db, acp_manager, events_tx, event_sink, None)
    }

    pub fn with_external_updater(
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        events_tx: broadcast::Sender<String>,
        event_sink: Arc<dyn EventSink>,
        updater: Arc<dyn updater::SelfUpdateProvider>,
    ) -> Arc<Self> {
        Self::with_shared_events_and_updater(db, acp_manager, events_tx, event_sink, Some(updater))
    }

    pub fn with_shared_events_and_updater(
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        events_tx: broadcast::Sender<String>,
        event_sink: Arc<dyn EventSink>,
        external_updater: Option<Arc<dyn updater::SelfUpdateProvider>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            db,
            acp_manager,
            auth: Arc::new(AuthManager::default()),
            events_tx,
            event_sink,
            peer_workers: Arc::new(PeerWorkerManager::new()),
            prompt_turns: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            bundle_cache: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            self_update_supported: external_updater.is_some(),
            external_updater,
            update_in_flight: Arc::new(AtomicBool::new(false)),
            static_dir: None,
            update_manifest_url: None,
            restart_tx: Arc::new(tokio::sync::Mutex::new(None)),
            local_admin_token: None,
            webhook_rate_limiter: Arc::new(helix_core::webhooks::WebhookRateLimiter::new()),
        })
    }

    pub fn with_self_update(
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        static_dir: Option<PathBuf>,
        update_manifest_url: Option<String>,
        restart_tx: Option<tokio::sync::oneshot::Sender<()>>,
    ) -> Arc<Self> {
        Self::with_standalone_options(
            db,
            acp_manager,
            static_dir,
            update_manifest_url,
            restart_tx,
            None,
        )
    }

    pub fn with_standalone_options(
        db: Db,
        acp_manager: Arc<AcpSessionManager>,
        static_dir: Option<PathBuf>,
        update_manifest_url: Option<String>,
        restart_tx: Option<tokio::sync::oneshot::Sender<()>>,
        local_admin_token: Option<String>,
    ) -> Arc<Self> {
        let hub = Arc::new(EventHub::with_default_capacity());
        let events_tx = hub.sender();
        let event_sink: Arc<dyn EventSink> = hub;
        Arc::new(Self {
            db,
            acp_manager,
            auth: Arc::new(AuthManager::default()),
            events_tx,
            event_sink,
            peer_workers: Arc::new(PeerWorkerManager::new()),
            prompt_turns: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            bundle_cache: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
            self_update_supported: restart_tx.is_some(),
            external_updater: None,
            update_in_flight: Arc::new(AtomicBool::new(false)),
            static_dir,
            update_manifest_url,
            restart_tx: Arc::new(tokio::sync::Mutex::new(restart_tx)),
            local_admin_token,
            webhook_rate_limiter: Arc::new(helix_core::webhooks::WebhookRateLimiter::new()),
        })
    }

    pub fn is_self_update_supported(&self) -> bool {
        self.self_update_supported || self.external_updater.is_some()
    }

    pub fn is_auto_update_supported(&self) -> bool {
        if let Some(provider) = self.external_updater.as_ref() {
            provider.supports_auto_update()
        } else {
            self.self_update_supported
        }
    }

    pub fn update_target_kind(&self) -> &'static str {
        self.external_updater
            .as_deref()
            .map(|provider| provider.target_kind())
            .unwrap_or("server")
    }
}

pub type AssetLookup = Arc<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>;

fn build_api_router(state: Arc<ServerState>) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/openapi.json", get(openapi_spec_handler))
        .route("/api/mcp/oauth/callback", get(mcp_oauth_callback))
        .route("/api/auth/pair", post(pair))
        .route("/api/auth/pairing-code", post(create_pairing_code))
        .route("/api/auth/ws-ticket", post(create_ws_ticket))
        .route("/api/devices", get(get_devices))
        .route("/api/devices/{id}", delete(remove_device).patch(rename_device))
        .route("/api/rpc/{command}", post(rpc_dispatch))
        .route(
            "/api/webhooks/workflows/{slug}",
            post(inbound_workflow_webhook_handler)
                .layer(axum::extract::DefaultBodyLimit::max(2 * 1024 * 1024)),
        )
        .route("/api/webhooks/{trigger_id}", post(inbound_webhook_handler))
        .route("/api/attachments", post(upload_attachment_http))
        .route("/api/attachments/{id}", get(get_attachment_http))
        .route(
            "/api/sessions/{id}/workspace-file-stream",
            get(stream_session_workspace_file_http),
        )
        .route("/api/sessions/{id}/plans", get(list_captain_plans_http))
        .route("/api/events", get(ws_events))
        .route("/api/worker/capabilities", get(worker_capabilities))
        .route("/api/worker/telemetry", get(worker_telemetry))
        .route(
            "/api/worker/subagent-activity/{conversation_id}",
            get(worker_subagent_activity),
        )
        .route("/api/worker/sync-settings", post(worker_sync_settings))
        .route("/api/worker/tasks", post(worker_start_task))
        .route(
            "/api/worker/tasks/{remote_task_id}/bundle",
            post(worker_upload_task_bundle)
                .layer(axum::extract::DefaultBodyLimit::max(128 * 1024 * 1024)),
        )
        .route(
            "/api/worker/tasks/{remote_task_id}/cancel",
            post(worker_cancel_task),
        )
        .route(
            "/api/teamwork/mcp/run/{run_id}/task/{task_id}",
            post(teamwork_mcp_worker),
        )
        .route(
            "/api/teamwork/runs/{run_id}/bundle",
            get(teamwork_run_bundle),
        )
        .merge(project_sync::project_sync_routes())
        .merge(screen::screen_routes())
        .with_state(state)
        .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024))
        .layer(CorsLayer::permissive())
}

pub fn build_router(state: Arc<ServerState>, static_dir: Option<PathBuf>) -> Router {
    let api = build_api_router(state);

    if let Some(dir) = static_dir {
        let index = dir.join("index.html");
        api.fallback_service(ServeDir::new(dir).fallback(ServeFile::new(index)))
    } else {
        api
    }
}

/// Resolve the web UI static assets directory for the standalone `helix-server` binary:
/// 1. Explicit `--static-dir` / `HELIX_STATIC_DIR` when provided and non-empty.
/// 2. Sibling `dist/` directory next to the `helix-server` executable (when `index.html` exists).
/// 3. `./dist/` in the current working directory (when `index.html` exists).
pub fn resolve_static_dir(
    explicit: Option<PathBuf>,
    exe_path: Option<&std::path::Path>,
    cwd: Option<&std::path::Path>,
) -> Option<PathBuf> {
    if let Some(dir) = explicit.filter(|p| !p.as_os_str().is_empty()) {
        return Some(dir);
    }
    if let Some(exe_dir) = exe_path.and_then(|p| p.parent()) {
        let candidate = exe_dir.join("dist");
        if candidate.join("index.html").is_file() {
            return Some(candidate);
        }
    }
    if let Some(cwd_dir) = cwd {
        let candidate = cwd_dir.join("dist");
        if candidate.join("index.html").is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn build_router_with_asset_lookup(state: Arc<ServerState>, asset_lookup: AssetLookup) -> Router {
    build_api_router(state).fallback(move |uri: Uri| {
        let lookup = asset_lookup.clone();
        async move {
            let raw = uri.path().trim_start_matches('/');
            let rel = if raw.is_empty() { "index.html" } else { raw };
            if let Some((bytes, mime)) = lookup(rel) {
                return (StatusCode::OK, [(header::CONTENT_TYPE, mime)], bytes).into_response();
            }
            if !rel.contains('.') {
                if let Some((bytes, mime)) = lookup("index.html") {
                    return (StatusCode::OK, [(header::CONTENT_TYPE, mime)], bytes).into_response();
                }
            }
            StatusCode::NOT_FOUND.into_response()
        }
    })
}

pub async fn start_server_on(
    listener: tokio::net::TcpListener,
    router: Router,
    shutdown_rx: tokio::sync::oneshot::Receiver<()>,
) -> Result<(), String> {
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        })
        .await
        .map_err(|e| e.to_string())
}

async fn health(State(state): State<Arc<ServerState>>) -> Json<Value> {
    let environment_id = helix_core::worker_nodes::get_or_create_environment_id(&state.db)
        .await
        .ok();
    let version = state
        .external_updater
        .as_ref()
        .and_then(|provider| provider.current_version())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    Json(json!({
        "status": "ok",
        "environmentId": environment_id,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "version": version,
        "selfUpdateSupported": state.is_self_update_supported(),
        "updateTarget": state.update_target_kind(),
    }))
}

async fn openapi_spec_handler() -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        openapi::render_openapi_json(),
    )
        .into_response()
}

#[derive(Deserialize, Default)]
struct InboundWorkflowWebhookQuery {
    #[serde(default, alias = "project_id", rename = "projectId")]
    project_id: Option<String>,
}

async fn inbound_workflow_webhook_handler(
    State(state): State<Arc<ServerState>>,
    Path(slug): Path<String>,
    Query(query): Query<InboundWorkflowWebhookQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let rate_limit_key = format!(
        "workflow:{}:{}",
        slug.trim().to_ascii_lowercase(),
        query.project_id.as_deref().map(str::trim).unwrap_or("")
    );
    let rate_limit = helix_core::workflows::DEFAULT_WORKFLOW_WEBHOOK_RATE_LIMIT_PER_MINUTE;
    if !state
        .webhook_rate_limiter
        .check_and_record(&rate_limit_key, rate_limit)
    {
        let outcome = helix_core::workflows::InboundWorkflowWebhookOutcome {
            http_status: 429,
            status: helix_core::workflows::WORKFLOW_DELIVERY_STATUS_REJECTED_RATE_LIMITED
                .to_string(),
            signature_status: helix_core::workflows::SIGNATURE_STATUS_MISSING.to_string(),
            delivery_record_id: None,
            endpoint_id: None,
            workflow_id: None,
            workflow_slug: slug.trim().to_string(),
            delivery_id: None,
            run_id: None,
            session_id: None,
            mapped_inputs: None,
            replayed_from_id: None,
            error: Some(format!(
                "Rate limit exceeded (max {} deliveries/minute)",
                rate_limit
            )),
            code: None,
            details: None,
            binding_report: Vec::new(),
            binding_warnings: Vec::new(),
            duplicate: false,
        };
        return (StatusCode::TOO_MANY_REQUESTS, Json(outcome)).into_response();
    }

    let mut header_map = HashMap::new();
    for (name, value) in headers.iter() {
        if let Ok(val_str) = value.to_str() {
            header_map.insert(name.as_str().to_ascii_lowercase(), val_str.to_string());
        }
    }

    let outcome = helix_core::workflows::process_inbound_workflow_webhook(
        state.db.clone(),
        state.acp_manager.clone(),
        Some(state.event_sink.clone()),
        &slug,
        query.project_id.as_deref(),
        header_map,
        &body,
    )
    .await;

    let status =
        StatusCode::from_u16(outcome.http_status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(outcome)).into_response()
}

async fn inbound_webhook_handler(
    State(state): State<Arc<ServerState>>,
    Path(trigger_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let mut header_map = HashMap::new();
    for (name, value) in headers.iter() {
        if let Ok(val_str) = value.to_str() {
            header_map.insert(name.as_str().to_ascii_lowercase(), val_str.to_string());
        }
    }

    let outcome = helix_core::webhooks::process_inbound_webhook(
        state.db.clone(),
        state.acp_manager.clone(),
        Some(state.event_sink.clone()),
        &state.webhook_rate_limiter,
        &trigger_id,
        header_map,
        &body,
    )
    .await;

    let status = StatusCode::from_u16(outcome.http_status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(outcome)).into_response()
}

#[derive(Deserialize)]
struct McpOAuthCallbackQuery {
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    error_description: Option<String>,
}

async fn mcp_oauth_callback(
    State(state): State<Arc<ServerState>>,
    Query(query): Query<McpOAuthCallbackQuery>,
) -> impl IntoResponse {
    let Some(oauth_state) = query
        .state
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
    else {
        let html = helix_core::mcp_oauth::McpOAuthManager::render_error_html(
            "Missing OAuth state parameter.",
        );
        return (
            StatusCode::BAD_REQUEST,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            html,
        );
    };

    match service::complete_mcp_oauth_callback(
        &state.db,
        &state.acp_manager,
        oauth_state,
        query.code,
        query.error,
        query.error_description,
        Some(state.event_sink.clone()),
    )
    .await
    {
        Ok((_status, html)) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            html,
        ),
        Err(err) => {
            let html = helix_core::mcp_oauth::McpOAuthManager::render_error_html(&err);
            (
                StatusCode::BAD_REQUEST,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                html,
            )
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairRequest {
    code: String,
    device_id: String,
    device_name: String,
    #[serde(default)]
    scopes: Option<Vec<String>>,
}

async fn pair(
    State(state): State<Arc<ServerState>>,
    Json(body): Json<PairRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let res = state
        .auth
        .pair_device_with_scopes(
            &state.db,
            &body.code,
            &body.device_id,
            &body.device_name,
            body.scopes.as_deref(),
        )
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;
    let environment_id = helix_core::worker_nodes::get_or_create_environment_id(&state.db)
        .await
        .ok();

    Ok(Json(json!({
        "token": res.token,
        "deviceId": res.device_id,
        "deviceName": res.device_name,
        "scopes": res.scopes,
        "environmentId": environment_id,
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"),
    })))
}

pub(crate) async fn require_auth_scope(
    headers: &HeaderMap,
    state: &ServerState,
    required_scope: &str,
) -> Result<AuthenticatedDevice, (StatusCode, Json<Value>)> {
    let token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("");
    let device_id = headers
        .get("x-helix-device-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");

    let device = authenticate_device_token(&state.db, token, device_id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;

    let Some(device) = device else {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized: invalid or mismatched device token" })),
        ));
    };

    if !scopes_satisfy(&device.scopes, required_scope) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": format!("Forbidden: device token lacks required scope '{}'", required_scope)
            })),
        ));
    }

    Ok(device)
}

async fn require_auth(headers: &HeaderMap, state: &ServerState) -> Result<(), (StatusCode, Json<Value>)> {
    require_auth_scope(headers, state, SCOPE_RPC_FULL).await?;
    Ok(())
}

async fn create_ws_ticket(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let device = require_auth_scope(&headers, &state, SCOPE_WORKER_READ).await?;
    let info = state
        .auth
        .issue_ws_ticket(&device.device_id, &device.scopes, None)
        .await;
    Ok(Json(json!({
        "ticket": info.ticket,
        "expiresAt": info.expires_at,
    })))
}

pub fn render_qr_unicode(data: &str) -> Result<String, String> {
    let code = QrCode::new(data.as_bytes()).map_err(|e| e.to_string())?;
    Ok(code
        .render::<unicode::Dense1x2>()
        .dark_color(unicode::Dense1x2::Light)
        .light_color(unicode::Dense1x2::Dark)
        .build())
}

pub fn render_qr_svg(data: &str) -> Result<String, String> {
    let code = QrCode::new(data.as_bytes()).map_err(|e| e.to_string())?;
    Ok(code
        .render::<svg::Color>()
        .min_dimensions(200, 200)
        .dark_color(svg::Color("#000000"))
        .light_color(svg::Color("#ffffff"))
        .build())
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PairingCodeRequest {
    base_url: Option<String>,
}

async fn create_pairing_code(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: Option<Json<PairingCodeRequest>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let local_authorized = state.local_admin_token.as_deref().is_some_and(|expected| {
        !expected.is_empty()
            && headers
                .get(LOCAL_ADMIN_HEADER)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                == Some(expected)
    });
    if !local_authorized {
        require_auth(&headers, &state).await?;
    }
    let info = state.auth.generate_pairing_code().await;

    let origin = body
        .and_then(|b| b.0.base_url)
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            headers
                .get("host")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|h| !h.is_empty())
                .map(|h| format!("http://{}", h))
        });

    let pairing_url = origin.map(|base| format!("{}/?pair={}", base, info.code));
    let qr_target = pairing_url.as_deref().unwrap_or(&info.code);
    let qr_svg = render_qr_svg(qr_target).ok();

    Ok(Json(json!({
        "code": info.code,
        "expiresAt": info.expires_at,
        "pairingUrl": pairing_url,
        "qrSvg": qr_svg,
    })))
}

async fn get_devices(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;
    let devices = list_paired_devices(&state.db)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    Ok(Json(serde_json::to_value(devices).unwrap()))
}

async fn list_captain_plans_http(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;
    let plans = service::list_captain_plans(&state.db, id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    let payload = serde_json::to_value(plans)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))))?;
    Ok(Json(payload))
}

async fn remove_device(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;
    revoke_paired_device(&state.db, &id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RenameDeviceRequest {
    device_name: Option<String>,
    name: Option<String>,
}

async fn rename_device(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<RenameDeviceRequest>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;
    let device_name = body
        .device_name
        .or(body.name)
        .unwrap_or_default();
    let device = helix_core::auth::rename_paired_device(&state.db, &id, &device_name)
        .await
        .map_err(|e| {
            let status = if e == "Paired device not found" {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, Json(json!({ "error": e })))
        })?;
    Ok(Json(serde_json::to_value(device).unwrap()))
}

async fn worker_capabilities(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_READ).await?;
    let caps = service::get_local_worker_capabilities_with_telemetry(&state.db, &state.acp_manager)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    Ok(Json(serde_json::to_value(caps).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })?))
}

async fn worker_telemetry(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_READ).await?;
    let telemetry = service::get_local_worker_telemetry(&state.db, &state.acp_manager).await;
    Ok(Json(serde_json::to_value(telemetry).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })?))
}

async fn worker_subagent_activity(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(conversation_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_READ).await?;
    let snap = service::read_subagent_activity(conversation_id)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;
    Ok(Json(serde_json::to_value(snap).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })?))
}

fn extract_bearer_token(headers: &HeaderMap) -> &str {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("")
}

async fn teamwork_mcp_worker(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path((run_id, task_id)): Path<(String, String)>,
    body: Bytes,
) -> Response {
    let token = extract_bearer_token(&headers);
    if !state
        .acp_manager
        .task_tokens
        .verify_for_task(token, &run_id, &task_id)
        .await
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized: invalid or expired task token" })),
        )
            .into_response();
    }

    let resp_json = helix_core::teamwork::mcp::handle_worker_mcp_jsonrpc(
        &state.db,
        Some(&state.event_sink),
        Some(state.acp_manager.clone()),
        &run_id,
        &task_id,
        &body,
    )
    .await;

    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/json")],
        resp_json,
    )
        .into_response()
}

#[derive(Deserialize)]
struct BundleQuery {
    #[serde(rename = "ref")]
    git_ref: Option<String>,
}

async fn teamwork_run_bundle(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(run_id): Path<String>,
    Query(query): Query<BundleQuery>,
) -> Response {
    let token = extract_bearer_token(&headers);
    if !state
        .acp_manager
        .task_tokens
        .verify_for_run(token, &run_id)
        .await
    {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized: invalid or expired run token" })),
        )
            .into_response();
    }

    let repo_dir = match helix_core::worker::resolve_run_working_dir(&state.db, &run_id).await {
        Ok(dir) => dir,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response();
        }
    };
    let repo_dir_str = repo_dir.to_string_lossy().to_string();
    let target_ref = query
        .git_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("HEAD")
        .to_string();

    let resolve_dir = repo_dir_str.clone();
    let resolve_ref = target_ref.clone();
    let (repo_root_str, commit_sha) = match tokio::task::spawn_blocking(move || {
        let root = helix_core::worker::resolve_repo_root(&resolve_dir)?;
        let sha = helix_core::worker::resolve_commit_sha(&resolve_dir, &resolve_ref)?;
        Ok::<(String, String), String>((root.to_string_lossy().to_string(), sha))
    })
    .await
    {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response();
        }
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": format!("Bundle resolution failed: {}", e) })),
            )
                .into_response();
        }
    };

    let cache_key = (repo_root_str.clone(), commit_sha.clone());
    let cached_bytes = state.bundle_cache.lock().await.get(&cache_key).cloned();

    let bundle_bytes = match cached_bytes {
        Some(bytes) => bytes,
        None => {
            let gen_dir = repo_root_str.clone();
            let gen_sha = commit_sha.clone();
            match tokio::task::spawn_blocking(move || {
                helix_core::worker::create_git_bundle_bytes(&gen_dir, &gen_sha)
            })
            .await
            {
                Ok(Ok((_sha, bytes))) => {
                    let mut cache = state.bundle_cache.lock().await;
                    if cache.len() >= 16 {
                        cache.clear();
                    }
                    cache.insert(cache_key, bytes.clone());
                    bytes
                }
                Ok(Err(e)) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": e })),
                    )
                        .into_response();
                }
                Err(e) => {
                    return (
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": format!("Bundle creation failed: {}", e) })),
                    )
                        .into_response();
                }
            }
        }
    };

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(val) = HeaderValue::from_str(&commit_sha) {
        resp_headers.insert("x-helix-commit-sha", val);
    }
    (StatusCode::OK, resp_headers, bundle_bytes).into_response()
}

async fn worker_sync_settings(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_EXEC).await?;
    let payload: helix_core::worker::WorkerSettingsSyncPayload = serde_json::from_slice(&body)
        .map_err(|e| {
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({ "error": format!("Invalid WorkerSettingsSyncPayload: {}", e) })),
            )
        })?;
    let result = helix_core::worker::apply_worker_settings_sync_payload(
        &state.db,
        payload,
        Some(&state.event_sink),
    )
    .await
    .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;
    let body = serde_json::to_value(result).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })?;
    Ok(Json(body))
}

async fn worker_start_task(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>), (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_EXEC).await?;
    let spec: RemoteTaskSpec = serde_json::from_slice(&body).map_err(|e| {
        (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({ "error": format!("Invalid RemoteTaskSpec payload: {}", e) })),
        )
    })?;
    let accepted = state
        .peer_workers
        .start_task(
            state.db.clone(),
            state.acp_manager.clone(),
            state.event_sink.clone(),
            spec,
        )
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;
    let body = serde_json::to_value(accepted).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })?;
    Ok((StatusCode::ACCEPTED, Json(body)))
}

async fn worker_upload_task_bundle(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(remote_task_id): Path<String>,
    body: Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_EXEC).await?;
    if body.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Git bundle payload cannot be empty" })),
        ));
    }
    let size_bytes = body.len();
    let bundle_id = state
        .peer_workers
        .store_pushed_bundle(&remote_task_id, &body)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;
    Ok(Json(json!({
        "ok": true,
        "remoteTaskId": remote_task_id,
        "bundleId": bundle_id,
        "sizeBytes": size_bytes,
    })))
}

async fn worker_cancel_task(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(remote_task_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth_scope(&headers, &state, SCOPE_WORKER_EXEC).await?;
    state
        .peer_workers
        .cancel_task(
            &state.acp_manager,
            Some(&state.db),
            &state.event_sink,
            &remote_task_id,
        )
        .await
        .map_err(|e| (StatusCode::NOT_FOUND, Json(json!({ "error": e }))))?;
    Ok(Json(json!({
        "ok": true,
        "remoteTaskId": remote_task_id,
        "status": "cancelling",
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WsAuthQuery {
    #[serde(default)]
    pub(crate) ticket: Option<String>,
    #[serde(default)]
    pub(crate) token: Option<String>,
    #[serde(default)]
    pub(crate) device_id: Option<String>,
}

async fn ws_events(
    ws: WebSocketUpgrade,
    Query(query): Query<WsAuthQuery>,
    State(state): State<Arc<ServerState>>,
) -> Response {
    let authorized = if let Some(ticket) = query
        .ticket
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        match state.auth.consume_ws_ticket(ticket).await {
            Some((_dev_id, scopes)) => scopes_satisfy(&scopes, SCOPE_WORKER_READ),
            None => false,
        }
    } else if let (Some(token), Some(device_id)) = (
        query.token.as_deref().map(str::trim).filter(|s| !s.is_empty()),
        query.device_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    ) {
        verify_device_token_with_scope(&state.db, token, device_id, SCOPE_WORKER_READ)
            .await
            .unwrap_or(false)
    } else {
        false
    };

    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized WebSocket connection" })),
        )
            .into_response();
    }
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(socket: WebSocket, state: Arc<ServerState>) {
    let (mut sender, mut receiver) = socket.split();

    // Subscribe before replaying pending permissions so events emitted during replay are not missed.
    let mut rx = state.events_tx.subscribe();

    // Replay any currently pending permission requests so reconnecting devices (e.g. phones) can answer them.
    for pending in list_pending_permission_events(&state.acp_manager).await {
        let msg = json!({
            "event": "acp-permission-request",
            "payload": pending,
        })
        .to_string();
        if sender.send(WsMessage::Text(msg.into())).await.is_err() {
            return;
        }
    }

    let mut send_task = tokio::spawn(async move {
        let mut ping_interval = tokio::time::interval_at(
            tokio::time::Instant::now() + WS_PING_INTERVAL,
            WS_PING_INTERVAL,
        );
        ping_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                _ = ping_interval.tick() => {
                    if sender.send(WsMessage::Ping(Vec::new().into())).await.is_err() {
                        break;
                    }
                }
                recv = rx.recv() => {
                    match recv {
                        Ok(msg) => {
                            if sender.send(WsMessage::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            eprintln!(
                                "[helix-server] WebSocket subscriber lagged by {} events; requesting client resync",
                                skipped
                            );
                            let resync = json!({
                                "event": "ws-reconnected",
                                "payload": { "lagged": skipped },
                            })
                            .to_string();
                            if sender.send(WsMessage::Text(resync.into())).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });

    let state_recv = Arc::clone(&state);
    let mut recv_task = tokio::spawn(async move {
        while let Some(msg) = receiver.next().await {
            match msg {
                Ok(WsMessage::Text(text)) => {
                    if let Ok(envelope) = serde_json::from_str::<Value>(text.as_str()) {
                        if envelope.get("event").and_then(|v| v.as_str())
                            == Some("worker:mcp_response")
                        {
                            let payload = envelope.get("payload").unwrap_or(&Value::Null);
                            if let Some(request_id) =
                                payload.get("requestId").and_then(|v| v.as_str())
                            {
                                let remote_task_id =
                                    payload.get("remoteTaskId").and_then(|v| v.as_str());
                                let result = if let Some(err) =
                                    payload.get("error").and_then(|v| v.as_str())
                                {
                                    Err(err.to_string())
                                } else if let Some(body) =
                                    payload.get("body").and_then(|v| v.as_str())
                                {
                                    Ok(body.to_string())
                                } else if let Some(body_val) = payload.get("body") {
                                    Ok(body_val.to_string())
                                } else {
                                    Err("Missing body in worker:mcp_response".to_string())
                                };
                                state_recv
                                    .peer_workers
                                    .complete_mcp_response(request_id, remote_task_id, result)
                                    .await;
                            }
                        } else if envelope.get("event").and_then(|v| v.as_str())
                            == Some("pty:input")
                        {
                            let payload = envelope.get("payload").unwrap_or(&Value::Null);
                            if let (Some(pty_id), Some(data)) = (
                                payload.get("ptyId").and_then(|v| v.as_str()),
                                payload.get("data").and_then(|v| v.as_str()),
                            ) {
                                let _ = state_recv.acp_manager.pty_manager.write(pty_id, data);
                            }
                        } else if envelope.get("event").and_then(|v| v.as_str())
                            == Some("pty:resize")
                        {
                            let payload = envelope.get("payload").unwrap_or(&Value::Null);
                            if let (Some(pty_id), Some(cols), Some(rows)) = (
                                payload.get("ptyId").and_then(|v| v.as_str()),
                                payload
                                    .get("cols")
                                    .and_then(|v| v.as_u64())
                                    .and_then(|n| u16::try_from(n).ok()),
                                payload
                                    .get("rows")
                                    .and_then(|v| v.as_u64())
                                    .and_then(|n| u16::try_from(n).ok()),
                            ) {
                                let _ =
                                    state_recv.acp_manager.pty_manager.resize(pty_id, cols, rows);
                            }
                        }
                    }
                }
                Ok(WsMessage::Close(_)) | Err(_) => break,
                Ok(_) => {}
            }
        }
    });

    tokio::select! {
        _ = &mut send_task => {
            recv_task.abort();
        }
        _ = &mut recv_task => {
            send_task.abort();
        }
    }
}

fn str_arg(args: &Value, key: &str) -> Result<String, String> {
    args.get(key)
        .and_then(|v| v.as_str())
        .map(String::from)
        .ok_or_else(|| format!("missing required key {}", key))
}

fn opt_str_arg(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(|v| v.as_str()).map(String::from)
}

fn bool_arg(args: &Value, key: &str) -> Result<bool, String> {
    args.get(key)
        .and_then(|v| v.as_bool())
        .ok_or_else(|| format!("missing required boolean key {}", key))
}

fn opt_bool_arg(args: &Value, key: &str) -> Result<Option<bool>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_bool()
            .map(Some)
            .ok_or_else(|| format!("invalid boolean key {}", key)),
    }
}

fn opt_usize_arg(args: &Value, key: &str) -> Result<Option<usize>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .map(Some)
            .ok_or_else(|| format!("invalid integer key {}", key)),
    }
}

fn i64_arg(args: &Value, key: &str) -> Result<i64, String> {
    args.get(key)
        .and_then(|v| v.as_i64())
        .ok_or_else(|| format!("missing required integer key {}", key))
}

fn f64_arg(args: &Value, key: &str) -> Result<f64, String> {
    args.get(key)
        .and_then(|v| v.as_f64())
        .ok_or_else(|| format!("missing required number key {}", key))
}

fn json_arg<T: serde::de::DeserializeOwned>(args: &Value, key: &str) -> Result<T, String> {
    let val = args
        .get(key)
        .ok_or_else(|| format!("missing required key {}", key))?;
    serde_json::from_value(val.clone()).map_err(|e| format!("invalid {}: {}", key, e))
}

fn opt_json_arg<T: serde::de::DeserializeOwned>(
    args: &Value,
    key: &str,
) -> Result<Option<T>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(val) => serde_json::from_value(val.clone())
            .map(Some)
            .map_err(|e| format!("invalid {}: {}", key, e)),
    }
}

#[derive(Deserialize)]
struct AttachmentQuery {
    variant: Option<String>,
    token: Option<String>,
    device_id: Option<String>,
}

async fn upload_attachment_http(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    mut multipart: Multipart,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;

    let mut file_bytes: Option<Vec<u8>> = None;
    let mut file_name: Option<String> = None;
    let mut mime_type: Option<String> = None;
    let mut session_id: Option<String> = None;
    let mut kind: Option<String> = None;

    while let Some(field) = multipart.next_field().await.map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": format!("Invalid multipart upload: {}", e) })),
        )
    })? {
        let field_name = field.name().unwrap_or("").to_string();
        match field_name.as_str() {
            "file" => {
                if file_name.is_none() {
                    file_name = field.file_name().map(String::from);
                }
                if mime_type.is_none() {
                    mime_type = field.content_type().map(String::from);
                }
                let data = field.bytes().await.map_err(|e| {
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({ "error": format!("Failed to read uploaded file: {}", e) })),
                    )
                })?;
                file_bytes = Some(data.to_vec());
            }
            "sessionId" | "session_id" => {
                if let Ok(txt) = field.text().await {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        session_id = Some(trimmed.to_string());
                    }
                }
            }
            "kind" => {
                if let Ok(txt) = field.text().await {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        kind = Some(trimmed.to_string());
                    }
                }
            }
            "name" => {
                if let Ok(txt) = field.text().await {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        file_name = Some(trimmed.to_string());
                    }
                }
            }
            "mimeType" | "mime_type" => {
                if let Ok(txt) = field.text().await {
                    let trimmed = txt.trim();
                    if !trimmed.is_empty() {
                        mime_type = Some(trimmed.to_string());
                    }
                }
            }
            _ => {}
        }
    }

    let bytes = file_bytes.ok_or_else(|| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Missing 'file' field in multipart upload" })),
        )
    })?;
    let effective_mime = mime_type.unwrap_or_else(|| "application/octet-stream".to_string());
    let stored = service::upload_attachment_bytes(
        &state.db,
        &state.acp_manager,
        session_id,
        &bytes,
        effective_mime,
        file_name,
        kind,
    )
    .await
    .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))))?;

    let val = serde_json::to_value(stored).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })?;
    Ok(Json(val))
}

async fn get_attachment_http(
    State(state): State<Arc<ServerState>>,
    Path(id): Path<String>,
    Query(query): Query<AttachmentQuery>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let header_token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("");
    let header_device = headers
        .get("x-helix-device-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");

    let token = if !header_token.is_empty() {
        header_token
    } else {
        query.token.as_deref().map(str::trim).unwrap_or("")
    };
    let device_id = if !header_device.is_empty() {
        header_device
    } else {
        query.device_id.as_deref().map(str::trim).unwrap_or("")
    };

    let ok = verify_device_token_with_scope(&state.db, token, device_id, SCOPE_RPC_FULL)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    if !ok {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        ));
    }

    let variant = query.variant.as_deref().unwrap_or("full");
    let (bytes, mime_type, name, _actual_variant) = helix_core::attachments::read_attachment_bytes(
        &state.db,
        &state.acp_manager.attachment_store,
        &id,
        variant,
    )
    .await
    .map_err(|e| (StatusCode::NOT_FOUND, Json(json!({ "error": e }))))?;

    let safe_mime = sanitize_attachment_mime(&mime_type);
    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        axum::http::HeaderValue::from_str(&safe_mime)
            .unwrap_or_else(|_| axum::http::HeaderValue::from_static("application/octet-stream")),
    );
    resp_headers.insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("private, max-age=31536000, immutable"),
    );
    resp_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        axum::http::HeaderValue::from_static("nosniff"),
    );
    resp_headers.insert(
        header::CONTENT_SECURITY_POLICY,
        axum::http::HeaderValue::from_static("default-src 'none'; sandbox"),
    );
    if !is_safe_inline_raster_mime(&safe_mime) {
        let disposition = build_attachment_disposition(name.as_deref());
        let val = axum::http::HeaderValue::from_str(&disposition)
            .unwrap_or_else(|_| axum::http::HeaderValue::from_static("attachment"));
        resp_headers.insert(header::CONTENT_DISPOSITION, val);
    }

    Ok((StatusCode::OK, resp_headers, bytes).into_response())
}

#[derive(Deserialize)]
struct WorkspaceMediaStreamQuery {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    token: Option<String>,
    #[serde(default, alias = "deviceId")]
    device_id: Option<String>,
}

async fn stream_media_source_body(
    source: service::WorkspaceMediaSource,
    start: u64,
    len: u64,
) -> Result<Body, std::io::Error> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    match source {
        service::WorkspaceMediaSource::InMemory { bytes, .. } => {
            let start_idx = (start as usize).min(bytes.len());
            let end_idx = start_idx.saturating_add(len as usize).min(bytes.len());
            Ok(Body::from(Bytes::copy_from_slice(&bytes[start_idx..end_idx])))
        }
        service::WorkspaceMediaSource::LocalFile { path, .. } => {
            let mut file = tokio::fs::File::open(&path).await?;
            file.seek(std::io::SeekFrom::Start(start)).await?;
            let reader = file.take(len);
            let stream = futures::stream::try_unfold(
                (reader, vec![0u8; 64 * 1024]),
                |(mut reader, mut buf)| async move {
                    let n = reader.read(&mut buf).await?;
                    if n == 0 {
                        Ok::<_, std::io::Error>(None)
                    } else {
                        let chunk = Bytes::copy_from_slice(&buf[..n]);
                        Ok(Some((chunk, (reader, buf))))
                    }
                },
            );
            Ok(Body::from_stream(stream))
        }
    }
}

async fn stream_session_workspace_file_http(
    State(state): State<Arc<ServerState>>,
    Path(id): Path<String>,
    Query(query): Query<WorkspaceMediaStreamQuery>,
    headers: HeaderMap,
) -> Result<Response, (StatusCode, Json<Value>)> {
    let header_token = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ").or_else(|| s.strip_prefix("bearer ")))
        .map(str::trim)
        .unwrap_or("");
    let header_device = headers
        .get("x-helix-device-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");

    let token = if !header_token.is_empty() {
        header_token
    } else {
        query.token.as_deref().map(str::trim).unwrap_or("")
    };
    let device_id = if !header_device.is_empty() {
        header_device
    } else {
        query.device_id.as_deref().map(str::trim).unwrap_or("")
    };

    let ok = verify_device_token_with_scope(&state.db, token, device_id, SCOPE_RPC_FULL)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))))?;
    if !ok {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "Unauthorized" })),
        ));
    }

    let requested_path = query
        .path
        .as_deref()
        .map(str::trim)
        .unwrap_or("");
    if requested_path.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Missing 'path' query parameter" })),
        ));
    }

    let source = service::resolve_session_workspace_media_source(
        &state.db,
        Some(&state.acp_manager.secret_store),
        id,
        requested_path.to_string(),
    )
    .await
    .map_err(|e| {
        let status = if e.contains("outside the workspace directory") {
            StatusCode::FORBIDDEN
        } else if e.contains("cannot be empty") {
            StatusCode::BAD_REQUEST
        } else {
            StatusCode::NOT_FOUND
        };
        (status, Json(json!({ "error": e })))
    })?;

    let total_size = source.size_bytes();
    let safe_mime = sanitize_attachment_mime(source.mime_type());

    let mut resp_headers = HeaderMap::new();
    resp_headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_str(&safe_mime)
            .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
    );
    resp_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    resp_headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    resp_headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );

    let raw_range = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if let Some(range_str) = raw_range {
        match service::parse_http_byte_range(range_str, total_size) {
            Err(()) => {
                if let Ok(val) = HeaderValue::from_str(&format!("bytes */{}", total_size)) {
                    resp_headers.insert(header::CONTENT_RANGE, val);
                }
                resp_headers.insert(header::CONTENT_LENGTH, HeaderValue::from_static("0"));
                return Ok((StatusCode::RANGE_NOT_SATISFIABLE, resp_headers, Body::empty()).into_response());
            }
            Ok(Some((start, end))) => {
                let len = end - start + 1;
                if let Ok(val) =
                    HeaderValue::from_str(&format!("bytes {}-{}/{}", start, end, total_size))
                {
                    resp_headers.insert(header::CONTENT_RANGE, val);
                }
                if let Ok(val) = HeaderValue::from_str(&len.to_string()) {
                    resp_headers.insert(header::CONTENT_LENGTH, val);
                }
                let body = stream_media_source_body(source, start, len)
                    .await
                    .map_err(|e| {
                        (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(json!({ "error": e.to_string() })),
                        )
                    })?;
                return Ok((StatusCode::PARTIAL_CONTENT, resp_headers, body).into_response());
            }
            Ok(None) => {}
        }
    }

    if let Ok(val) = HeaderValue::from_str(&total_size.to_string()) {
        resp_headers.insert(header::CONTENT_LENGTH, val);
    }
    let body = stream_media_source_body(source, 0, total_size)
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": e.to_string() })),
            )
        })?;
    Ok((StatusCode::OK, resp_headers, body).into_response())
}

fn sanitize_attachment_mime(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
        || axum::http::HeaderValue::from_str(trimmed).is_err()
    {
        "application/octet-stream".to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_safe_inline_raster_mime(mime: &str) -> bool {
    let base = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp"
    )
}

fn build_attachment_disposition(name: Option<&str>) -> String {
    if let Some(raw_name) = name {
        let safe_name: String = raw_name
            .chars()
            .filter(|c| {
                c.is_ascii()
                    && !c.is_ascii_control()
                    && !matches!(c, '"' | '\\' | '/' | ';')
            })
            .take(128)
            .collect::<String>()
            .trim()
            .to_string();
        if !safe_name.is_empty() {
            return format!("attachment; filename=\"{}\"", safe_name);
        }
    }
    "attachment".to_string()
}

async fn rpc_dispatch(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Path(command): Path<String>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_auth(&headers, &state).await?;
    let args = body.map(|b| b.0).unwrap_or(Value::Object(Default::default()));

    let res = Box::pin(dispatch_command(&state, &command, &args)).await;
    match res {
        Ok(val) => Ok(Json(val)),
        Err(err) => Err((StatusCode::BAD_REQUEST, Json(json!({ "error": err })))),
    }
}

async fn try_dispatch_issue_and_filter_rpc(
    state: &ServerState,
    command: &str,
    args: &Value,
) -> Option<Result<Value, String>> {
    let db = &state.db;
    let acp = &state.acp_manager;
    match command {
        "list_all_issues" => Some(
            async {
                let filter: Option<helix_core::source_control::CrossProjectIssueFilter> = args
                    .get("filter")
                    .and_then(|v| serde_json::from_value(v.clone()).ok());
                let force_refresh = args.get("forceRefresh").and_then(|v| v.as_bool());
                let res =
                    Box::pin(service::list_all_issues(db, acp, filter, force_refresh)).await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "list_sessions_for_issue" => Some(
            async {
                let res = service::list_sessions_for_issue(
                    db,
                    str_arg(args, "projectId")?,
                    str_arg(args, "issueKey")?,
                )
                .await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "get_issue_view_state" => Some(
            async {
                let res = service::get_issue_view_state(db, str_arg(args, "scopeKey")?).await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "save_issue_view_state" => Some(
            async {
                let filters_val = args
                    .get("filters")
                    .ok_or_else(|| "Missing 'filters'".to_string())?;
                let filters: helix_core::models::IssueFilterState =
                    serde_json::from_value(filters_val.clone())
                        .map_err(|e| format!("Invalid 'filters': {}", e))?;
                let res = service::save_issue_view_state(
                    db,
                    str_arg(args, "scopeKey")?,
                    filters,
                    opt_str_arg(args, "activePresetId"),
                )
                .await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "list_issue_filter_presets" => Some(
            async {
                let res = service::list_issue_filter_presets(db).await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "create_issue_filter_preset" => Some(
            async {
                let filters_val = args
                    .get("filters")
                    .ok_or_else(|| "Missing 'filters'".to_string())?;
                let filters: helix_core::models::IssueFilterState =
                    serde_json::from_value(filters_val.clone())
                        .map_err(|e| format!("Invalid 'filters': {}", e))?;
                let res =
                    service::create_issue_filter_preset(db, str_arg(args, "name")?, filters)
                        .await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "update_issue_filter_preset" => Some(
            async {
                let filters_val = args
                    .get("filters")
                    .ok_or_else(|| "Missing 'filters'".to_string())?;
                let filters: helix_core::models::IssueFilterState =
                    serde_json::from_value(filters_val.clone())
                        .map_err(|e| format!("Invalid 'filters': {}", e))?;
                let res = service::update_issue_filter_preset(
                    db,
                    str_arg(args, "id")?,
                    str_arg(args, "name")?,
                    filters,
                )
                .await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "delete_issue_filter_preset" => Some(
            async {
                service::delete_issue_filter_preset(db, str_arg(args, "id")?).await?;
                Ok(Value::Null)
            }
            .await,
        ),
        "get_pr_view_state" => Some(
            async {
                let res = service::get_pr_view_state(db, str_arg(args, "scopeKey")?).await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "save_pr_view_state" => Some(
            async {
                let filters_val = args
                    .get("filters")
                    .ok_or_else(|| "Missing 'filters'".to_string())?;
                let filters: helix_core::models::PrFilterState =
                    serde_json::from_value(filters_val.clone())
                        .map_err(|e| format!("Invalid 'filters': {}", e))?;
                let res = service::save_pr_view_state(
                    db,
                    str_arg(args, "scopeKey")?,
                    filters,
                    opt_str_arg(args, "activePresetId"),
                )
                .await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "list_pr_filter_presets" => Some(
            async {
                let res = service::list_pr_filter_presets(db).await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "create_pr_filter_preset" => Some(
            async {
                let filters_val = args
                    .get("filters")
                    .ok_or_else(|| "Missing 'filters'".to_string())?;
                let filters: helix_core::models::PrFilterState =
                    serde_json::from_value(filters_val.clone())
                        .map_err(|e| format!("Invalid 'filters': {}", e))?;
                let res =
                    service::create_pr_filter_preset(db, str_arg(args, "name")?, filters).await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "update_pr_filter_preset" => Some(
            async {
                let filters_val = args
                    .get("filters")
                    .ok_or_else(|| "Missing 'filters'".to_string())?;
                let filters: helix_core::models::PrFilterState =
                    serde_json::from_value(filters_val.clone())
                        .map_err(|e| format!("Invalid 'filters': {}", e))?;
                let res = service::update_pr_filter_preset(
                    db,
                    str_arg(args, "id")?,
                    str_arg(args, "name")?,
                    filters,
                )
                .await?;
                serde_json::to_value(res).map_err(|e| e.to_string())
            }
            .await,
        ),
        "delete_pr_filter_preset" => Some(
            async {
                service::delete_pr_filter_preset(db, str_arg(args, "id")?).await?;
                Ok(Value::Null)
            }
            .await,
        ),
        _ => None,
    }
}

enum DispatchError {
    Err(String),
    Unhandled,
}

impl From<String> for DispatchError {
    fn from(s: String) -> Self {
        DispatchError::Err(s)
    }
}

async fn dispatch_command(state: &ServerState, command: &str, args: &Value) -> Result<Value, String> {
    if let Some(res) = Box::pin(project_sync::try_dispatch_rpc(state, command, args)).await {
        return res;
    }
    if let Some(res) = Box::pin(try_dispatch_issue_and_filter_rpc(state, command, args)).await {
        return res;
    }
    match Box::pin(dispatch_command_core(state, command, args)).await {
        Ok(val) => return Ok(val),
        Err(DispatchError::Err(err)) => return Err(err),
        Err(DispatchError::Unhandled) => {}
    }
    match Box::pin(dispatch_command_extended(state, command, args)).await {
        Ok(val) => return Ok(val),
        Err(DispatchError::Err(err)) => return Err(err),
        Err(DispatchError::Unhandled) => {}
    }
    Box::pin(dispatch_command_tail(state, command, args)).await
}

async fn dispatch_command_core(
    state: &ServerState,
    command: &str,
    args: &Value,
) -> Result<Value, DispatchError> {
    let db = &state.db;
    let acp = &state.acp_manager;
    let sink = Some(state.event_sink.clone());

    match command {
        "create_project" => {
            let validated_base_branch =
                helix_core::models::validate_and_normalize_worktree_base_branch(
                    opt_str_arg(args, "worktreeBaseBranch").as_deref(),
                )?;
            let mut res = service::create_project(
                db,
                str_arg(args, "name")?,
                str_arg(args, "description")?,
                str_arg(args, "instructions")?,
                str_arg(args, "workingDir")?,
                opt_str_arg(args, "defaultAgentConnectionId"),
                opt_str_arg(args, "defaultConfigOptions"),
                opt_str_arg(args, "permissionPolicy"),
            )
            .await?;
            if let Some(base_branch) = validated_base_branch {
                res = service::update_project_worktree_base_branch(
                    db,
                    res.id.clone(),
                    Some(base_branch),
                )
                .await?;
            }
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_projects" => {
            let res = service::list_projects(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_project" => {
            let res = service::get_project(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project" => {
            let id = str_arg(args, "id")?;
            let validated_base_branch = if args.get("worktreeBaseBranch").is_some() {
                Some(
                    helix_core::models::validate_and_normalize_worktree_base_branch(
                        opt_str_arg(args, "worktreeBaseBranch").as_deref(),
                    )?,
                )
            } else {
                None
            };
            let mut res = service::update_project(
                db,
                acp,
                id.clone(),
                str_arg(args, "name")?,
                str_arg(args, "description")?,
                str_arg(args, "instructions")?,
                str_arg(args, "workingDir")?,
                opt_str_arg(args, "defaultAgentConnectionId"),
                opt_str_arg(args, "defaultConfigOptions"),
                opt_str_arg(args, "permissionPolicy"),
            )
            .await?;
            if let Some(base_branch) = validated_base_branch {
                res = service::update_project_worktree_base_branch(db, id.clone(), base_branch)
                    .await?;
            }
            let lifecycle_status = opt_str_arg(args, "lifecycleStatus");
            let pinned = opt_bool_arg(args, "pinned")?;
            let group_name = if args.get("groupName").is_some() {
                Some(opt_str_arg(args, "groupName"))
            } else {
                None
            };
            let sort_order = args.get("sortOrder").and_then(|v| v.as_i64());
            let accent_color = if args.get("accentColor").is_some() {
                Some(opt_str_arg(args, "accentColor"))
            } else {
                None
            };
            if lifecycle_status.is_some()
                || pinned.is_some()
                || group_name.is_some()
                || sort_order.is_some()
                || accent_color.is_some()
            {
                res = service::update_project_metadata(
                    db,
                    acp,
                    Some(&state.event_sink),
                    id,
                    helix_core::models::UpdateProjectMetadataInput {
                        lifecycle_status,
                        pinned,
                        group_name,
                        sort_order,
                        accent_color,
                    },
                )
                .await?;
            } else {
                helix_core::activity::emit_project_activity_updated(
                    db,
                    acp,
                    Some(&state.event_sink),
                    &res.id,
                )
                .await;
            }
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_metadata" => {
            let id = str_arg(args, "id")?;
            let input: helix_core::models::UpdateProjectMetadataInput = json_arg(args, "input")?;
            let res = service::update_project_metadata(
                db,
                acp,
                Some(&state.event_sink),
                id,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_project_lifecycle_status" => {
            let id = str_arg(args, "id")?;
            let lifecycle_status = str_arg(args, "lifecycleStatus")?;
            let res = service::set_project_lifecycle_status(
                db,
                acp,
                Some(&state.event_sink),
                id,
                lifecycle_status,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_project_pinned" => {
            let id = str_arg(args, "id")?;
            let pinned = bool_arg(args, "pinned")?;
            let res =
                service::set_project_pinned(db, acp, Some(&state.event_sink), id, pinned).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_project_group" => {
            let id = str_arg(args, "id")?;
            let group_name = opt_str_arg(args, "groupName");
            let res =
                service::set_project_group(db, acp, Some(&state.event_sink), id, group_name)
                    .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "reorder_projects" => {
            let project_ids: Vec<String> = json_arg(args, "projectIds")?;
            let res =
                service::reorder_projects(db, acp, Some(&state.event_sink), project_ids).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_project" => {
            let id = str_arg(args, "id")?;
            service::delete_project(db, acp, id.clone()).await?;
            helix_core::notifications::emit_inbox_updated(
                Some(&state.event_sink),
                "project_deleted",
                Some(&id),
                None,
            );
            Ok(Value::Null)
        }
        "create_skill" => {
            let res = service::create_skill(
                db,
                str_arg(args, "projectId")?,
                str_arg(args, "name")?,
                str_arg(args, "content")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_skills_for_project" => {
            let res = service::list_skills_for_project(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_skill" => {
            let res = service::update_skill(
                db,
                str_arg(args, "id")?,
                str_arg(args, "name")?,
                str_arg(args, "content")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_skill" => {
            service::delete_skill(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "list_agent_skills" => {
            let res = service::list_agent_skills(db, opt_str_arg(args, "projectId")).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_agent_skill" => {
            let res = service::get_agent_skill(
                db,
                str_arg(args, "skillKey")?,
                opt_str_arg(args, "projectId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "save_agent_skill" => {
            let input: helix_core::skills::SaveAgentSkillInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "missing required key input".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::save_agent_skill(db, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_agent_skill" => {
            let scope: helix_core::skills::SkillScope = serde_json::from_value(
                args.get("scope")
                    .cloned()
                    .ok_or_else(|| "missing required key scope".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            service::delete_agent_skill(
                db,
                scope,
                str_arg(args, "name")?,
                opt_str_arg(args, "projectId"),
            )
            .await?;
            Ok(Value::Null)
        }
        "set_agent_skill_enabled" => {
            service::set_agent_skill_enabled(
                db,
                str_arg(args, "skillKey")?,
                bool_arg(args, "enabled")?,
                opt_str_arg(args, "projectId"),
            )
            .await?;
            Ok(Value::Null)
        }
        "get_agent_skills_catalog_injection_enabled" => {
            let res = service::get_agent_skills_catalog_injection_enabled(db).await;
            Ok(json!(res))
        }
        "set_agent_skills_catalog_injection_enabled" => {
            service::set_agent_skills_catalog_injection_enabled(db, bool_arg(args, "enabled")?)
                .await?;
            Ok(Value::Null)
        }
        "create_session" => {
            let worker_node_id = opt_str_arg(args, "workerNodeId");
            let remote_working_dir = opt_str_arg(args, "remoteWorkingDir");
            let remote_sync_mode = opt_str_arg(args, "remoteSyncMode");
            let save_project_mapping = args.get("saveProjectMapping").and_then(|v| v.as_bool());
            let session_kind = opt_str_arg(args, "sessionKind");
            let parent_session_id = opt_str_arg(args, "parentSessionId");
            let worker_opts = if worker_node_id.is_some()
                || remote_working_dir.is_some()
                || remote_sync_mode.is_some()
                || save_project_mapping.is_some()
            {
                Some(helix_core::worker::CreateSessionWorkerOptions {
                    worker_node_id,
                    remote_working_dir,
                    remote_sync_mode,
                    save_project_mapping,
                })
            } else {
                None
            };
            let res = service::create_session_with_worker_kind_and_parent(
                db,
                opt_str_arg(args, "projectId"),
                str_arg(args, "title")?,
                opt_str_arg(args, "agentConnectionId"),
                worker_opts,
                session_kind,
                parent_session_id,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "handoff_session_worker" => {
            let raw = args.get("input").cloned().unwrap_or_else(|| args.clone());
            let input: helix_core::worker::HandoffSessionWorkerInput =
                serde_json::from_value(raw).map_err(|e| e.to_string())?;
            let res = service::handoff_session_worker(db, acp, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_sessions_for_project" => {
            let res = service::list_sessions_for_project(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_standalone_sessions" => {
            let res = service::list_standalone_sessions(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session" => {
            let res = service::get_session(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_session_title" => {
            let res =
                service::update_session_title(db, str_arg(args, "id")?, str_arg(args, "title")?)
                    .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "generate_session_title" => {
            let user_prompt = str_arg(args, "userPrompt")?;
            let assistant_reply = opt_str_arg(args, "assistantReply").unwrap_or_default();
            let agent_connection_id = opt_str_arg(args, "agentConnectionId");
            let working_dir = opt_str_arg(args, "workingDir")
                .map(|d| helix_core::worker::peer::expand_tilde(&d))
                .filter(|d| !d.trim().is_empty());
            let title_prompt =
                service::build_title_generation_prompt(&user_prompt, &assistant_reply);
            let (generated_raw, _) = service::run_ephemeral_acp_prompt(
                db,
                acp.secret_store.as_ref(),
                agent_connection_id,
                working_dir,
                title_prompt,
                std::time::Duration::from_secs(20),
            )
            .await?;
            let generated = service::sanitize_generated_title(&generated_raw);
            Ok(json!({ "title": generated }))
        }
        "update_session_agent" => {
            let res = service::update_session_agent(
                db,
                acp,
                str_arg(args, "id")?,
                opt_str_arg(args, "agentConnectionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_session_project" => {
            let apply_default = args
                .get("applyProjectDefaultAgent")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let res = service::update_session_project(
                db,
                acp,
                str_arg(args, "id")?,
                opt_str_arg(args, "projectId"),
                apply_default,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_session" => {
            let id = str_arg(args, "id")?;
            let project_id = service::get_session(db, id.clone())
                .await
                .ok()
                .and_then(|s| s.project_id);
            service::delete_session_with_events(db, acp, Some(&state.event_sink), id.clone())
                .await?;
            helix_core::notifications::emit_inbox_updated(
                Some(&state.event_sink),
                "session_deleted",
                project_id.as_deref(),
                Some(&id),
            );
            if let Some(pid) = project_id {
                helix_core::activity::emit_project_activity_updated(
                    db,
                    acp,
                    Some(&state.event_sink),
                    &pid,
                )
                .await;
            }
            Ok(Value::Null)
        }
        "create_message" => {
            let session_id = str_arg(args, "sessionId")?;
            let role = str_arg(args, "role")?;
            let content = str_arg(args, "content")?;
            let attachments: Option<Vec<service::PromptAttachment>> = args
                .get("attachments")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| e.to_string())?;
            let had_pending_question = if role == "user" {
                sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(1) FROM pending_session_questions WHERE session_id = ?",
                )
                .bind(&session_id)
                .fetch_one(db)
                .await
                .unwrap_or(0)
                    > 0
            } else {
                false
            };
            let res = service::create_message_with_store(
                db,
                acp,
                session_id.clone(),
                role.clone(),
                content,
                attachments,
            )
            .await?;
            if had_pending_question {
                let project_id = service::get_session(db, session_id.clone())
                    .await
                    .ok()
                    .and_then(|s| s.project_id);
                helix_core::notifications::emit_inbox_updated(
                    Some(&state.event_sink),
                    "question_answered",
                    project_id.as_deref(),
                    Some(&session_id),
                );
                if let Some(pid) = project_id {
                    helix_core::activity::emit_project_activity_updated(
                        db,
                        acp,
                        Some(&state.event_sink),
                        &pid,
                    )
                    .await;
                }
            }
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upload_attachment" => {
            let res = service::upload_attachment_base64(
                db,
                acp,
                opt_str_arg(args, "sessionId"),
                str_arg(args, "data")?,
                str_arg(args, "mimeType")?,
                opt_str_arg(args, "name"),
                opt_str_arg(args, "kind"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_attachment_data" => {
            let res = service::get_attachment_data(
                db,
                acp,
                str_arg(args, "attachmentId")?,
                opt_str_arg(args, "variant"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_attachment_storage_stats" => {
            let res = service::get_attachment_storage_stats(db, acp).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "cleanup_attachments" => {
            let max_age_days = args
                .get("maxAgeDays")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32);
            let res = service::cleanup_attachments(db, acp, max_age_days).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_storage_stats" => {
            let res = service::get_storage_stats(db, acp).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "preview_storage_cleanup" => {
            let request: helix_core::storage::StorageCleanupRequest = serde_json::from_value(
                args.get("request")
                    .cloned()
                    .ok_or_else(|| "missing required key request".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::preview_storage_cleanup(db, acp, request).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "run_storage_cleanup" => {
            let request: helix_core::storage::StorageCleanupRequest = serde_json::from_value(
                args.get("request")
                    .cloned()
                    .ok_or_else(|| "missing required key request".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::execute_storage_cleanup(db, acp, request).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "compact_database" => {
            let res = service::execute_storage_cleanup(
                db,
                acp,
                helix_core::storage::StorageCleanupRequest {
                    operation: helix_core::storage::StorageCleanupOperation::CompactDatabase,
                    older_than_days: None,
                    session_id: None,
                    project_id: None,
                },
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_storage_retention_config" => {
            let res = service::get_storage_retention_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_storage_retention_config" => {
            let enabled = bool_arg(args, "enabled")?;
            let retention_days_u64 = args
                .get("retentionDays")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "missing required integer key retentionDays".to_string())?;
            let retention_days = u32::try_from(retention_days_u64)
                .map_err(|_| "retentionDays out of range".to_string())?;
            let res = service::update_storage_retention_config(db, enabled, retention_days).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_messages_for_session" => {
            let include_internal = args
                .get("includeInternal")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let res = service::list_messages_for_session_with_options(
                db,
                str_arg(args, "sessionId")?,
                include_internal,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_captain_internal_messages" => {
            let limit = args
                .get("limit")
                .and_then(|v| v.as_u64())
                .and_then(|v| usize::try_from(v).ok());
            let before_created_at = opt_str_arg(args, "beforeCreatedAt");
            let before_id = opt_str_arg(args, "beforeId");
            let max_content_bytes = args
                .get("maxContentBytes")
                .and_then(|v| v.as_u64())
                .and_then(|v| usize::try_from(v).ok());
            let res = service::list_captain_internal_messages(
                db,
                str_arg(args, "sessionId")?,
                limit,
                before_created_at,
                before_id,
                max_content_bytes,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_captain_internal_message" => {
            let res = service::get_captain_internal_message(
                db,
                str_arg(args, "sessionId")?,
                str_arg(args, "messageId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_captain_live_state" => {
            let res = service::get_captain_live_state(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "resume_captain_monitoring" => {
            let res = service::resume_captain_monitoring(
                Some(state.event_sink.clone()),
                db,
                acp,
                str_arg(args, "sessionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_captain_workstreams" => {
            let res =
                service::list_captain_workstreams(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_captain_plans" => {
            let res = service::list_captain_plans(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_all_workstreams" => {
            let project_id = opt_str_arg(args, "projectId");
            let include_dismissed = opt_bool_arg(args, "includeDismissed")?;
            let res =
                service::list_all_workstreams(db, acp, project_id, include_dismissed).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "dismiss_captain_workstream" => {
            let res = service::dismiss_captain_workstream(
                db,
                acp,
                Some(&state.event_sink),
                str_arg(args, "sessionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "restore_captain_workstream" => {
            let res = service::restore_captain_workstream(
                db,
                acp,
                Some(&state.event_sink),
                str_arg(args, "sessionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "clear_completed_captain_workstreams" => {
            let captain_id = opt_str_arg(args, "sessionId")
                .or_else(|| opt_str_arg(args, "captainSessionId"))
                .ok_or_else(|| "Missing required argument 'sessionId'".to_string())?;
            let res = service::clear_completed_captain_workstreams(
                db,
                acp,
                Some(&state.event_sink),
                captain_id,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_captain_workstream_status" => {
            let res = service::set_captain_workstream_status(
                db,
                acp,
                Some(&state.event_sink),
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "status"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_captain_wakeups" => {
            let session_id = str_arg(args, "sessionId")?;
            let res =
                helix_core::captain_wakeups::list_pending_captain_wakeups(db, &session_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "cancel_captain_wakeup" => {
            let wakeup_id = opt_str_arg(args, "wakeupId")
                .or_else(|| opt_str_arg(args, "id"))
                .ok_or_else(|| "Missing required argument 'wakeupId'".to_string())?;
            let session_id = opt_str_arg(args, "sessionId");
            let res = if let Some(sid) = session_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                helix_core::captain_wakeups::cancel_captain_wakeup(db, sid, Some(&wakeup_id), None)
                    .await?
                    .into_iter()
                    .next()
            } else {
                helix_core::captain_wakeups::cancel_captain_wakeup_by_id(db, &wakeup_id).await?
            };
            if let Some(ref item) = res {
                helix_core::captain_wakeups::emit_captain_wakeups_updated(
                    Some(&state.event_sink),
                    &item.session_id,
                );
            }
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_interrupted_sessions" => {
            let res = helix_core::recovery::list_interrupted_sessions_for_runtime(
                db,
                Some(acp.as_ref()),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "resume_interrupted_sessions" => {
            let session_ids: Option<Vec<String>> = opt_json_arg(args, "sessionIds")?;
            let all = args.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
            let selection =
                helix_core::recovery::resolve_interrupted_session_selection(session_ids, all)?;
            let res = helix_core::recovery::resume_interrupted_sessions(
                Some(state.event_sink.clone()),
                db,
                acp,
                selection,
                false,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "dismiss_interrupted_sessions" => {
            let session_ids: Option<Vec<String>> = opt_json_arg(args, "sessionIds")?;
            let all = args.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
            let selection =
                helix_core::recovery::resolve_interrupted_session_selection(session_ids, all)?;
            let res = helix_core::recovery::dismiss_interrupted_sessions(
                Some(&state.event_sink),
                db,
                Some(acp.as_ref()),
                selection,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_host_resource_snapshot" => {
            let res = service::get_host_resource_snapshot(db, acp).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_worktree_storage_summary" => {
            let res = service::list_worktree_storage_summary(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "cleanup_merged_worktrees" => {
            let project_id = opt_str_arg(args, "projectId");
            let paths: Option<Vec<String>> = args
                .get("paths")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let force = args.get("force").and_then(|v| v.as_bool());
            let res = service::cleanup_merged_worktrees(
                db,
                acp,
                Some(&state.event_sink),
                project_id,
                paths,
                force,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_queued_workstreams" => {
            let res = service::list_queued_workstreams(acp);
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "force_start_queued_workstream" => {
            let key = opt_str_arg(args, "sessionId")
                .or_else(|| opt_str_arg(args, "id"))
                .ok_or_else(|| "Missing required 'sessionId' or 'id'".to_string())?;
            let res = service::force_start_queued_workstream(
                sink,
                db.clone(),
                Arc::clone(acp),
                key,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "cancel_queued_workstream" => {
            let key = opt_str_arg(args, "sessionId")
                .or_else(|| opt_str_arg(args, "id"))
                .ok_or_else(|| "Missing required 'sessionId' or 'id'".to_string())?;
            let res = service::cancel_queued_workstream(
                sink,
                db.clone(),
                Arc::clone(acp),
                key,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "rollover_captain_session" => {
            let res = helix_core::captain::rollover_captain_session(
                db,
                acp,
                sink.as_ref(),
                str_arg(args, "fromSessionId")?,
                str_arg(args, "newTitle")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_message" => {
            service::delete_message(db, acp, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "create_agent_connection" => {
            let res = service::create_agent_connection_with_kind(
                db,
                str_arg(args, "name")?,
                str_arg(args, "transport")?,
                str_arg(args, "config")?,
                opt_str_arg(args, "defaultConfigOptions"),
                opt_str_arg(args, "agentKind"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_agent_connections" => {
            let res = service::list_agent_connections(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_agent_connection" => {
            let res = service::get_agent_connection(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_agent_connection" => {
            let res = service::update_agent_connection_with_kind(
                db,
                acp,
                str_arg(args, "id")?,
                str_arg(args, "name")?,
                str_arg(args, "transport")?,
                str_arg(args, "config")?,
                opt_str_arg(args, "defaultConfigOptions"),
                opt_str_arg(args, "agentKind"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_agent_connection" => {
            service::delete_agent_connection(db, acp, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "set_default_agent_connection" => {
            let res = service::set_default_agent_connection(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "detect_agent_executable" => {
            let res = service::detect_agent_executable(&str_arg(args, "presetId")?);
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "detect_installed_agents" => {
            let res = service::detect_installed_agents(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "check_agent_runtime_prereqs" => {
            let res = service::check_agent_runtime_prereqs().await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "install_nodejs_runtime" => {
            let res = service::install_nodejs_runtime().await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "check_acp_provider_updates" => {
            let preset_ids: Option<Vec<String>> = opt_json_arg(args, "presetIds")?;
            let res = service::check_acp_provider_updates(db, preset_ids).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_acp_provider" => {
            let res = service::update_acp_provider(
                db,
                str_arg(args, "presetId")?,
                state.event_sink.clone(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_all_acp_providers" => {
            let preset_ids: Option<Vec<String>> = opt_json_arg(args, "presetIds")?;
            let res = service::update_all_acp_providers(
                db,
                preset_ids,
                state.event_sink.clone(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "bulk_create_agent_connections" => {
            let specs_val = args
                .get("agents")
                .cloned()
                .ok_or_else(|| "missing agents".to_string())?;
            let specs: Vec<helix_core::acp::discovery::BulkAgentSpec> =
                serde_json::from_value(specs_val).map_err(|e| e.to_string())?;
            let res = service::bulk_create_agent_connections(db, specs).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_agent_auth_methods" => {
            let res = service::list_agent_auth_methods(db, str_arg(args, "agentConnectionId")?)
                .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "start_agent_auth" => {
            let res = service::start_agent_auth(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
                str_arg(args, "methodId")?,
                opt_str_arg(args, "clientMode").unwrap_or_else(|| "remote".to_string()),
                state.event_sink.clone(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "submit_agent_auth_response" => {
            let payload_val = args
                .get("payload")
                .cloned()
                .ok_or_else(|| "missing payload".to_string())?;
            let payload: helix_core::acp::auth_flow::AuthSubmitPayload =
                serde_json::from_value(payload_val).map_err(|e| e.to_string())?;
            service::submit_agent_auth_response(acp, str_arg(args, "flowId")?, payload).await?;
            Ok(Value::Null)
        }
        "cancel_agent_auth" => {
            service::cancel_agent_auth(acp, str_arg(args, "flowId")?, state.event_sink.clone())
                .await?;
            Ok(Value::Null)
        }
        "test_agent_connection" => {
            let res = service::test_agent_connection(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "check_session_agent_auth" => {
            let res = service::check_session_agent_auth(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "session_supports_images" => {
            let res =
                service::session_supports_images(acp, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "probe_agent_config_options" => {
            let res = service::probe_agent_config_options(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
                opt_str_arg(args, "workingDir"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "check_agent_supports_mcp_http" => {
            let res = service::check_agent_supports_mcp_http(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
                opt_str_arg(args, "workingDir"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "connect_acp_session" => {
            let session_id = str_arg(args, "sessionId")?;
            helix_core::teamwork::engine::ensure_teamwork_mcp_attached_for_session(
                db,
                sink.as_ref(),
                acp,
                &session_id,
            )
            .await;
            let res = service::connect_acp_session(sink, db, acp, session_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_session_config_option" => {
            let res = service::set_session_config_option(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "configId")?,
                str_arg(args, "value")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_session_fallback_config" => {
            let session_id = str_arg(args, "sessionId")?;
            let fallback_disabled = args
                .get("fallbackDisabled")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let fallback_models_override: Option<Vec<serde_json::Value>> = args
                .get("fallbackModelsOverride")
                .and_then(|v| v.as_array().cloned());
            let updated = service::update_session_fallback_config(
                db,
                session_id,
                fallback_disabled,
                fallback_models_override,
            )
            .await?;
            if let Some(ref s) = sink {
                s.emit(
                    "session-updated",
                    serde_json::to_value(&updated).unwrap_or_default(),
                );
            }
            Ok(serde_json::to_value(updated).map_err(|e| e.to_string())?)
        }
        "generate_session_handoff_summary" => {
            let res = Box::pin(service::generate_session_handoff_summary(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "switch_session_context" => {
            let mode: helix_core::models::ContextTransferMode = json_arg(args, "mode")?;
            let res = Box::pin(service::switch_session_context_with_replay(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "targetAgentConnectionId"),
                opt_str_arg(args, "targetModelConfigId"),
                opt_str_arg(args, "targetModelValue"),
                mode,
                opt_str_arg(args, "summaryOverride"),
                opt_bool_arg(args, "replayPendingRequest")?,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_permission_rules" => {
            let res = service::list_permission_rules(db, opt_str_arg(args, "projectId")).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_secret_permission_rules" => {
            let res = service::list_secret_permission_rules(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_permission_rule" => {
            service::delete_permission_rule(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "respond_permission" => {
            let request_id = str_arg(args, "requestId")?;
            let ctx = helix_core::activity::resolve_pending_permission_context(
                db,
                acp,
                &request_id,
            )
            .await;
            let project_id = ctx.as_ref().and_then(|(pid, _)| pid.clone());
            let session_id = ctx
                .as_ref()
                .map(|(_, sid)| sid.clone())
                .filter(|s| !s.is_empty());
            service::respond_permission_with_sink(
                Some(&state.event_sink),
                db,
                acp,
                request_id,
                opt_str_arg(args, "optionId"),
                opt_str_arg(args, "scope"),
            )
            .await?;
            helix_core::notifications::emit_inbox_updated(
                Some(&state.event_sink),
                "permission_resolved",
                project_id.as_deref(),
                session_id.as_deref(),
            );
            if let Some(pid) = project_id {
                helix_core::activity::emit_project_activity_updated(
                    db,
                    acp,
                    Some(&state.event_sink),
                    &pid,
                )
                .await;
            }
            Ok(Value::Null)
        }
        "cancel_prompt" => {
            service::cancel_prompt_for_session(sink, Some(db), acp, str_arg(args, "sessionId")?)
                .await?;
            Ok(Value::Null)
        }
        "list_session_workspace_files" => {
            let res = service::list_session_workspace_files_with_manager(
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "query"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_project_workspace_files" => {
            let res = service::list_project_workspace_files(
                db,
                str_arg(args, "projectId")?,
                opt_str_arg(args, "query"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_directory_workspace_files" => {
            let dir = str_arg(args, "dir")?;
            let q = opt_str_arg(args, "query");
            let res = service::list_directory_workspace_files(&dir, q.as_deref());
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_session_workspace_directory" => {
            let res = service::list_session_workspace_directory_with_manager(
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "path"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_directory_workspace_entries" => {
            let dir = str_arg(args, "dir")?;
            let rel = opt_str_arg(args, "path");
            let res = tokio::task::spawn_blocking(move || {
                service::list_workspace_directory_entries(&dir, rel.as_deref())
            })
            .await
            .map_err(|e| format!("Failed to list workspace directory: {}", e))??;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_session_remote_directory" => {
            let res = service::list_session_remote_directory_with_manager(
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "path"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "read_session_workspace_file" => {
            let res = service::read_session_workspace_file_with_manager(
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "path")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "read_workspace_file_for_dir" => {
            let extra_image_dirs = acp.allowed_screenshot_image_dirs();
            let res = service::read_workspace_file_for_dir_with_extra_image_dirs(
                &str_arg(args, "dir")?,
                &str_arg(args, "path")?,
                &extra_image_dirs,
            )?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "read_session_workspace_file_for_download" => {
            let res = service::read_session_workspace_file_for_download_with_manager(
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "path")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "export_custom_themes" => {
            let themes = service::get_custom_themes(db).await;
            Ok(serde_json::to_value(themes).map_err(|e| e.to_string())?)
        }
        "import_custom_themes" => {
            let saved = service::import_custom_themes(
                db,
                json_arg(args, "themes")?,
                Some(&state.event_sink),
            )
            .await?;
            Ok(serde_json::to_value(saved).map_err(|e| e.to_string())?)
        }
        "read_workspace_file_for_download_for_dir" => {
            let extra_image_dirs = acp.allowed_screenshot_image_dirs();
            let res = service::read_workspace_file_for_download_for_dir_with_extra_image_dirs(
                &str_arg(args, "dir")?,
                &str_arg(args, "path")?,
                &extra_image_dirs,
            )?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session_git_diff" => {
            let res = service::get_session_git_diff(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_directory_git_diff" => {
            let dir = str_arg(args, "dir")?;
            let ignore_whitespace = opt_bool_arg(args, "ignoreWhitespace")?.unwrap_or(true);
            let res = tokio::task::spawn_blocking(move || {
                service::get_directory_git_diff_with_options(&dir, ignore_whitespace)
            })
            .await
            .map_err(|e| format!("Git diff task failed: {}", e))??;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session_git_diff_view" => {
            let scope = args
                .get("scope")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let base_branch = args
                .get("baseBranch")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let ignore_whitespace = opt_bool_arg(args, "ignoreWhitespace")?.unwrap_or(true);
            let res = service::get_session_git_diff_view_with_base(
                db,
                acp,
                str_arg(args, "sessionId")?,
                scope,
                base_branch,
                ignore_whitespace,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session_worktree_git_diff_view" => {
            let scope = args
                .get("scope")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let base_branch = args
                .get("baseBranch")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let ignore_whitespace = opt_bool_arg(args, "ignoreWhitespace")?.unwrap_or(true);
            let res = service::get_session_worktree_git_diff_view_with_base(
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "taskId")?,
                scope,
                base_branch,
                ignore_whitespace,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_directory_git_diff_view" => {
            let dir = str_arg(args, "dir")?;
            let requested_scope = service::SessionGitDiffScope::parse(
                args.get("scope").and_then(|v| v.as_str()),
            )?;
            let base_branch = args
                .get("baseBranch")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let ignore_whitespace = opt_bool_arg(args, "ignoreWhitespace")?.unwrap_or(true);
            let res = tokio::task::spawn_blocking(move || {
                service::get_directory_git_diff_view(
                    &dir,
                    requested_scope,
                    base_branch.as_deref(),
                    false,
                    ignore_whitespace,
                )
            })
            .await
            .map_err(|e| format!("Git diff task failed: {}", e))?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session_git_file_diff" => {
            let scope = args
                .get("scope")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let base_branch = args
                .get("baseBranch")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let ignore_whitespace = opt_bool_arg(args, "ignoreWhitespace")?.unwrap_or(true);
            let res = service::get_session_git_file_diff_with_base(
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "filePath")?,
                scope,
                base_branch,
                ignore_whitespace,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session_worktree_git_file_diff" => {
            let scope = args
                .get("scope")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let base_branch = args
                .get("baseBranch")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let ignore_whitespace = opt_bool_arg(args, "ignoreWhitespace")?.unwrap_or(true);
            let res = service::get_session_worktree_git_file_diff_with_base(
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "taskId")?,
                str_arg(args, "filePath")?,
                scope,
                base_branch,
                ignore_whitespace,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_directory_git_file_diff" => {
            let dir = str_arg(args, "dir")?;
            let file_path = str_arg(args, "filePath")?;
            let requested_scope = service::SessionGitDiffScope::parse(
                args.get("scope").and_then(|v| v.as_str()),
            )?;
            let base_branch = args
                .get("baseBranch")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let ignore_whitespace = opt_bool_arg(args, "ignoreWhitespace")?.unwrap_or(true);
            let res = tokio::task::spawn_blocking(move || {
                service::get_directory_git_file_diff(
                    &dir,
                    &file_path,
                    requested_scope,
                    base_branch.as_deref(),
                    ignore_whitespace,
                )
            })
            .await
            .map_err(|e| format!("Git file diff task failed: {}", e))??;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "send_prompt" => {
            let attachments: Option<Vec<service::PromptAttachment>> = args
                .get("attachments")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| e.to_string())?;
            let execution_preference: Option<helix_core::captain::PromptExecutionPreference> = args
                .get("executionPreference")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| e.to_string())?;
            let session_id = str_arg(args, "sessionId")?;
            let content = str_arg(args, "content")?;
            let db_owned = db.clone();
            let acp_owned = state.acp_manager.clone();
            let handle = tokio::spawn(async move {
                helix_core::teamwork::engine::ensure_teamwork_mcp_attached_for_session(
                    &db_owned,
                    sink.as_ref(),
                    &acp_owned,
                    &session_id,
                )
                .await;
                service::send_prompt_with_execution_preference(
                    sink,
                    &db_owned,
                    &acp_owned,
                    session_id,
                    content,
                    attachments,
                    execution_preference,
                )
                .await
            });
            handle
                .await
                .map_err(|e| format!("send_prompt task failed: {}", e))??;
            Ok(Value::Null)
        }
        "dispatch_prompt" => {
            let attachments: Option<Vec<service::PromptAttachment>> = args
                .get("attachments")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| e.to_string())?;
            let session_id = str_arg(args, "sessionId")?;
            let content = str_arg(args, "content")?;
            // Synchronously validate that the session exists before accepting the async turn.
            let session = service::get_session(db, session_id.clone()).await?;

            let turn_id = opt_str_arg(args, "turnId")
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(generate_prompt_turn_id);

            {
                let mut turns = state.prompt_turns.lock().await;
                prune_stale_prompt_turns(&mut turns);
                if let Some(existing) = turns.get(&turn_id) {
                    if existing.session_id != session_id {
                        return Err(format!(
                            "Prompt turn '{}' belongs to a different session",
                            turn_id
                        )
                        .into());
                    }
                    return Ok(json!({
                        "accepted": true,
                        "turnId": existing.turn_id,
                        "sessionId": existing.session_id,
                        "status": existing.status,
                        "alreadyStarted": true,
                    }));
                }
            }

            let project_name: Option<String> = if let Some(ref pid) = session.project_id {
                service::get_project(db, pid.clone())
                    .await
                    .ok()
                    .map(|p| p.name)
            } else {
                None
            };

            let (slot_signal, admit_rx) = helix_core::workstream_governor::QueuedSlotSignal::pair();
            let submit = acp
                .workstream_governor
                .submit_or_enqueue(
                    sink.clone(),
                    db.clone(),
                    Arc::clone(acp),
                    helix_core::workstream_governor::WorkstreamLaunchRequest {
                        session_id: session.id.clone(),
                        title: session.title.clone(),
                        project_id: session.project_id.clone(),
                        project_name,
                        parent_session_id: session.parent_session_id.clone(),
                        is_remote: false,
                        worker_node_id: None,
                        calling_session_id: None,
                        payload: helix_core::workstream_governor::QueuedWorkstreamPayload::Waiter {
                            kind: helix_core::workstream_governor::QueuedWorkstreamKind::Session,
                            signal: slot_signal,
                        },
                    },
                )
                .await?;

            let (initial_status, queued_summary, bypassed_governor) = match submit {
                helix_core::workstream_governor::SubmitWorkstreamOutcome::Admitted {
                    bypassed_governor,
                } => ("running".to_string(), None, bypassed_governor),
                helix_core::workstream_governor::SubmitWorkstreamOutcome::Queued(summary) => {
                    ("queued".to_string(), Some(summary), false)
                }
            };

            {
                let mut turns = state.prompt_turns.lock().await;
                turns.insert(
                    turn_id.clone(),
                    AsyncPromptTurnEntry {
                        turn_id: turn_id.clone(),
                        session_id: session_id.clone(),
                        status: initial_status.clone(),
                        error: None,
                        assistant_text: None,
                        finished_at: None,
                    },
                );
            }

            let is_helper = session
                .session_kind
                .eq_ignore_ascii_case(helix_core::models::SESSION_KIND_HELPER);
            let is_queued = queued_summary.is_some();
            let db_owned = db.clone();
            let acp_owned = state.acp_manager.clone();
            let event_sink_owned = state.event_sink.clone();
            let prompt_turns_owned = state.prompt_turns.clone();
            let sid_bg = session_id.clone();
            let turn_id_bg = turn_id.clone();

            tokio::spawn(async move {
                let mut _flight_guard: Option<
                    helix_core::workstream_governor::InFlightWorkstreamGuard,
                > = None;
                let mut _helper_guard: Option<
                    helix_core::workstream_governor::InFlightHelperGuard,
                > = None;

                if is_queued {
                    let admitted = matches!(admit_rx.await, Ok(Ok(())));
                    if !admitted {
                        {
                            let mut turns = prompt_turns_owned.lock().await;
                            if let Some(entry) = turns.get_mut(&turn_id_bg) {
                                entry.status = "cancelled".to_string();
                                entry.error = None;
                                entry.finished_at = Some(std::time::Instant::now());
                            }
                        }
                        event_sink_owned.emit(
                            "peer-prompt-finished",
                            json!({
                                "turnId": turn_id_bg,
                                "sessionId": sid_bg,
                                "status": "cancelled",
                                "error": Value::Null,
                            }),
                        );
                        return;
                    }
                    _flight_guard = Some(
                        acp_owned
                            .workstream_governor
                            .track_in_flight(sid_bg.clone()),
                    );
                    {
                        let mut turns = prompt_turns_owned.lock().await;
                        if let Some(entry) = turns.get_mut(&turn_id_bg) {
                            entry.status = "running".to_string();
                        }
                    }
                } else if !bypassed_governor {
                    _flight_guard = Some(
                        acp_owned
                            .workstream_governor
                            .track_in_flight(sid_bg.clone()),
                    );
                } else if is_helper {
                    _helper_guard = Some(
                        acp_owned
                            .workstream_governor
                            .track_helper_in_flight(sid_bg.clone()),
                    );
                }

                let prev_last_assistant_id =
                    service::list_messages_for_session(&db_owned, sid_bg.clone())
                        .await
                        .ok()
                        .and_then(|msgs| {
                            msgs.into_iter()
                                .rev()
                                .find(|m| m.role == "assistant")
                                .map(|m| m.id)
                        });

                let db_inner = db_owned.clone();
                let acp_inner = acp_owned.clone();
                let sid_inner = sid_bg.clone();
                let sink_inner = sink.clone();
                let inner_handle = tokio::spawn(async move {
                    helix_core::teamwork::engine::ensure_teamwork_mcp_attached_for_session(
                        &db_inner,
                        sink_inner.as_ref(),
                        &acp_inner,
                        &sid_inner,
                    )
                    .await;
                    service::send_prompt(
                        sink_inner,
                        &db_inner,
                        &acp_inner,
                        sid_inner,
                        content,
                        attachments,
                    )
                    .await
                });

                let outcome = match inner_handle.await {
                    Ok(res) => res,
                    Err(join_err) => Err(format!("dispatch_prompt task failed: {}", join_err)),
                };

                drop(_helper_guard);
                drop(_flight_guard);
                acp_owned.workstream_governor.trigger_drain(
                    sink,
                    db_owned.clone(),
                    Arc::clone(&acp_owned),
                );

                let (status, error, assistant_text) = match outcome {
                    Ok(()) => {
                        let text = service::list_messages_for_session(&db_owned, sid_bg.clone())
                            .await
                            .ok()
                            .and_then(|msgs| {
                                msgs.into_iter().rev().find(|m| m.role == "assistant")
                            })
                            .filter(|m| prev_last_assistant_id.as_deref() != Some(m.id.as_str()))
                            .map(|m| m.content);
                        ("completed".to_string(), None, text)
                    }
                    Err(err) => ("failed".to_string(), Some(err), None),
                };

                {
                    let mut turns = prompt_turns_owned.lock().await;
                    if let Some(entry) = turns.get_mut(&turn_id_bg) {
                        entry.status = status.clone();
                        entry.error = error.clone();
                        entry.assistant_text = assistant_text;
                        entry.finished_at = Some(std::time::Instant::now());
                    }
                }

                event_sink_owned.emit(
                    "peer-prompt-finished",
                    json!({
                        "turnId": turn_id_bg,
                        "sessionId": sid_bg,
                        "status": status,
                        "error": error,
                    }),
                );
            });

            if let Some(summary) = queued_summary {
                Ok(json!({
                    "accepted": true,
                    "turnId": turn_id,
                    "sessionId": session_id,
                    "status": "queued",
                    "queueItemId": summary.id,
                    "queuePosition": summary.position,
                    "queueReason": summary.reason,
                    "queueReasonDetail": summary.reason_detail,
                }))
            } else {
                Ok(json!({
                    "accepted": true,
                    "turnId": turn_id,
                    "sessionId": session_id,
                    "status": initial_status,
                }))
            }
        }
        "get_prompt_turn_status" => {
            let turn_id = str_arg(args, "turnId")?;
            let fallback_sid = opt_str_arg(args, "sessionId");
            let entry = state.prompt_turns.lock().await.get(&turn_id).cloned();
            let effective_sid = entry
                .as_ref()
                .map(|e| e.session_id.clone())
                .or(fallback_sid);
            let is_session_running = match effective_sid.as_deref() {
                Some(sid) if !sid.trim().is_empty() => {
                    service::get_session_live_state(acp, sid.to_string())
                        .await
                        .map(|s| s.is_running)
                        .unwrap_or(false)
                }
                _ => false,
            };
            match entry {
                Some(e) => Ok(json!({
                    "turnId": e.turn_id,
                    "sessionId": e.session_id,
                    "status": e.status,
                    "error": e.error,
                    "assistantText": e.assistant_text,
                    "isSessionRunning": is_session_running,
                })),
                None => Ok(json!({
                    "turnId": turn_id,
                    "sessionId": effective_sid,
                    "status": "unknown",
                    "error": Value::Null,
                    "assistantText": Value::Null,
                    "isSessionRunning": is_session_running,
                })),
            }
        }
        "get_session_live_state" => {
            let res =
                service::get_session_live_state_for_session(db, acp, str_arg(args, "sessionId")?)
                    .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "clear_session_logs" => {
            service::clear_session_logs_for_session(
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "scope"),
            )
            .await?;
            Ok(Value::Null)
        }
        "get_pending_messages" => {
            let res = service::get_pending_messages(acp, str_arg(args, "sessionId")?);
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "enqueue_pending_message" => {
            let session_id = str_arg(args, "sessionId")?;
            let input_val = args
                .get("input")
                .ok_or_else(|| "Missing 'input'".to_string())?;
            let input: helix_core::pending_messages::PendingMessageInput =
                serde_json::from_value(input_val.clone())
                    .map_err(|e| format!("Invalid 'input': {}", e))?;
            let res = service::enqueue_pending_message(sink, db, acp, session_id, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "remove_pending_message" => {
            let res = service::remove_pending_message(
                sink,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "messageId")?,
            )?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "send_pending_message_now" => {
            let res = service::send_pending_message_now(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "messageId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_pending_queue_paused" => {
            let res = service::set_pending_queue_paused(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
                bool_arg(args, "paused")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_active_sessions" => {
            let res = service::list_active_sessions(db, acp).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_session_available_commands" => {
            let res =
                service::list_session_available_commands(acp, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_agent_acp_sessions" => {
            let res = service::list_agent_acp_sessions(
                sink,
                db,
                acp,
                str_arg(args, "sessionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "import_acp_session" => {
            let res = service::import_acp_session(
                db,
                acp,
                opt_str_arg(args, "projectId"),
                str_arg(args, "agentConnectionId")?,
                str_arg(args, "acpSessionId")?,
                opt_str_arg(args, "title"),
                opt_str_arg(args, "cwd"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "read_subagent_activity" => {
            let res = service::read_subagent_activity_with_remote(
                &state.db,
                &state.acp_manager,
                str_arg(args, "conversationId")?,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "read_swarm_members" => {
            let root_id = str_arg(args, "rootSessionId")?;
            let res =
                service::read_swarm_members_for_session_with_acp(db, acp, root_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_session_worktree" => {
            let res = service::create_session_worktree_with_sink(
                Some(&state.event_sink),
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "branchName"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "remove_session_worktree" => {
            let res = service::remove_session_worktree(
                Some(&state.event_sink),
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_bool_arg(args, "force")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_worktree_config" => {
            let res = service::get_worktree_config(
                db,
                opt_str_arg(args, "sessionId"),
                opt_str_arg(args, "repoDir"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_worktree_repo_trust" => {
            let res = service::set_worktree_repo_trust(
                db,
                opt_str_arg(args, "repoRoot"),
                opt_str_arg(args, "sessionId"),
                bool_arg(args, "trusted")?,
                opt_str_arg(args, "configHash"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "run_worktree_setup_hooks" => {
            let res = service::run_worktree_setup_hooks(
                Some(&state.event_sink),
                db,
                acp,
                str_arg(args, "sessionId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_worktree_checkpoints" => {
            let res =
                service::list_worktree_checkpoints(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_worktree_checkpoint" => {
            let res = service::create_worktree_checkpoint(
                Some(&state.event_sink),
                db,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "messageId"),
                opt_str_arg(args, "promptPreview"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "preview_worktree_checkpoint_restore" => {
            let res = service::preview_worktree_checkpoint_restore(
                db,
                str_arg(args, "checkpointId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "restore_worktree_checkpoint" => {
            let res = service::restore_worktree_checkpoint(
                Some(&state.event_sink),
                db,
                str_arg(args, "checkpointId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "prune_worktree_checkpoints" => {
            let res =
                service::prune_worktree_checkpoints(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "commit_session_changes" => {
            let res = service::commit_session_changes_with_manager(
                db,
                acp,
                str_arg(args, "sessionId")?,
                str_arg(args, "message")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "commit_directory_changes" => {
            let dir = str_arg(args, "dir")?;
            let msg = str_arg(args, "message")?;
            let res = tokio::task::spawn_blocking(move || service::commit_directory_changes(&dir, &msg))
                .await
                .map_err(|e| format!("Commit task failed: {}", e))??;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Memory
        "get_memory_config" => {
            let res = service::get_memory_config(db, &state.acp_manager.secret_store).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_memory_config" => {
            let res = service::update_memory_config(
                db,
                &state.acp_manager.secret_store,
                json_arg(args, "config")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_memory_context" => {
            let res = service::get_memory_context(db, json_arg(args, "scope")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_agent_memory_status" => {
            let res = service::get_agent_memory_status(db, str_arg(args, "agentId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "test_memory_connection" => {
            let res = service::test_memory_connection(db, &state.acp_manager.secret_store).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_hindsight_banks" => {
            let res = service::list_hindsight_banks(
                db,
                &state.acp_manager.secret_store,
                opt_str_arg(args, "baseUrl"),
                opt_str_arg(args, "apiKey"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "ensure_hindsight_bank" => {
            let res = service::ensure_hindsight_bank(
                db,
                &state.acp_manager.secret_store,
                opt_str_arg(args, "baseUrl"),
                opt_str_arg(args, "apiKey"),
                str_arg(args, "bankId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_usage_report" => {
            let res = service::get_usage_report(
                db,
                opt_str_arg(args, "timeframe").unwrap_or_else(|| "7d".to_string()),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session_stats" => {
            let res = service::get_session_stats(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_memories" => {
            let res = service::list_memories(
                db,
                &state.acp_manager.secret_store,
                json_arg(args, "scope")?,
                opt_str_arg(args, "query"),
                opt_usize_arg(args, "limit")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "retain_memory" => {
            let res = service::retain_memory(
                db,
                &state.acp_manager.secret_store,
                json_arg(args, "scope")?,
                str_arg(args, "content")?,
                json_arg(args, "tags")?,
                opt_str_arg(args, "source"),
                opt_bool_arg(args, "pinned")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "recall_memories" => {
            let res = service::recall_memories(
                db,
                &state.acp_manager.secret_store,
                json_arg(args, "scope")?,
                str_arg(args, "query")?,
                opt_usize_arg(args, "limit")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "reflect_memories" => {
            let res = service::reflect_memories(
                db,
                &state.acp_manager.secret_store,
                json_arg(args, "scope")?,
                str_arg(args, "query")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_memory_pinned" => {
            let scope = match args.get("scope") {
                Some(v) if !v.is_null() => Some(
                    serde_json::from_value(v.clone())
                        .map_err(|e| format!("Invalid argument 'scope': {}", e))?,
                ),
                _ => None,
            };
            let res = service::set_memory_pinned(
                db,
                &state.acp_manager.secret_store,
                scope,
                str_arg(args, "id")?,
                bool_arg(args, "pinned")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "forget_memory" => {
            service::forget_memory(
                db,
                &state.acp_manager.secret_store,
                json_arg(args, "scope")?,
                str_arg(args, "id")?,
            )
            .await?;
            Ok(Value::Null)
        }
        "clear_memories" => {
            let res = service::clear_memories(
                db,
                &state.acp_manager.secret_store,
                json_arg(args, "scope")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        _ => Err(DispatchError::Unhandled),
    }
}

async fn dispatch_command_extended(
    state: &ServerState,
    command: &str,
    args: &Value,
) -> Result<Value, DispatchError> {
    let db = &state.db;
    let acp = &state.acp_manager;
    let sink = Some(state.event_sink.clone());

    match command {
        // MCP servers
        "create_mcp_server" => {
            let res = service::create_mcp_server(
                db,
                str_arg(args, "name")?,
                str_arg(args, "transport")?,
                str_arg(args, "config")?,
                bool_arg(args, "enabledByDefault")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_mcp_servers" => {
            let res = service::list_mcp_servers(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_mcp_server" => {
            let res = service::update_mcp_server(
                db,
                str_arg(args, "id")?,
                str_arg(args, "name")?,
                str_arg(args, "transport")?,
                str_arg(args, "config")?,
                bool_arg(args, "enabledByDefault")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_mcp_server" => {
            service::delete_mcp_server(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "list_mcp_oauth_statuses" => {
            let res = service::list_mcp_oauth_statuses(db, &state.acp_manager).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_mcp_oauth_status" => {
            let res = service::get_mcp_oauth_status(
                db,
                &state.acp_manager,
                str_arg(args, "mcpServerId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "start_mcp_oauth" => {
            let res = service::start_mcp_oauth(
                db,
                &state.acp_manager,
                str_arg(args, "mcpServerId")?,
                opt_str_arg(args, "redirectUri"),
                Some(state.event_sink.clone()),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "complete_mcp_oauth" => {
            let res = service::complete_mcp_oauth(
                db,
                &state.acp_manager,
                str_arg(args, "flowId")?,
                str_arg(args, "callbackUrlOrCode")?,
                Some(state.event_sink.clone()),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "cancel_mcp_oauth" => {
            service::cancel_mcp_oauth(
                &state.acp_manager,
                str_arg(args, "flowId")?,
                Some(state.event_sink.clone()),
            )
            .await?;
            Ok(Value::Null)
        }
        "disconnect_mcp_oauth" => {
            service::disconnect_mcp_oauth(
                db,
                &state.acp_manager,
                str_arg(args, "mcpServerId")?,
                Some(state.event_sink.clone()),
            )
            .await?;
            Ok(Value::Null)
        }
        // Secrets
        "list_secrets" => {
            let res = service::list_secrets(db, &state.acp_manager.secret_store).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_secret" => {
            let res = service::create_secret(
                db,
                &state.acp_manager.secret_store,
                str_arg(args, "name")?,
                str_arg(args, "value")?,
                opt_str_arg(args, "description"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upsert_secret" => {
            let res = service::upsert_secret(
                db,
                &state.acp_manager.secret_store,
                str_arg(args, "name")?,
                str_arg(args, "value")?,
                opt_str_arg(args, "description"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_secret" => {
            let res = service::update_secret(
                db,
                &state.acp_manager.secret_store,
                str_arg(args, "id")?,
                opt_str_arg(args, "name"),
                opt_str_arg(args, "value"),
                opt_str_arg(args, "description"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_secret" => {
            service::delete_secret(db, &state.acp_manager.secret_store, str_arg(args, "id")?)
                .await?;
            Ok(Value::Null)
        }
        "get_secret_store_info" => {
            let res = service::get_secret_store_info(&state.acp_manager.secret_store);
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_secrets_access_config" => {
            let res = service::get_secrets_access_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "save_secrets_access_config" => {
            let res = service::save_secrets_access_config(db, json_arg(args, "config")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_mcp_servers" => {
            let res = service::update_project_mcp_servers(
                db,
                str_arg(args, "projectId")?,
                json_arg(args, "serverIds")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_memory" => {
            let res = service::update_project_memory(
                db,
                str_arg(args, "projectId")?,
                opt_str_arg(args, "memoryProvider"),
                opt_str_arg(args, "memoryBankId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_secrets_access" => {
            let res = service::update_project_secrets_access(
                db,
                str_arg(args, "projectId")?,
                opt_str_arg(args, "secretsAccessMode"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_default_worktree" => {
            let res = service::update_project_default_worktree(
                db,
                str_arg(args, "projectId")?,
                opt_bool_arg(args, "defaultUseWorktree")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_worktree_base_branch" => {
            let res = service::update_project_worktree_base_branch(
                db,
                str_arg(args, "projectId")?,
                opt_str_arg(args, "worktreeBaseBranch"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_session_mcp_servers" => {
            let res = service::update_session_mcp_servers(
                db,
                str_arg(args, "sessionId")?,
                opt_json_arg(args, "serverIds")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Quick Chat Tool Permissions
        "get_quick_chat_permission_policy" => {
            let res = service::get_quick_chat_permission_policy(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_quick_chat_permission_policy" => {
            let res =
                service::update_quick_chat_permission_policy(db, str_arg(args, "policy")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Terminal / Shell
        "get_terminal_config" => {
            let res = service::get_terminal_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_terminal_config" => {
            let res = service::update_terminal_config(db, json_arg(args, "config")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_available_shells" => {
            let res = service::list_available_shells();
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "pty_create" => {
            let cols = opt_usize_arg(args, "cols")?.and_then(|n| u16::try_from(n).ok());
            let rows = opt_usize_arg(args, "rows")?.and_then(|n| u16::try_from(n).ok());
            let res = service::pty_create(
                db,
                &state.acp_manager,
                Some(state.event_sink.clone()),
                opt_str_arg(args, "sessionId"),
                opt_str_arg(args, "cwd"),
                opt_str_arg(args, "shell"),
                cols,
                rows,
                opt_str_arg(args, "title"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "pty_list" => {
            let res = service::pty_list_async(&state.acp_manager, opt_str_arg(args, "sessionId"))
                .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "pty_write" => {
            service::pty_write_async(
                &state.acp_manager,
                str_arg(args, "ptyId")?,
                str_arg(args, "data")?,
            )
            .await?;
            Ok(Value::Null)
        }
        "pty_resize" => {
            let cols = opt_usize_arg(args, "cols")?
                .and_then(|n| u16::try_from(n).ok())
                .ok_or_else(|| "missing required integer key cols".to_string())?;
            let rows = opt_usize_arg(args, "rows")?
                .and_then(|n| u16::try_from(n).ok())
                .ok_or_else(|| "missing required integer key rows".to_string())?;
            service::pty_resize_async(&state.acp_manager, str_arg(args, "ptyId")?, cols, rows)
                .await?;
            Ok(Value::Null)
        }
        "pty_get_scrollback" => {
            let res =
                service::pty_get_scrollback_async(&state.acp_manager, str_arg(args, "ptyId")?)
                    .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "pty_close" => {
            service::pty_close_async(&state.acp_manager, str_arg(args, "ptyId")?).await?;
            Ok(Value::Null)
        }
        // Session fork, FTS5 search & conversation tags
        "fork_session" => {
            let res = service::fork_session(
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "upToMessageId"),
                opt_str_arg(args, "title"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "search_sessions" => {
            let limit = opt_usize_arg(args, "limit")?.and_then(|n| u32::try_from(n).ok());
            let res = service::search_sessions(db, str_arg(args, "query")?, limit).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_tags" => {
            let res = service::list_tags(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_tag" => {
            let res =
                service::create_tag(db, str_arg(args, "name")?, str_arg(args, "color")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_tag" => {
            let res = service::update_tag(
                db,
                str_arg(args, "id")?,
                str_arg(args, "name")?,
                str_arg(args, "color")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_tag" => {
            service::delete_tag(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "list_all_session_tags" => {
            let res = service::list_all_session_tags(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_tags_for_session" => {
            let res = service::list_tags_for_session(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "add_tag_to_session" => {
            let res = service::add_tag_to_session(
                db,
                str_arg(args, "sessionId")?,
                str_arg(args, "tagId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "remove_tag_from_session" => {
            let res = service::remove_tag_from_session(
                db,
                str_arg(args, "sessionId")?,
                str_arg(args, "tagId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_session_tags" => {
            let tag_ids: Vec<String> = json_arg(args, "tagIds")?;
            let res = service::set_session_tags(db, str_arg(args, "sessionId")?, tag_ids).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Browser
        "get_browser_config" => {
            let res = service::get_browser_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_browser_config" => {
            let res = service::update_browser_config(db, json_arg(args, "config")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // App Shell Control
        "get_app_control_config" => {
            let res = service::get_app_control_config(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_app_control_config" => {
            let res = service::update_app_control_config(db, json_arg(args, "config")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Custom Themes & UI Preferences
        "get_custom_themes" => {
            let res = service::get_custom_themes(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "save_custom_themes" => {
            let res = service::save_custom_themes(
                db,
                json_arg(args, "themes")?,
                Some(&state.event_sink),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_ui_preferences" => {
            let res = service::get_ui_preferences(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_ui_settings" => {
            let res = service::get_ui_settings(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_ui_settings" => {
            let res = service::update_ui_settings_with_captain(
                db,
                acp,
                json_arg(args, "settings")?,
                Some(&state.event_sink),
            )
            .await?;
            acp.workstream_governor
                .trigger_drain(sink, db.clone(), Arc::clone(acp));
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_ui_appearance" => {
            let res = service::get_ui_appearance(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_ui_appearance" => {
            let res = service::update_ui_appearance(
                db,
                json_arg(args, "appearance")?,
                Some(&state.event_sink),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_pinned_sessions" => {
            let res = service::get_pinned_sessions(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_pinned_sessions" => {
            let res = service::set_pinned_sessions(
                db,
                json_arg(args, "sessionIds")?,
                Some(&state.event_sink),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "toggle_pin_session" => {
            let res = service::toggle_pin_session(
                db,
                str_arg(args, "sessionId")?,
                Some(&state.event_sink),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "generate_custom_theme" => {
            let input: helix_core::theme_ai::GenerateCustomThemeInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = service::generate_custom_theme(
                db,
                &state.acp_manager.secret_store,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "discover_external_sessions" => {
            let res = service::discover_external_sessions(
                opt_str_arg(args, "source"),
                opt_str_arg(args, "projectFilter"),
                opt_str_arg(args, "search"),
                args.get("limit").and_then(Value::as_u64).map(|n| n as usize),
            )?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "preview_external_session" => {
            let res = service::preview_external_session(
                str_arg(args, "source")?,
                str_arg(args, "sourcePath")?,
            )?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "import_external_sessions" => {
            let items: Vec<helix_core::history_import::ImportExternalSessionItem> =
                json_arg(args, "items")?;
            let res = service::import_external_sessions(
                db,
                items,
                opt_str_arg(args, "projectId"),
                opt_str_arg(args, "agentConnectionId"),
                args.get("matchProjectByPath").and_then(Value::as_bool),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "generate_commit_message" => {
            let input: helix_core::git_ai::GenerateCommitMessageInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = service::generate_commit_message(
                db,
                &state.acp_manager.secret_store,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "generate_pr_draft" => {
            let input: helix_core::git_ai::GeneratePrDraftInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = service::generate_pr_draft(
                db,
                &state.acp_manager.secret_store,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_provider_quotas" => {
            let force_refresh = opt_bool_arg(args, "forceRefresh")?.unwrap_or(false);
            let provider = opt_str_arg(args, "provider");
            let res = service::get_provider_quotas(acp, force_refresh, provider).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_agent_provider_quota" => {
            let agent_connection_id = str_arg(args, "agentConnectionId")?;
            let force_refresh = opt_bool_arg(args, "forceRefresh")?.unwrap_or(false);
            let res =
                service::get_agent_provider_quota(db, acp, agent_connection_id, force_refresh)
                    .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Scheduled / Cron Automations
        "list_automations" => {
            let res = helix_core::automations::list_automations(db, opt_str_arg(args, "projectId"))
                .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_automation" => {
            let res = helix_core::automations::get_automation(db, &str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_automation" => {
            let input: helix_core::automations::CreateAutomationInput = json_arg(args, "input")?;
            let res = helix_core::automations::create_automation_with_secrets(
                db,
                Some(&state.acp_manager.secret_store),
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_automation" => {
            let id = str_arg(args, "id")?;
            let input: helix_core::automations::UpdateAutomationInput = json_arg(args, "input")?;
            let res = helix_core::automations::update_automation_with_secrets(
                db,
                Some(&state.acp_manager.secret_store),
                &id,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "toggle_automation_enabled" => {
            let id = str_arg(args, "id")?;
            let enabled = opt_bool_arg(args, "enabled")?
                .ok_or_else(|| "missing required boolean key enabled".to_string())?;
            let res = helix_core::automations::toggle_automation_enabled(db, &id, enabled).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_automation" => {
            helix_core::automations::delete_automation(db, &str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "list_automation_runs" => {
            let automation_id = str_arg(args, "automationId")?;
            let limit = opt_usize_arg(args, "limit")?.map(|n| n as i64);
            let res = helix_core::automations::list_automation_runs(db, &automation_id, limit).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "trigger_automation_now" => {
            let automation_id = str_arg(args, "automationId")?;
            let res = helix_core::automations::trigger_automation_now(
                db.clone(),
                state.acp_manager.clone(),
                Some(state.event_sink.clone()),
                &automation_id,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "preview_cron_schedule" => {
            let cron_expression = str_arg(args, "cronExpression")?;
            let timezone = opt_str_arg(args, "timezone").unwrap_or_else(|| "UTC".to_string());
            let count = opt_usize_arg(args, "count")?.unwrap_or(5);
            let res = helix_core::automations::preview_cron_schedule(
                &cron_expression,
                &timezone,
                count,
            );
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "rotate_automation_webhook_secret" => {
            let id = str_arg(args, "id")?;
            let custom_secret = opt_str_arg(args, "customSecret");
            let res = helix_core::webhooks::rotate_automation_webhook_secret(
                db,
                &state.acp_manager.secret_store,
                &id,
                custom_secret,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "test_automation_webhook" => {
            let input: helix_core::webhooks::TestWebhookInput = json_arg(args, "input")?;
            let res = helix_core::webhooks::test_automation_webhook(db, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_webhook_deliveries" => {
            let automation_id = str_arg(args, "automationId")?;
            let limit = opt_usize_arg(args, "limit")?.map(|n| n as i64);
            let res =
                helix_core::webhooks::list_webhook_deliveries(db, &automation_id, limit).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_webhook_delivery" => {
            let id = str_arg(args, "id")?;
            let res = helix_core::webhooks::get_webhook_delivery(db, &id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Project-Level Unattended Task Queue
        "get_project_task_queue_config" => {
            let project_id = str_arg(args, "projectId")?;
            let res = helix_core::task_queue::get_project_task_queue_config(db, &project_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_task_queue_config" => {
            let project_id = str_arg(args, "projectId")?;
            let input: helix_core::task_queue::UpdateProjectTaskQueueConfigInput =
                json_arg(args, "input")?;
            let res =
                helix_core::task_queue::update_project_task_queue_config(db, &project_id, input)
                    .await?;
            helix_core::activity::emit_project_activity_updated(
                db,
                acp,
                Some(&state.event_sink),
                &project_id,
            )
            .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_queued_tasks" => {
            let project_id = str_arg(args, "projectId")?;
            let res = helix_core::task_queue::list_queued_tasks(db, &project_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_queued_task" => {
            let res = helix_core::task_queue::get_queued_task(db, &str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_queued_task" => {
            let input: helix_core::task_queue::CreateQueuedTaskInput = json_arg(args, "input")?;
            let res = helix_core::task_queue::create_queued_task(
                db,
                Some(&state.event_sink),
                input,
            )
            .await?;
            helix_core::activity::emit_project_activity_updated(
                db,
                acp,
                Some(&state.event_sink),
                &res.project_id,
            )
            .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_queued_task_from_issue" => {
            let input: helix_core::task_queue::CreateQueuedTaskFromIssueInput =
                json_arg(args, "input")?;
            let res = helix_core::task_queue::create_queued_task_from_issue(
                db,
                acp,
                Some(&state.event_sink),
                input,
            )
            .await?;
            helix_core::activity::emit_project_activity_updated(
                db,
                acp,
                Some(&state.event_sink),
                &res.project_id,
            )
            .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_queued_task" => {
            let id = str_arg(args, "id")?;
            let input: helix_core::task_queue::UpdateQueuedTaskInput = json_arg(args, "input")?;
            let res = helix_core::task_queue::update_queued_task(
                db,
                Some(&state.event_sink),
                &id,
                input,
            )
            .await?;
            helix_core::activity::emit_project_activity_updated(
                db,
                acp,
                Some(&state.event_sink),
                &res.project_id,
            )
            .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_queued_task" => {
            let id = str_arg(args, "id")?;
            let existing = helix_core::task_queue::get_queued_task(db, &id).await.ok();
            let project_id = existing.as_ref().map(|t| t.project_id.clone());
            let session_id = existing.as_ref().and_then(|t| t.session_id.clone());
            helix_core::task_queue::delete_queued_task_with_events(
                db,
                Some(&state.event_sink),
                &id,
            )
            .await?;
            helix_core::notifications::emit_inbox_updated(
                Some(&state.event_sink),
                "task_deleted",
                project_id.as_deref(),
                session_id.as_deref(),
            );
            if let Some(pid) = project_id {
                helix_core::activity::emit_project_activity_updated(
                    db,
                    acp,
                    Some(&state.event_sink),
                    &pid,
                )
                .await;
            }
            Ok(Value::Null)
        }
        "retry_queued_task" => {
            let res = helix_core::task_queue::retry_queued_task(
                db,
                Some(&state.event_sink),
                &str_arg(args, "id")?,
            )
            .await?;
            helix_core::activity::emit_project_activity_updated(
                db,
                acp,
                Some(&state.event_sink),
                &res.project_id,
            )
            .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "cancel_queued_task" => {
            let res = helix_core::task_queue::cancel_queued_task_with_acp(
                db,
                acp,
                Some(&state.event_sink),
                &str_arg(args, "id")?,
            )
            .await?;
            helix_core::activity::emit_project_activity_updated(
                db,
                acp,
                Some(&state.event_sink),
                &res.project_id,
            )
            .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_queued_task_diff" => {
            let res = helix_core::task_queue::get_queued_task_diff(db, &str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "approve_queued_task" => {
            let id = str_arg(args, "id")?;
            let merge_worktree = opt_bool_arg(args, "mergeWorktree")?.unwrap_or(false);
            let res = helix_core::task_queue::approve_queued_task(
                db,
                Some(&state.event_sink),
                &id,
                merge_worktree,
            )
            .await?;
            helix_core::activity::emit_project_activity_updated(
                db,
                acp,
                Some(&state.event_sink),
                &res.project_id,
            )
            .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "link_queued_task_pr" => {
            let id = str_arg(args, "id")?;
            let pr_url = str_arg(args, "prUrl")?;
            let mark_done = opt_bool_arg(args, "markDone")?.unwrap_or(false);
            let res = helix_core::task_queue::link_queued_task_pr(
                db,
                Some(&state.event_sink),
                &id,
                &pr_url,
                mark_done,
            )
            .await?;
            helix_core::activity::emit_project_activity_updated(
                db,
                acp,
                Some(&state.event_sink),
                &res.project_id,
            )
            .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "process_task_queue_now" => {
            let project_id = opt_str_arg(args, "projectId");
            let res = helix_core::task_queue::process_task_queue_tick(
                db.clone(),
                state.acp_manager.clone(),
                Some(state.event_sink.clone()),
                project_id,
                true,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Project Activity Rollup & Cross-Project Task Queue (Mission Control)
        "get_project_activity_rollup" => {
            let res = helix_core::activity::get_project_activity_rollup(db, acp).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_project_activity_summary" => {
            let project_id = str_arg(args, "projectId")?;
            let res =
                helix_core::activity::get_project_activity_summary(db, acp, &project_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_all_queued_tasks" => {
            let statuses: Option<Vec<String>> = match args.get("statuses") {
                Some(v) if !v.is_null() => {
                    Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?)
                }
                _ => None,
            };
            let project_id = opt_str_arg(args, "projectId");
            let res =
                helix_core::activity::list_all_queued_tasks(db, statuses, project_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_global_task_queue_state" => {
            let res = helix_core::activity::get_global_task_queue_state(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "pause_all_task_queues" => {
            let res = helix_core::activity::pause_all_task_queues(
                db,
                acp,
                Some(&state.event_sink),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "resume_all_task_queues" => {
            let res = helix_core::activity::resume_all_task_queues(
                db,
                acp,
                Some(&state.event_sink),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_global_task_queue_paused" => {
            let paused = bool_arg(args, "paused")?;
            let res = helix_core::activity::set_global_task_queue_paused(
                db,
                acp,
                Some(&state.event_sink),
                paused,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Unified Inbox, Notifications & Session Snooze (Phase 2: #24 + #15)
        "get_inbox_summary" => {
            let res = helix_core::activity::get_inbox_summary(db, acp).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_action_needed_items" => {
            let project_id = opt_str_arg(args, "projectId");
            let res = helix_core::activity::list_action_needed_items(
                db,
                acp,
                project_id.as_deref(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_dismissed_inbox_action_items" => {
            let res = helix_core::activity::list_dismissed_inbox_action_items(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "dismiss_inbox_action_item" => {
            let item_id = str_arg(args, "itemId")?;
            let res = helix_core::activity::dismiss_inbox_action_item(
                db,
                Some(acp),
                Some(&state.event_sink),
                &item_id,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "restore_inbox_action_item" => {
            let item_id = str_arg(args, "itemId")?;
            let res = helix_core::activity::restore_inbox_action_item(
                db,
                Some(acp),
                Some(&state.event_sink),
                &item_id,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "clear_dismissed_inbox_action_items" => {
            let res = helix_core::activity::clear_dismissed_inbox_action_items(
                db,
                Some(acp),
                Some(&state.event_sink),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_acted_captain_cards" => {
            let session_id = opt_str_arg(args, "sessionId");
            let res = helix_core::activity::list_acted_captain_cards(
                db,
                session_id.as_deref(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "mark_captain_card_acted" => {
            let session_id = str_arg(args, "sessionId")?;
            let message_id = str_arg(args, "messageId")?;
            let selected_label = opt_str_arg(args, "selectedLabel");
            let res = helix_core::activity::mark_captain_card_acted(
                db,
                Some(acp),
                Some(&state.event_sink),
                &session_id,
                &message_id,
                selected_label.as_deref(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "resolve_permission_action" => {
            let request_id = str_arg(args, "requestId")?;
            let decision = str_arg(args, "decision")?;
            helix_core::activity::resolve_permission_action(
                db,
                acp,
                Some(&state.event_sink),
                &request_id,
                &decision,
            )
            .await?;
            Ok(Value::Null)
        }
        "answer_session_question" => {
            let session_id = str_arg(args, "sessionId")?;
            let answer = str_arg(args, "answer")?;
            let res = helix_core::activity::answer_session_question(
                db,
                acp,
                sink,
                &session_id,
                &answer,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "reply_to_notification" => {
            let notification_id = str_arg(args, "notificationId")?;
            let message = str_arg(args, "message")?;
            let res = helix_core::activity::reply_to_notification(
                db,
                acp,
                sink,
                &notification_id,
                &message,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_notifications" => {
            let filter: helix_core::notifications::ListNotificationsFilter =
                match args.get("filter") {
                    Some(v) if !v.is_null() => {
                        serde_json::from_value(v.clone()).map_err(|e| e.to_string())?
                    }
                    _ => serde_json::from_value(args.clone()).unwrap_or_default(),
                };
            let res = helix_core::notifications::list_notifications(db, filter).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_notification" => {
            let input: helix_core::notifications::CreateNotificationInput =
                json_arg(args, "input")?;
            let res = helix_core::notifications::create_notification(
                db,
                Some(&state.event_sink),
                input,
            )
            .await?;
            if let Some(ref pid) = res.project_id {
                helix_core::activity::emit_project_activity_updated(
                    db,
                    acp,
                    Some(&state.event_sink),
                    pid,
                )
                .await;
            }
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "mark_notification_read" => {
            let id = str_arg(args, "id")?;
            let res = helix_core::notifications::mark_notification_read(
                db,
                Some(&state.event_sink),
                &id,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "mark_all_notifications_read" => {
            let project_id = opt_str_arg(args, "projectId");
            let res = helix_core::notifications::mark_all_notifications_read(
                db,
                Some(&state.event_sink),
                project_id.as_deref(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "dismiss_notification" => {
            let id = str_arg(args, "id")?;
            let res = helix_core::notifications::dismiss_notification(
                db,
                Some(acp),
                Some(&state.event_sink),
                &id,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "dismiss_all_notifications" => {
            let project_id = opt_str_arg(args, "projectId");
            let res = helix_core::notifications::dismiss_all_notifications(
                db,
                Some(acp),
                Some(&state.event_sink),
                project_id.as_deref(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "snooze_session" => {
            let session_id = str_arg(args, "sessionId")?;
            let snoozed_until_str = str_arg(args, "snoozedUntil")?;
            let parsed_until = chrono::DateTime::parse_from_rfc3339(snoozed_until_str.trim())
                .map_err(|e| format!("Invalid snoozedUntil RFC3339 timestamp: {}", e))?
                .with_timezone(&chrono::Utc);
            let res = helix_core::notifications::snooze_session(
                db,
                acp,
                Some(&state.event_sink),
                &session_id,
                parsed_until,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "unsnooze_session" => {
            let session_id = str_arg(args, "sessionId")?;
            let res = helix_core::notifications::unsnooze_session(
                db,
                acp,
                Some(&state.event_sink),
                &session_id,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "respond_app_control" => {
            let result = args
                .get("result")
                .filter(|v| !v.is_null())
                .cloned();
            service::respond_app_control(
                acp,
                str_arg(args, "requestId")?,
                bool_arg(args, "ok")?,
                result,
                opt_str_arg(args, "errorCode"),
                opt_str_arg(args, "errorMessage"),
            )
            .await?;
            Ok(Value::Null)
        }
        "detect_browser_executable" => {
            let res = service::detect_browser_executable();
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_get_state" => {
            let res = service::browser_get_state(acp, opt_str_arg(args, "sessionId")).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_open" => {
            let res = service::browser_open(
                db,
                acp,
                &state.event_sink,
                str_arg(args, "url")?,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_back" => {
            let res = service::browser_back(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_forward" => {
            let res = service::browser_forward(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_reload" => {
            let res = service::browser_reload(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_screenshot" => {
            let res = service::browser_screenshot(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_scroll" => {
            let res = service::browser_scroll(
                db,
                acp,
                &state.event_sink,
                str_arg(args, "direction")?,
                i64_arg(args, "amount")?,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_click_at" => {
            let res = service::browser_click_at(
                db,
                acp,
                &state.event_sink,
                f64_arg(args, "xRatio")?,
                f64_arg(args, "yRatio")?,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_send_key" => {
            let res = service::browser_send_key(
                db,
                acp,
                &state.event_sink,
                str_arg(args, "key")?,
                opt_str_arg(args, "text"),
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_manual_login" => {
            let res = service::browser_manual_login(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "url"),
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "browser_close" => {
            service::browser_close(acp, &state.event_sink, opt_str_arg(args, "sessionId")).await?;
            Ok(Value::Null)
        }
        "browser_pick_element" => {
            let res = service::browser_pick_element(
                db,
                acp,
                &state.event_sink,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(res)
        }
        "open_file_link"
        | "reveal_session_workspace_file"
        | "open_file_in_default_app"
        | "download_session_workspace_file"
        | "browser_popout_window" => Err(DispatchError::Err(
            "This action is only available in the desktop app".to_string(),
        )),
        "pick_executable_file" | "pick_directory" => Ok(Value::Null),
        "list_filesystem_entries" => {
            let path = opt_str_arg(args, "path");
            let include_files = args
                .get("includeFiles")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let show_hidden = args
                .get("showHidden")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let res = tokio::task::spawn_blocking(move || {
                helix_core::filesystem::list_filesystem_entries(path, include_files, show_hidden)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_directory" => {
            let parent_path = str_arg(args, "parentPath")?;
            let name = str_arg(args, "name")?;
            let res = tokio::task::spawn_blocking(move || {
                helix_core::filesystem::create_directory(parent_path, name)
            })
            .await
            .map_err(|e| e.to_string())??;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_team_presets" => {
            let res = helix_core::teamwork::list_team_presets(db, opt_str_arg(args, "projectId"))
                .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_team_preset" => {
            let input: helix_core::teamwork::TeamPresetInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = helix_core::teamwork::create_team_preset(db, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_team_preset" => {
            let input: helix_core::teamwork::TeamPresetInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = helix_core::teamwork::update_team_preset(db, str_arg(args, "id")?, input)
                .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_team_preset" => {
            helix_core::teamwork::delete_team_preset(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "list_workflows" => {
            let all_projects = opt_bool_arg(args, "allProjects")?.unwrap_or(false);
            let res = helix_core::workflows::list_workflows_with_scope(
                db,
                opt_str_arg(args, "projectId").as_deref(),
                all_projects,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_workflow" => {
            let res = helix_core::workflows::get_workflow(
                db,
                &str_arg(args, "workflowId")?,
                opt_str_arg(args, "projectId").as_deref(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "validate_workflow" => {
            let raw_content = str_arg(args, "rawContent")?;
            let format: Option<helix_core::workflows::WorkflowFormat> = match args.get("format") {
                None | Some(Value::Null) => None,
                Some(v) => Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?),
            };
            let project_id = opt_str_arg(args, "projectId");
            let target_scope: Option<helix_core::workflows::WorkflowTargetScope> =
                match args.get("targetScope") {
                    None | Some(Value::Null) => None,
                    Some(v) => {
                        Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?)
                    }
                };
            let res = helix_core::workflows::validate_workflow_with_db_scoped(
                db,
                &raw_content,
                format,
                project_id.as_deref(),
                target_scope,
                None,
            )
            .await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "save_workflow" => {
            let payload = args.get("input").cloned().unwrap_or_else(|| args.clone());
            let input: helix_core::workflows::SaveWorkflowInput =
                serde_json::from_value(payload).map_err(|e| e.to_string())?;
            let res = helix_core::workflows::save_workflow(db, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_workflow" => {
            helix_core::workflows::delete_workflow(
                db,
                &str_arg(args, "workflowId")?,
                opt_str_arg(args, "projectId").as_deref(),
            )
            .await?;
            Ok(Value::Null)
        }
        "fork_workflow" => {
            let payload = args.get("input").cloned().unwrap_or_else(|| args.clone());
            let input: helix_core::workflows::ForkWorkflowInput =
                serde_json::from_value(payload).map_err(|e| e.to_string())?;
            let res = helix_core::workflows::fork_workflow(db, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "generate_workflow_with_ai" => {
            let payload = args.get("input").cloned().unwrap_or_else(|| args.clone());
            let input: helix_core::workflows::GenerateWorkflowWithAiInput =
                serde_json::from_value(payload).map_err(|e| e.to_string())?;
            let res = helix_core::workflows::generate_workflow_with_ai(
                db,
                &acp.secret_store,
                sink,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "start_workflow_run" => {
            let payload = args.get("input").cloned().unwrap_or_else(|| args.clone());
            let input: helix_core::workflows::StartWorkflowRunInput =
                serde_json::from_value(payload).map_err(|e| e.to_string())?;
            let res = Box::pin(helix_core::workflows::start_workflow_run(
                sink,
                db.clone(),
                acp.clone(),
                input,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "preview_workflow_run" => {
            let payload = args.get("input").cloned().unwrap_or_else(|| args.clone());
            let input: helix_core::workflows::StartWorkflowRunInput =
                serde_json::from_value(payload).map_err(|e| e.to_string())?;
            let res = helix_core::workflows::preview_workflow_run(db, &input).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "resolve_workflow_gate" => {
            let payload = args.get("input").cloned().unwrap_or_else(|| args.clone());
            let input: helix_core::teamwork::ResolveWorkflowGateInput =
                serde_json::from_value(payload).map_err(|e| e.to_string())?;
            let res = Box::pin(helix_core::teamwork::engine::resolve_workflow_gate(
                sink,
                db.clone(),
                acp.clone(),
                input,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        // Workflow Webhooks (Inbound & Outbound)
        "create_workflow_webhook_endpoint" => {
            let payload = args.get("input").cloned().unwrap_or_else(|| args.clone());
            let input: helix_core::workflows::CreateWorkflowWebhookEndpointInput =
                serde_json::from_value(payload).map_err(|e| e.to_string())?;
            let res = helix_core::workflows::create_workflow_webhook_endpoint(
                db,
                &acp.secret_store,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_workflow_webhook_endpoints" => {
            let res = helix_core::workflows::list_workflow_webhook_endpoints(
                db,
                opt_str_arg(args, "projectId").as_deref(),
                opt_str_arg(args, "workflowSlug").as_deref(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_workflow_webhook_endpoint" => {
            let id = str_arg(args, "id")?;
            let input: helix_core::workflows::UpdateWorkflowWebhookEndpointInput =
                json_arg(args, "input")?;
            let res = helix_core::workflows::update_workflow_webhook_endpoint(
                db,
                &acp.secret_store,
                &id,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_workflow_webhook_endpoint" => {
            let id = str_arg(args, "id")?;
            helix_core::workflows::delete_workflow_webhook_endpoint(db, &acp.secret_store, &id)
                .await?;
            Ok(Value::Null)
        }
        "rotate_workflow_webhook_secret" => {
            let id = opt_str_arg(args, "id")
                .or_else(|| opt_str_arg(args, "endpointId"))
                .ok_or_else(|| "missing or invalid string arg 'id'".to_string())?;
            let custom_secret = opt_str_arg(args, "customSecret");
            let res = helix_core::workflows::rotate_workflow_webhook_secret(
                db,
                &acp.secret_store,
                &id,
                custom_secret,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_workflow_webhook_deliveries" => {
            let limit = opt_usize_arg(args, "limit")?.map(|n| n as i64);
            let res = helix_core::workflows::list_workflow_webhook_deliveries(
                db,
                opt_str_arg(args, "endpointId").as_deref(),
                opt_str_arg(args, "workflowSlug").as_deref(),
                limit,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_workflow_webhook_delivery" => {
            let id = str_arg(args, "id")?;
            let res = helix_core::workflows::get_workflow_webhook_delivery(db, &id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "replay_workflow_webhook_delivery" => {
            let delivery_id = opt_str_arg(args, "deliveryId")
                .or_else(|| opt_str_arg(args, "id"))
                .ok_or_else(|| "missing or invalid string arg 'deliveryId'".to_string())?;
            let res = Box::pin(helix_core::workflows::replay_workflow_webhook_delivery(
                db.clone(),
                acp.clone(),
                sink,
                &delivery_id,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_workflow_outbound_webhook" => {
            let payload = args.get("input").cloned().unwrap_or_else(|| args.clone());
            let input: helix_core::workflows::CreateWorkflowOutboundWebhookInput =
                serde_json::from_value(payload).map_err(|e| e.to_string())?;
            let res = helix_core::workflows::create_workflow_outbound_webhook(
                db,
                &acp.secret_store,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_workflow_outbound_webhooks" => {
            let res = helix_core::workflows::list_workflow_outbound_webhooks(
                db,
                opt_str_arg(args, "projectId").as_deref(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_workflow_outbound_webhook" => {
            let id = str_arg(args, "id")?;
            let input: helix_core::workflows::UpdateWorkflowOutboundWebhookInput =
                json_arg(args, "input")?;
            let res = helix_core::workflows::update_workflow_outbound_webhook(
                db,
                &acp.secret_store,
                &id,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_workflow_outbound_webhook" => {
            let id = str_arg(args, "id")?;
            helix_core::workflows::delete_workflow_outbound_webhook(db, &acp.secret_store, &id)
                .await?;
            Ok(Value::Null)
        }
        "rotate_workflow_outbound_secret" => {
            let id = opt_str_arg(args, "id")
                .or_else(|| opt_str_arg(args, "webhookId"))
                .ok_or_else(|| "missing or invalid string arg 'id'".to_string())?;
            let custom_secret = opt_str_arg(args, "customSecret");
            let res = helix_core::workflows::rotate_workflow_outbound_secret(
                db,
                &acp.secret_store,
                &id,
                custom_secret,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_workflow_outbound_deliveries" => {
            let limit = opt_usize_arg(args, "limit")?.map(|n| n as i64);
            let res = helix_core::workflows::list_workflow_outbound_deliveries(
                db,
                opt_str_arg(args, "webhookId").as_deref(),
                opt_str_arg(args, "runId").as_deref(),
                limit,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        _ => Err(DispatchError::Unhandled),
    }
}

async fn dispatch_command_tail(
    state: &ServerState,
    command: &str,
    args: &Value,
) -> Result<Value, String> {
    let db = &state.db;
    let acp = &state.acp_manager;
    let sink = Some(state.event_sink.clone());

    match command {
        "generate_team_preset" => {
            let input: helix_core::teamwork::GenerateTeamPresetInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = helix_core::teamwork::engine::generate_team_preset(
                db,
                &state.acp_manager.secret_store,
                input,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "start_teamwork_run" => {
            let input: helix_core::teamwork::StartTeamworkRunInput =
                serde_json::from_value(args.get("input").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = Box::pin(helix_core::teamwork::engine::start_teamwork_run_governed(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                input,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "refine_teamwork_plan" => {
            let res = helix_core::teamwork::engine::refine_teamwork_plan(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
                str_arg(args, "feedback")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_teamwork_runs_for_session" => {
            let res = Box::pin(
                helix_core::teamwork::remote_run::list_teamwork_runs_for_session_live(
                    Some(state.event_sink.clone()),
                    db,
                    acp,
                    str_arg(args, "sessionId")?,
                ),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_teamwork_run_snapshot" => {
            let res = Box::pin(helix_core::teamwork::remote_run::get_teamwork_run_snapshot_live(
                Some(state.event_sink.clone()),
                db,
                acp,
                str_arg(args, "runId")?,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "approve_teamwork_run" => {
            let res = helix_core::teamwork::engine::approve_teamwork_run(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "resume_teamwork_run" => {
            let res = helix_core::teamwork::engine::resume_teamwork_run(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "cancel_teamwork_run" => {
            let res = helix_core::teamwork::engine::cancel_teamwork_run(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upsert_teamwork_task" => {
            let task: helix_core::teamwork::UpsertTeamworkTaskInput =
                serde_json::from_value(args.get("task").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = Box::pin(helix_core::teamwork::remote_run::upsert_teamwork_task_live(
                Some(&state.event_sink),
                db,
                acp,
                str_arg(args, "runId")?,
                task,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_teamwork_task" => {
            let patch: helix_core::teamwork::UpdateTeamworkTaskPatch =
                serde_json::from_value(args.get("patch").cloned().unwrap_or(Value::Null))
                    .map_err(|e| e.to_string())?;
            let res = Box::pin(helix_core::teamwork::remote_run::update_teamwork_task_live(
                Some(&state.event_sink),
                db,
                acp,
                str_arg(args, "taskId")?,
                patch,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_teamwork_task" => {
            Box::pin(helix_core::teamwork::remote_run::delete_teamwork_task_live(
                Some(&state.event_sink),
                db,
                acp,
                str_arg(args, "taskId")?,
            ))
            .await?;
            Ok(Value::Null)
        }
        "retry_teamwork_task" => {
            let config_options: Option<std::collections::HashMap<String, String>> = args
                .get("configOptions")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let role_overrides = args
                .get("roleOverrides")
                .filter(|v| !v.is_null())
                .map(|v| {
                    serde_json::from_value::<helix_core::teamwork::UpdateTeamworkRoleOverrides>(
                        v.clone(),
                    )
                })
                .transpose()
                .map_err(|e| format!("Invalid roleOverrides: {}", e))?;
            let res = helix_core::teamwork::engine::retry_teamwork_task(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "taskId")?,
                opt_str_arg(args, "assignedRole"),
                opt_str_arg(args, "agentConnectionId"),
                config_options,
                role_overrides,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_teamwork_run_config" => {
            let max_retries = args.get("maxRetries").and_then(|v| v.as_i64());
            let max_parallel_workers = args.get("maxParallelWorkers").and_then(|v| v.as_i64());
            let auto_merge_worktrees = args.get("autoMergeWorktrees").and_then(|v| v.as_bool());
            let roles: Option<Vec<helix_core::teamwork::TeamRoleConfig>> = args
                .get("roles")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(|e| format!("Invalid roles: {}", e))?;
            let res = helix_core::teamwork::engine::update_teamwork_run_config(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "runId")?,
                max_retries,
                max_parallel_workers,
                roles,
                auto_merge_worktrees,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "skip_teamwork_task" => {
            let res = helix_core::teamwork::engine::skip_teamwork_task(
                Some(state.event_sink.clone()),
                db.clone(),
                acp.clone(),
                str_arg(args, "taskId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "add_teamwork_note" => {
            let res = Box::pin(helix_core::teamwork::remote_run::add_teamwork_note_live(
                Some(&state.event_sink),
                db,
                acp,
                str_arg(args, "runId")?,
                opt_str_arg(args, "taskId"),
                str_arg(args, "kind")?,
                str_arg(args, "content")?,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "merge_teamwork_task_worktree" => {
            let res = Box::pin(
                helix_core::teamwork::remote_run::merge_teamwork_task_worktree_live(
                    Some(&state.event_sink),
                    db,
                    acp,
                    str_arg(args, "taskId")?,
                ),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "prepare_remote_workspace_from_bundle" => {
            let working_dir = str_arg(args, "workingDir")?;
            let remote_task_id = str_arg(args, "remoteTaskId")?;
            let bundle_id = opt_str_arg(args, "bundleId");
            let commit_sha = opt_str_arg(args, "commitSha");

            let bundle_path = state
                .peer_workers
                .take_pushed_bundle_path(&remote_task_id, bundle_id.as_deref())
                .await?;

            let wd = working_dir.clone();
            let expected_sha = commit_sha.clone();
            let bp = bundle_path.clone();
            let resolved_sha = tokio::task::spawn_blocking(move || -> Result<String, String> {
                std::fs::create_dir_all(&wd)
                    .map_err(|e| format!("Failed to create remote working dir '{}': {}", wd, e))?;
                let sha = helix_core::worker::fetch_git_bundle(
                    &wd,
                    &bp,
                    expected_sha.as_deref(),
                )?;
                let checkout = std::process::Command::new("git")
                    .current_dir(&wd)
                    .env("GIT_TERMINAL_PROMPT", "0")
                    .args(["checkout", "-B", "helix-remote-workspace", &sha])
                    .output()
                    .map_err(|e| format!("Failed to run git checkout: {}", e))?;
                if !checkout.status.success() {
                    return Err(format!(
                        "git checkout failed in '{}': {}",
                        wd,
                        String::from_utf8_lossy(&checkout.stderr)
                    ));
                }
                Ok(sha)
            })
            .await
            .map_err(|e| format!("Bundle materialization panicked: {}", e))??;
            let _ = tokio::fs::remove_file(&bundle_path).await;

            Ok(json!({
                "workingDir": working_dir,
                "commitSha": resolved_sha,
            }))
        }
        "list_source_control_configs" => {
            let res = service::list_source_control_configs(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upsert_source_control_config" => {
            let res = service::upsert_source_control_config(
                db,
                acp,
                str_arg(args, "provider")?,
                str_arg(args, "host")?,
                opt_str_arg(args, "authMode").unwrap_or_else(|| "auto".to_string()),
                opt_str_arg(args, "tokenRef").unwrap_or_default(),
                opt_str_arg(args, "appId"),
                opt_str_arg(args, "installationId"),
                args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_source_control_config" => {
            service::delete_source_control_config(db, acp, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "list_source_control_rate_limits" => {
            let res = service::list_source_control_rate_limits(acp).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "test_source_control_connection" => {
            let res = service::test_source_control_connection(
                db,
                acp,
                str_arg(args, "provider")?,
                str_arg(args, "host")?,
                opt_str_arg(args, "organizationHint"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "detect_project_source_control" => {
            let res = service::detect_project_source_control(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_project_git_branches" => {
            let res = service::get_project_git_branches(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "checkout_project_git_branch" => {
            let res = service::checkout_project_git_branch(
                db,
                str_arg(args, "projectId")?,
                str_arg(args, "branch")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_project_source_control" => {
            let res =
                service::get_project_source_control(db, acp, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_source_control" => {
            let res = service::update_project_source_control(
                db,
                acp,
                str_arg(args, "projectId")?,
                str_arg(args, "provider")?,
                str_arg(args, "host")?,
                str_arg(args, "repoPath")?,
                str_arg(args, "issueScope")?,
                opt_str_arg(args, "defaultBranch").unwrap_or_else(|| "main".to_string()),
                args.get("enabled").and_then(|v| v.as_bool()).unwrap_or(true),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_project_source_control" => {
            service::delete_project_source_control(db, acp, str_arg(args, "projectId")?).await?;
            Ok(Value::Null)
        }
        "list_pull_requests" => {
            let filter: Option<helix_core::source_control::PullRequestListFilter> = args
                .get("filter")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let force_refresh = args.get("forceRefresh").and_then(|v| v.as_bool());
            let res = service::list_pull_requests(
                db,
                acp,
                str_arg(args, "projectId")?,
                filter,
                force_refresh,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_all_pull_requests" => {
            let filter: Option<helix_core::source_control::CrossProjectPullRequestFilter> = args
                .get("filter")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let force_refresh = args.get("forceRefresh").and_then(|v| v.as_bool());
            let res = Box::pin(service::list_all_pull_requests(
                db,
                acp,
                filter,
                force_refresh,
            ))
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_pull_request" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let force_refresh = args.get("forceRefresh").and_then(|v| v.as_bool());
            let res = service::get_pull_request(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                force_refresh,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_pull_request_diff" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let force_refresh = args.get("forceRefresh").and_then(|v| v.as_bool());
            let res = service::get_pull_request_diff(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                force_refresh,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_pull_request" => {
            let input: helix_core::source_control::CreatePullRequestInput =
                serde_json::from_value(
                    args.get("input")
                        .cloned()
                        .ok_or_else(|| "Missing 'input'".to_string())?,
                )
                .map_err(|e| format!("Invalid PR input: {}", e))?;
            let res = service::create_pull_request(
                db,
                acp,
                str_arg(args, "projectId")?,
                input,
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "comment_pull_request" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let res = service::comment_pull_request(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                str_arg(args, "body")?,
                opt_str_arg(args, "threadId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "review_pull_request" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            service::review_pull_request(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                str_arg(args, "verdict")?,
                opt_str_arg(args, "body"),
            )
            .await?;
            Ok(Value::Null)
        }
        "merge_pull_request" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            service::merge_pull_request_with_events(
                db,
                acp,
                Some(&state.event_sink),
                str_arg(args, "projectId")?,
                number,
                opt_str_arg(args, "method"),
                opt_str_arg(args, "commitTitle"),
            )
            .await?;
            Ok(Value::Null)
        }
        "update_pull_request_state" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let res = service::update_pull_request_state(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                str_arg(args, "state")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_pull_request_draft" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let is_draft = args
                .get("isDraft")
                .and_then(|v| v.as_bool())
                .ok_or_else(|| "Missing 'isDraft'".to_string())?;
            let res = service::set_pull_request_draft(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                is_draft,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "resolve_pull_request_thread" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let resolved = args
                .get("resolved")
                .and_then(|v| v.as_bool())
                .ok_or_else(|| "Missing 'resolved'".to_string())?;
            service::resolve_pull_request_thread(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                str_arg(args, "threadId")?,
                resolved,
            )
            .await?;
            Ok(Value::Null)
        }
        "list_sessions_for_pull_request" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let res = service::list_sessions_for_pull_request(
                db,
                str_arg(args, "projectId")?,
                number,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "checkout_pull_request_session" => {
            let number = args
                .get("number")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| "Missing 'number'".to_string())?;
            let res = service::checkout_pull_request_session(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_session_git_branch" => {
            let res =
                service::get_session_git_branch_with_manager(db, acp, str_arg(args, "sessionId")?)
                    .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_directory_git_branch" => {
            let res = service::get_directory_git_branch(&str_arg(args, "dir")?);
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "push_session_git_branch" => {
            let res = service::push_session_git_branch(
                db,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "branch"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_pull_request_check_feedback" => {
            let number = args.get("number").and_then(|v| v.as_u64());
            let res = service::get_pull_request_check_feedback(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                opt_str_arg(args, "branch"),
                opt_str_arg(args, "sessionId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_pull_request_review_threads" => {
            let number = args.get("number").and_then(|v| v.as_u64());
            let force_refresh = args.get("forceRefresh").and_then(|v| v.as_bool());
            let res = service::get_pull_request_review_threads(
                db,
                acp,
                str_arg(args, "projectId")?,
                number,
                opt_str_arg(args, "branch"),
                opt_str_arg(args, "sessionId"),
                force_refresh,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "revert_diff_file" => {
            let res = service::revert_diff_file_with_manager(
                db,
                acp,
                opt_str_arg(args, "sessionId"),
                opt_str_arg(args, "projectId"),
                str_arg(args, "filePath")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "revert_diff_hunk" => {
            let res = service::revert_diff_hunk_with_manager(
                db,
                acp,
                opt_str_arg(args, "sessionId"),
                opt_str_arg(args, "projectId"),
                str_arg(args, "filePath")?,
                str_arg(args, "hunkPatch")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "revert_directory_diff_file" => {
            let res = service::revert_directory_diff_file(
                str_arg(args, "dir")?,
                str_arg(args, "filePath")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "revert_directory_diff_hunk" => {
            let res = service::revert_directory_diff_hunk(
                str_arg(args, "dir")?,
                str_arg(args, "filePath")?,
                str_arg(args, "hunkPatch")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_issues" => {
            let filter: Option<helix_core::source_control::IssueListFilter> = args
                .get("filter")
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            let force_refresh = args.get("forceRefresh").and_then(|v| v.as_bool());
            let res = service::list_issues(
                db,
                acp,
                str_arg(args, "projectId")?,
                filter,
                force_refresh,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_issue" => {
            let force_refresh = args.get("forceRefresh").and_then(|v| v.as_bool());
            let res = service::get_issue(
                db,
                acp,
                str_arg(args, "projectId")?,
                str_arg(args, "key")?,
                force_refresh,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_issue" => {
            let input: helix_core::source_control::CreateIssueInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "Missing 'input'".to_string())?,
            )
            .map_err(|e| format!("Invalid issue input: {}", e))?;
            let res = service::create_issue(db, acp, str_arg(args, "projectId")?, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "comment_issue" => {
            let res = service::comment_issue(
                db,
                acp,
                str_arg(args, "projectId")?,
                str_arg(args, "key")?,
                str_arg(args, "body")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_issue_state" => {
            service::update_issue_state(
                db,
                acp,
                str_arg(args, "projectId")?,
                str_arg(args, "key")?,
                str_arg(args, "state")?,
            )
            .await?;
            Ok(Value::Null)
        }
        "start_session_from_issue" => {
            let res = service::start_session_from_issue(
                db,
                acp,
                str_arg(args, "projectId")?,
                str_arg(args, "key")?,
                args.get("createWorktree")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_session_source_control_links" => {
            let res =
                service::list_session_source_control_links(db, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "link_session_source_control_item" => {
            let res = service::link_session_source_control_item(
                db,
                str_arg(args, "sessionId")?,
                str_arg(args, "linkType")?,
                str_arg(args, "provider")?,
                str_arg(args, "host")?,
                str_arg(args, "scope")?,
                str_arg(args, "itemKey")?,
                opt_str_arg(args, "title").unwrap_or_default(),
                opt_str_arg(args, "url").unwrap_or_default(),
                opt_str_arg(args, "state").unwrap_or_default(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "unlink_session_source_control_item" => {
            service::unlink_session_source_control_item(db, str_arg(args, "linkId")?).await?;
            Ok(Value::Null)
        }
        "list_chat_macros" => {
            let res = service::list_chat_macros(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_chat_macro" => {
            let res = service::create_chat_macro(
                db,
                str_arg(args, "trigger")?,
                opt_str_arg(args, "description").unwrap_or_default(),
                str_arg(args, "template")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_chat_macro" => {
            let res = service::update_chat_macro(
                db,
                str_arg(args, "id")?,
                str_arg(args, "trigger")?,
                opt_str_arg(args, "description").unwrap_or_default(),
                str_arg(args, "template")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_chat_macro" => {
            service::delete_chat_macro(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "voice_get_status" => {
            let res = service::voice_get_status(&state.acp_manager).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_download_model" => {
            let res =
                service::voice_download_model(&state.acp_manager, state.event_sink.clone()).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_cancel_download" => {
            let res = service::voice_cancel_download(&state.acp_manager).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_delete_model" => {
            let res = service::voice_delete_model(&state.acp_manager).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_transcribe" => {
            let audio_base64 = str_arg(args, "audioBase64")?;
            let sample_rate = args
                .get("sampleRate")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32)
                .unwrap_or(helix_core::voice::VOICE_SAMPLE_RATE_HZ);
            let res =
                service::voice_transcribe(&state.acp_manager, audio_base64, sample_rate).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_stream_start" => {
            let session_id = str_arg(args, "sessionId")?;
            let sample_rate = args
                .get("sampleRate")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32)
                .unwrap_or(helix_core::voice::VOICE_SAMPLE_RATE_HZ);
            let res = service::voice_stream_start(
                &state.acp_manager,
                session_id,
                sample_rate,
                state.event_sink.clone(),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_stream_chunk" => {
            let stream_id = str_arg(args, "streamId")?;
            let audio_base64 = str_arg(args, "audioBase64")?;
            service::voice_stream_chunk(&state.acp_manager, stream_id, audio_base64).await?;
            Ok(Value::Null)
        }
        "voice_stream_finish" => {
            let stream_id = str_arg(args, "streamId")?;
            let res = service::voice_stream_finish(&state.acp_manager, stream_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "voice_stream_cancel" => {
            let stream_id = str_arg(args, "streamId")?;
            service::voice_stream_cancel(&state.acp_manager, stream_id).await?;
            Ok(Value::Null)
        }
        "voice_prewarm" => {
            let res = service::voice_prewarm(&state.acp_manager).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_project_devin_config" => {
            let res =
                service::get_project_devin_config(db, str_arg(args, "projectId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_project_devin_config" => {
            let config: helix_core::acp::devin_api::ProjectDevinConfig = serde_json::from_value(
                args.get("config")
                    .cloned()
                    .ok_or_else(|| "Missing config".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::update_project_devin_config(db, config).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_project_devin_config" => {
            service::delete_project_devin_config(db, str_arg(args, "projectId")?).await?;
            Ok(Value::Null)
        }
        "list_devin_org_resources" => {
            let res = service::list_devin_org_resources(
                db,
                acp,
                str_arg(args, "agentConnectionId")?,
                opt_str_arg(args, "orgIdOverride"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_devin_session_status" => {
            let res =
                service::get_devin_session_status(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "archive_devin_session" => {
            service::archive_devin_session(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(Value::Null)
        }
        "unarchive_devin_session" => {
            service::unarchive_devin_session(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(Value::Null)
        }
        "terminate_devin_session" => {
            service::terminate_devin_session(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(Value::Null)
        }
        "disconnect_session_acp" => {
            service::disconnect_session_acp(db, acp, str_arg(args, "sessionId")?).await?;
            Ok(Value::Null)
        }
        "sync_devin_session_messages" => {
            let res = service::sync_devin_session_messages(
                db,
                acp,
                str_arg(args, "sessionId")?,
                opt_str_arg(args, "remoteUpdatedAt"),
                args.get("force").and_then(|v| v.as_bool()),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_worker_nodes" => {
            let res = service::list_worker_nodes(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_worker_node" => {
            let res = service::get_worker_node(db, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_worker_node" => {
            let input: helix_core::worker_nodes::UpsertWorkerNodeInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "Missing input".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::create_worker_node(db, acp, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "update_worker_node" => {
            let input: helix_core::worker_nodes::UpsertWorkerNodeInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "Missing input".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = service::update_worker_node(db, acp, str_arg(args, "id")?, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_worker_node" => {
            service::delete_worker_node(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "set_worker_node_propagate_skills" => {
            let propagate = args
                .get("propagateSkills")
                .and_then(|v| v.as_bool())
                .ok_or_else(|| "Missing propagateSkills".to_string())?;
            let res = service::set_worker_node_propagate_skills(
                db,
                str_arg(args, "id")?,
                propagate,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_worker_settings_sync_payload" => {
            let options: Option<helix_core::worker::WorkerSettingsSyncOptions> = match args
                .get("options")
                .filter(|v| !v.is_null())
            {
                Some(v) => Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?),
                None => None,
            };
            let res = service::get_worker_settings_sync_payload(db, options).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "sync_settings_to_worker_node" => {
            let options: Option<helix_core::worker::WorkerSettingsSyncOptions> = match args
                .get("options")
                .filter(|v| !v.is_null())
            {
                Some(v) => Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?),
                None => None,
            };
            let res = service::sync_settings_to_worker_node(
                db,
                acp,
                str_arg(args, "nodeId")?,
                options,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "probe_worker_node" => {
            let res = service::probe_worker_node(db, acp, str_arg(args, "id")?).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_worker_nodes_telemetry" => {
            let refresh = args
                .get("refresh")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let res = service::get_worker_nodes_telemetry(db, acp, refresh).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "check_fleet_updates" => {
            let node_ids: Option<Vec<String>> = match args.get("nodeIds").filter(|v| !v.is_null()) {
                Some(v) => Some(serde_json::from_value(v.clone()).map_err(|e| e.to_string())?),
                None => None,
            };
            let res = service::check_fleet_updates(db, acp, node_ids).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "run_fleet_update" => {
            let request: helix_core::worker::FleetUpdateRequest = match args
                .get("request")
                .filter(|v| !v.is_null())
            {
                Some(v) => serde_json::from_value(v.clone()).map_err(|e| e.to_string())?,
                None => helix_core::worker::FleetUpdateRequest::default(),
            };
            let res =
                service::run_fleet_update(db, acp, request, state.event_sink.clone()).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "probe_worker_agent_config_options" => {
            let res = service::probe_worker_agent_config_options(
                db,
                acp,
                str_arg(args, "nodeId")?,
                str_arg(args, "agentConnectionId")?,
                opt_str_arg(args, "workingDir"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_worker_agent_connections" => {
            let res = service::list_worker_agent_connections(
                db,
                acp,
                str_arg(args, "nodeId")?,
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_project_node_mappings" => {
            let res = service::list_project_node_mappings(
                db,
                opt_str_arg(args, "projectId"),
                opt_str_arg(args, "nodeId"),
            )
            .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "upsert_project_node_mapping" => {
            let input: helix_core::worker_nodes::UpsertProjectNodeMappingInput =
                serde_json::from_value(
                    args.get("input")
                        .cloned()
                        .ok_or_else(|| "Missing input".to_string())?,
                )
                .map_err(|e| e.to_string())?;
            let res = service::upsert_project_node_mapping(db, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delete_project_node_mapping" => {
            service::delete_project_node_mapping(db, str_arg(args, "id")?).await?;
            Ok(Value::Null)
        }
        "get_local_worker_capabilities" => {
            let res = service::get_local_worker_capabilities(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "get_coordinator_advertise_url" => {
            let res = service::get_coordinator_advertise_url(db).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "set_coordinator_advertise_url" => {
            let res =
                service::set_coordinator_advertise_url(db, opt_str_arg(args, "url")).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "delegate_remote_task" => {
            let input: helix_core::worker::DelegateRemoteTaskInput = serde_json::from_value(
                args.get("input")
                    .cloned()
                    .ok_or_else(|| "Missing input".to_string())?,
            )
            .map_err(|e| e.to_string())?;
            let res = Box::pin(service::delegate_remote_task(sink, db, acp, input)).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_remote_delegations" => {
            let parent_session_id = str_arg(&args, "parentSessionId")?;
            let res = service::list_remote_delegations(acp, parent_session_id).await;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "check_server_update" => {
            let info = if let Some(provider) = state.external_updater.as_ref() {
                let mut info = provider.check().await?;
                info.self_update_supported = true;
                if info.target.is_none() {
                    info.target = Some(provider.target_kind().to_string());
                }
                info
            } else {
                let platform = updater::current_platform_key();
                updater::check_for_server_update(
                    state.update_manifest_url.as_deref(),
                    env!("CARGO_PKG_VERSION"),
                    &platform,
                    state.is_self_update_supported(),
                )
                .await?
            };
            Ok(serde_json::to_value(info).map_err(|e| e.to_string())?)
        }
        "apply_server_update" => {
            if !state.is_self_update_supported() {
                return Err(
                    "Self-update is not supported on this server instance."
                        .to_string(),
                );
            }
            let mut in_flight_guard =
                UpdateInFlightGuard::try_acquire(&state.update_in_flight).ok_or_else(|| {
                    "An update is already in progress.".to_string()
                })?;

            if let Some(provider) = state.external_updater.as_ref() {
                let ctx = updater::UpdateApplyContext::new(
                    state.event_sink.clone(),
                    state.update_in_flight.clone(),
                );
                let res = provider.apply(ctx).await?;
                if res.updated && res.restarting {
                    in_flight_guard.disarm();
                }
                return serde_json::to_value(res).map_err(|e| e.to_string());
            }

            let platform = updater::current_platform_key();
            let info = updater::check_for_server_update(
                state.update_manifest_url.as_deref(),
                env!("CARGO_PKG_VERSION"),
                &platform,
                state.is_self_update_supported(),
            )
            .await?;
            if !info.update_available {
                return Ok(json!({
                    "updated": false,
                    "version": info.current_version,
                    "message": "Server is already up to date",
                }));
            }
            let exe = std::env::current_exe()
                .map_err(|e| format!("failed to resolve executable path: {e}"))?;
            updater::download_and_install_update(
                &info,
                &exe,
                state.static_dir.as_deref(),
                Some(&state.event_sink),
            )
            .await?;

            in_flight_guard.disarm();

            // Trigger graceful shutdown & restart after sending the HTTP response
            let restart_tx = state.restart_tx.clone();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(350)).await;
                if let Some(tx) = restart_tx.lock().await.take() {
                    let _ = tx.send(());
                }
            });

            Ok(json!({
                "updated": true,
                "version": info.latest_version,
                "restarting": true,
            }))
        }
        "get_server_update_config" => {
            let auto_update_supported = state.is_auto_update_supported();
            let cfg = if auto_update_supported {
                updater::get_server_update_config(db).await
            } else {
                updater::ServerUpdateConfig::default()
            };
            Ok(json!({
                "autoUpdateEnabled": cfg.auto_update_enabled,
                "checkIntervalMinutes": cfg.check_interval_minutes,
                "selfUpdateSupported": state.is_self_update_supported(),
                "autoUpdateSupported": auto_update_supported,
                "target": state.update_target_kind(),
            }))
        }
        "update_server_update_config" => {
            let auto_update_enabled = bool_arg(args, "autoUpdateEnabled")?;
            let auto_update_supported = state.is_auto_update_supported();
            if auto_update_enabled && !auto_update_supported {
                return Err(
                    "Automatic background updates are only supported on standalone headless helix-server instances."
                        .to_string(),
                );
            }
            let check_interval_minutes = args
                .get("checkIntervalMinutes")
                .and_then(|v| v.as_u64())
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(updater::DEFAULT_CHECK_INTERVAL_MINUTES);
            let cfg = if auto_update_supported {
                updater::update_server_update_config(
                    db,
                    auto_update_enabled,
                    check_interval_minutes,
                )
                .await?
            } else {
                updater::ServerUpdateConfig::default()
            };
            Ok(json!({
                "autoUpdateEnabled": cfg.auto_update_enabled,
                "checkIntervalMinutes": cfg.check_interval_minutes,
                "selfUpdateSupported": state.is_self_update_supported(),
                "autoUpdateSupported": auto_update_supported,
                "target": state.update_target_kind(),
            }))
        }
        // Messaging Connectors (Phase 1: #40)
        "list_messaging_connectors" => {
            let res = helix_core::connectors::list_connectors(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "create_messaging_connector" => {
            let input: helix_core::connectors::CreateMessagingConnectorInput =
                json_arg(args, "input")?;
            let record = helix_core::connectors::create_connector(db, input).await?;
            if record.enabled && acp.connector_manager.has_factory(&record.platform).await {
                let _ = acp
                    .connector_manager
                    .start_connector(
                        db,
                        acp.secret_store.clone(),
                        &record.id,
                        Some(state.event_sink.clone()),
                    )
                    .await;
            }
            Ok(serde_json::to_value(record).map_err(|e| e.to_string())?)
        }
        "update_messaging_connector" => {
            let id = str_arg(args, "id")?;
            let input: helix_core::connectors::UpdateMessagingConnectorInput =
                json_arg(args, "input")?;
            let record = helix_core::connectors::update_connector_with_sink(
                db,
                Some(&state.event_sink),
                &id,
                input,
            )
            .await?;
            if record.enabled {
                if acp.connector_manager.has_factory(&record.platform).await {
                    let _ = acp
                        .connector_manager
                        .restart_connector(
                            db,
                            acp.secret_store.clone(),
                            &record.id,
                            Some(state.event_sink.clone()),
                        )
                        .await;
                }
            } else {
                let _ = acp
                    .connector_manager
                    .stop_connector(db, &record.id, Some(&state.event_sink))
                    .await;
            }
            Ok(serde_json::to_value(record).map_err(|e| e.to_string())?)
        }
        "delete_messaging_connector" => {
            let id = str_arg(args, "id")?;
            acp.connector_manager.remove_connector_state(&id).await;
            helix_core::connectors::delete_connector(db, &id).await?;
            Ok(json!({ "ok": true }))
        }
        "test_messaging_connector" => {
            let id = str_arg(args, "id")?;
            let res = acp
                .connector_manager
                .test_connector(
                    db,
                    acp.secret_store.clone(),
                    &id,
                    Some(state.event_sink.clone()),
                )
                .await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "start_connector_pairing" => {
            let connector_id = str_arg(args, "connectorId")?;
            let ttl_seconds = args.get("ttlSeconds").and_then(|v| v.as_i64());
            let res =
                helix_core::connectors::create_pairing_code(db, &connector_id, ttl_seconds).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_connector_allowed_senders" => {
            let connector_id = str_arg(args, "connectorId")?;
            let res = helix_core::connectors::list_allowed_senders(db, &connector_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "add_connector_allowed_sender" => {
            let connector_id = str_arg(args, "connectorId")?;
            let input: helix_core::connectors::AddConnectorAllowedSenderInput =
                json_arg(args, "input")?;
            let res = helix_core::connectors::add_allowed_sender(db, &connector_id, input).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "remove_connector_allowed_sender" => {
            let connector_id = str_arg(args, "connectorId")?;
            let sender_id = str_arg(args, "senderId")?;
            helix_core::connectors::remove_allowed_sender(db, &connector_id, &sender_id).await?;
            Ok(json!({ "ok": true }))
        }
        "list_connector_events" => {
            let connector_id = str_arg(args, "connectorId")?;
            let limit = args.get("limit").and_then(|v| v.as_i64());
            let res = helix_core::connectors::list_connector_events(db, &connector_id, limit).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "list_connector_statuses" => {
            let res = acp.connector_manager.list_statuses(db).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "screen_get_status" => {
            let session_id = str_arg(args, "sessionId")?;
            let res = service::screen_get_status(db, acp, &session_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "screen_start" => {
            let session_id = str_arg(args, "sessionId")?;
            let resolution = opt_str_arg(args, "resolution");
            let res = service::screen_start(db, acp, &session_id, resolution).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "screen_stop" => {
            let session_id = str_arg(args, "sessionId")?;
            let res = service::screen_stop(db, acp, &session_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        "screen_get_ws_url" => {
            let session_id = str_arg(args, "sessionId")?;
            let res = service::screen_get_ws_url(db, acp, &session_id).await?;
            Ok(serde_json::to_value(res).map_err(|e| e.to_string())?)
        }
        other => Err(format!("Unknown RPC command: {}", other)),
    }
}
